// The relay backend hands each agent session to an agent outside longrun, through files.
// For every request it writes <dir>/<area>/<stem>.request.json and waits for <stem>.result.json next to
// it, where <area> is "review" for planner and evaluator sessions and "work" for workers, and <stem> is
// the session key, a random id for this backend instance and a random nonce. Whoever answers (in this
// repo's proof run: a Claude Code subagent started by a lead agent) does the work in the request's cwd
// and writes the result file, echoing the nonce. The harness treats the result like any other
// backend's: ownership is still enforced on the commit and the checks still run.
//
// What the relay cannot do, and what it means for the evaluator: it cannot restrict the answering
// agent's tools or environment (the request states the tool profile and allowed commands; the answering
// agent is trusted to follow them, and ownership enforcement catches file changes outside its paths),
// it enforces no spend cap and gets no token counts or cost, and the evaluator is only as independent
// as whoever answers the review directory. The nonce cannot be guessed, so a result cannot be planted
// ahead of a request. It is not a barrier against the worker side: the review directory sits next to the
// work directory, so any process running as the same user (a worker's answering agent, or code a worker
// wrote that a check runs) can find it and answer the evaluator. See SECURITY.md.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { exists, readRegularFile, writeAtomic } from "../core/fs.ts";
import type { AgentBackend, AgentRequest, AgentResult } from "./types.ts";
import { ZERO_USAGE } from "./types.ts";
import { scrubSecrets } from "./tools.ts";

export const RELAY_REQUEST_FORMAT = "longrun.relay-request/v2";

/** A result file larger than this is refused, not read. */
export const RELAY_MAX_RESULT_BYTES = 256 * 1024;

/** Printed when a build starts on the relay backend: what the harness can and cannot enforce there. */
export const RELAY_LIMITS_WARNING =
  "relay backend: token and cost budgets and per-session spend caps are not enforced and cost is unreported (the answering agents report no usage); wall-clock and round limits still apply.";

const ResultSchema = z.object({
  /** The request's nonce, echoed back: binds the result to this one request. */
  nonce: z.string().max(100),
  finalText: z.string().max(200_000),
  ok: z.boolean().default(true),
  error: z.string().max(200).optional(),
  numTurns: z.number().int().nonnegative().default(0),
  /** Who answered, e.g. "claude-sonnet-5-5 (Claude Code subagent)". */
  model: z.string().max(200).optional(),
});

/** Session keys are safe in branch names already; this keeps them safe as file names too. */
export function relayFileStem(key: string): string {
  return key.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** Planner and evaluator requests go to one subdirectory, workers to another, so no worker request names the review one. */
export function relayArea(role: AgentRequest["role"]): "review" | "work" {
  return role === "worker" ? "work" : "review";
}

/**
 * Creates dir (mode 0700) if needed and refuses one that is a symlink, not a directory, not owned by
 * the current user, or writable by group or others: anyone who can write there could answer for an agent.
 */
async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory()) throw new Error(`relay directory ${dir} is not a directory (a symlink or a file)`);
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid) throw new Error(`relay directory ${dir} is not owned by the current user`);
  if ((info.mode & 0o022) !== 0) throw new Error(`relay directory ${dir} is writable by group or others (mode ${(info.mode & 0o777).toString(8)})`);
}

/** Zod issues as paths and messages only: never the received values, which are untrusted text. */
function issueText(err: z.ZodError): string {
  return err.issues
    .slice(0, 5)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.code}`)
    .join("; ");
}

export function createRelayBackend(opts: { dir: string; pollMs?: number; label?: string }): AgentBackend {
  const pollMs = opts.pollMs ?? 1000;
  // One random id per backend instance (that is, per run): results left over from an earlier run never match.
  const instanceId = randomBytes(4).toString("hex");
  const label = scrubSecrets(opts.label ?? "relay");
  return {
    name: "relay",
    provider: "relay",
    async run(req: AgentRequest): Promise<AgentResult> {
      const started = Date.now();
      const fail = (error: string, finalText: string): AgentResult => ({
        ok: false,
        finalText,
        model: label,
        usage: { ...ZERO_USAGE },
        numTurns: 0,
        durationMs: Date.now() - started,
        toolCalls: [],
        error,
      });

      const areaDir = join(opts.dir, relayArea(req.role));
      try {
        await ensurePrivateDir(opts.dir);
        await ensurePrivateDir(areaDir);
      } catch (err) {
        return fail("relay_bad_dir", (err as Error).message);
      }
      const nonce = randomBytes(16).toString("hex");
      const stem = `${relayFileStem(req.sessionKey)}.${instanceId}.${nonce}`;
      const requestFile = join(areaDir, `${stem}.request.json`);
      const resultFile = join(areaDir, `${stem}.result.json`);
      // The names are random, so a result already there was planted by someone who saw this directory.
      if ((await exists(resultFile)) || (await exists(requestFile))) {
        return fail("relay_bad_result", `A relay file for ${req.sessionKey} existed before the request was written; refusing it.`);
      }
      const request = {
        format: RELAY_REQUEST_FORMAT,
        key: req.sessionKey,
        nonce,
        role: req.role,
        agentName: req.agentName,
        cwd: req.cwd,
        model: req.model,
        maxTurns: req.maxTurns,
        tools: req.tools,
        allowedCommands: req.allowedCommands,
        resultFile,
        systemPrompt: req.systemPrompt,
        prompt: req.prompt,
        createdAt: new Date(started).toISOString(),
      };
      // A random O_EXCL temporary file then a rename: a watcher never reads half a request, and a
      // planted file or symlink at a guessable temporary name is never written through.
      await writeAtomic(requestFile, `${JSON.stringify(request, null, 2)}\n`, 0o600);

      for (;;) {
        if (req.signal?.aborted) {
          await withdraw(requestFile);
          return fail("aborted", "The relay session was aborted.");
        }
        if (Date.now() - started > req.timeoutMs) {
          await withdraw(requestFile);
          return fail("timeout", `No relay result for ${req.sessionKey} within ${req.timeoutMs} ms.`);
        }
        const read = await readRegularFile(resultFile, RELAY_MAX_RESULT_BYTES);
        if (read.kind === "bad") return fail("relay_bad_result", `The relay result for ${req.sessionKey} was refused: ${read.reason}.`);
        if (read.kind === "ok") {
          const uid = process.getuid?.();
          if (uid !== undefined && read.uid !== uid) {
            return fail("relay_bad_result", `The relay result for ${req.sessionKey} was refused: it is not owned by the current user.`);
          }
          let raw: unknown;
          try {
            raw = JSON.parse(read.text);
          } catch {
            // JSON.parse quotes the input in its message, so it is not passed on.
            return fail("relay_bad_result", `The relay result for ${req.sessionKey} is not valid JSON.`);
          }
          const parsed = ResultSchema.safeParse(raw);
          if (!parsed.success) return fail("relay_bad_result", `The relay result for ${req.sessionKey} is not valid: ${issueText(parsed.error)}.`);
          if (parsed.data.nonce !== nonce) {
            return fail("relay_bad_result", `The relay result for ${req.sessionKey} does not echo the request's nonce; refusing it.`);
          }
          const r = parsed.data;
          return {
            ok: r.ok,
            finalText: scrubSecrets(r.finalText),
            model: r.model !== undefined ? scrubSecrets(r.model) : label,
            usage: { ...ZERO_USAGE },
            numTurns: r.numTurns,
            durationMs: Date.now() - started,
            toolCalls: [],
            // Prefixed so an answer can never pass for one of the harness's own error codes (auth, aborted).
            ...(r.error !== undefined ? { error: `relay_agent_error: ${scrubSecrets(r.error)}` } : {}),
          };
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
    },
  };
}

/** A request nobody answered in time is removed, so a dispatcher does not start an agent for a session that has ended. */
async function withdraw(requestFile: string): Promise<void> {
  await rm(requestFile, { force: true }).catch(() => undefined);
}

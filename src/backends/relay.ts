// The relay backend hands each agent session to an agent outside longrun, through files.
// For every request it writes <dir>/<key>.request.json and waits for <dir>/<key>.result.json.
// Whoever answers (in this repo's proof run: a Claude Code subagent started by a lead agent) does the
// work in the request's cwd and writes the result file. The harness treats the result like any other
// backend's: ownership is still enforced on the commit, checks still run, the evaluator is still separate.
//
// What the relay cannot do: it cannot restrict the answering agent's tools (the request states the
// tool profile and allowed commands; the answering agent is trusted to follow them, and ownership
// enforcement catches file changes outside its paths), and it gets no token counts or cost.
import { readFile, rename, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AgentBackend, AgentRequest, AgentResult } from "./types.ts";
import { ZERO_USAGE } from "./types.ts";
import { scrubSecrets } from "./tools.ts";

export const RELAY_REQUEST_FORMAT = "longrun.relay-request/v1";

const ResultSchema = z.object({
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

export function createRelayBackend(opts: { dir: string; pollMs?: number; label?: string }): AgentBackend {
  const pollMs = opts.pollMs ?? 1000;
  return {
    name: "relay",
    provider: "relay",
    async run(req: AgentRequest): Promise<AgentResult> {
      const started = Date.now();
      await mkdir(opts.dir, { recursive: true });
      const stem = relayFileStem(req.sessionKey);
      const requestFile = join(opts.dir, `${stem}.request.json`);
      const resultFile = join(opts.dir, `${stem}.result.json`);
      const request = {
        format: RELAY_REQUEST_FORMAT,
        key: req.sessionKey,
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
      // Write then rename, so a watcher never reads half a request.
      await writeFile(`${requestFile}.part`, `${JSON.stringify(request, null, 2)}\n`, "utf8");
      await rename(`${requestFile}.part`, requestFile);

      const fail = (error: string, finalText: string): AgentResult => ({
        ok: false,
        finalText,
        model: opts.label ?? "relay",
        usage: { ...ZERO_USAGE },
        numTurns: 0,
        durationMs: Date.now() - started,
        toolCalls: [],
        error,
      });

      for (;;) {
        if (req.signal?.aborted) return fail("aborted", "The relay session was aborted.");
        if (Date.now() - started > req.timeoutMs) return fail("timeout", `No relay result for ${req.sessionKey} within ${req.timeoutMs} ms.`);
        let text: string | null;
        try {
          text = await readFile(resultFile, "utf8");
        } catch {
          text = null;
        }
        if (text !== null) {
          let parsed: z.infer<typeof ResultSchema>;
          try {
            parsed = ResultSchema.parse(JSON.parse(text));
          } catch (err) {
            return fail("relay_bad_result", `The relay result for ${req.sessionKey} is not valid: ${(err as Error).message.slice(0, 300)}`);
          }
          return {
            ok: parsed.ok,
            finalText: scrubSecrets(parsed.finalText),
            model: parsed.model ?? opts.label ?? "relay",
            usage: { ...ZERO_USAGE },
            numTurns: parsed.numTurns,
            durationMs: Date.now() - started,
            toolCalls: [],
            ...(parsed.error !== undefined ? { error: parsed.error } : {}),
          };
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
    },
  };
}

// Recorder: wraps a backend and writes each session, with the patch it produced, to a recording directory.
import { execFile } from "node:child_process";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentBackend, AgentRequest, AgentResult } from "./types.ts";
import { BackendError } from "./types.ts";
import type { Manifest, RecordedSession } from "../recording/format.ts";
import { MANIFEST_FILE, RECORDING_FORMAT, RecordedSessionSchema, SESSIONS_FILE } from "../recording/format.ts";

const execFileAsync = promisify(execFile);

export interface RecorderMeta {
  name: string;
  source: "live" | "scripted";
  model: string;
  goal: string;
  notes?: string;
  longrunVersion: string;
}

const SECRET_PATTERNS = [/sk-ant-[A-Za-z0-9_-]+/g, /github_pat_[A-Za-z0-9_]+/g, /\bgh[po]_[A-Za-z0-9]+/g];

function scrub(text: string, cwd: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[redacted]");
  // The working directory first: it is usually under the home directory and is the more specific match.
  if (cwd.length > 1) out = out.split(cwd).join(".");
  const home = os.homedir();
  if (home.length > 1) out = out.split(home).join("~");
  return out;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 256 * 1024 * 1024, encoding: "utf8" });
  return stdout;
}

/** Stages everything except the harness's own files, reads the diff against HEAD, and restores the index. */
async function capturePatch(cwd: string): Promise<string> {
  await git(cwd, ["add", "-A"]);
  // Belt and braces with ensureExcluded: run state and traces are never part of a recorded session.
  // (An exclude pathspec cannot be used here: git rejects it when the folder is also git-ignored.)
  await git(cwd, ["reset", "-q", "--", ".longrun", ".traces"]);
  try {
    return await git(cwd, ["diff", "--binary", "--cached", "HEAD"]);
  } finally {
    await git(cwd, ["reset", "-q"]);
  }
}

function scrubResult(result: AgentResult, cwd: string): AgentResult {
  return {
    ...result,
    finalText: scrub(result.finalText, cwd),
    toolCalls: result.toolCalls.map((c) => ({ ...c, args: scrub(c.args, cwd) })),
  };
}

export function withRecorder(inner: AgentBackend, dir: string, meta: RecorderMeta): AgentBackend & { finish(): Promise<void> } {
  let started: Promise<void> | undefined;
  let writes: Promise<void> = Promise.resolve();
  const seen = new Set<string>();

  const begin = (): Promise<void> => {
    started ??= (async () => {
      await mkdir(dir, { recursive: true });
      const manifest: Manifest = {
        format: RECORDING_FORMAT,
        name: meta.name,
        created_at: new Date().toISOString(),
        source: meta.source,
        backend: inner.name,
        model: meta.model,
        longrun_version: meta.longrunVersion,
        goal: meta.goal,
        notes: meta.notes ?? "",
      };
      await writeFile(path.join(dir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n");
      await writeFile(path.join(dir, SESSIONS_FILE), "");
    })();
    return started;
  };

  return {
    name: inner.name,
    provider: inner.provider,
    async run(req: AgentRequest): Promise<AgentResult> {
      if (seen.has(req.sessionKey)) {
        throw new BackendError("record_duplicate", `Session key "${req.sessionKey}" was already recorded in this run`);
      }
      seen.add(req.sessionKey);
      await begin();
      const result = await inner.run(req);
      const patch = await capturePatch(req.cwd);
      if (/sk-ant-/.test(patch)) {
        throw new BackendError("record_secret", `Refusing to record session "${req.sessionKey}": its patch contains what looks like an Anthropic key`);
      }
      const session: RecordedSession = RecordedSessionSchema.parse({
        key: req.sessionKey,
        role: req.role,
        result: scrubResult(result, req.cwd),
        patch,
      });
      const line = JSON.stringify(session) + "\n";
      // Parallel workers finish in any order; appends are queued so lines never interleave.
      writes = writes.then(() => appendFile(path.join(dir, SESSIONS_FILE), line));
      await writes;
      return result;
    },
    async finish(): Promise<void> {
      await writes;
    },
  };
}

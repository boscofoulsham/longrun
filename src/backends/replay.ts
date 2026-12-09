// Replay backend: serves recorded sessions by key and re-applies their patches.
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentBackend, AgentRequest, AgentResult } from "./types.ts";
import { runGit } from "./git.ts";
import { BackendError } from "./types.ts";
import type { Manifest, RecordedSession } from "../recording/format.ts";
import { MANIFEST_FILE, ManifestSchema, RecordedSessionSchema, SESSIONS_FILE } from "../recording/format.ts";
import { ZERO_USAGE } from "./types.ts";

export async function loadRecording(dir: string): Promise<{ manifest: Manifest; sessions: Map<string, RecordedSession> }> {
  let manifestText: string;
  let sessionsText: string;
  try {
    manifestText = await readFile(path.join(dir, MANIFEST_FILE), "utf8");
    sessionsText = await readFile(path.join(dir, SESSIONS_FILE), "utf8");
  } catch (err) {
    throw new BackendError("replay_unreadable", `Cannot read recording in ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let manifest: Manifest;
  try {
    manifest = ManifestSchema.parse(JSON.parse(manifestText));
  } catch (err) {
    throw new BackendError("replay_invalid", `Invalid ${MANIFEST_FILE} in ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const sessions = new Map<string, RecordedSession>();
  const lines = sessionsText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "") continue;
    let session: RecordedSession;
    try {
      session = RecordedSessionSchema.parse(JSON.parse(line));
    } catch (err) {
      throw new BackendError("replay_invalid", `Invalid session on line ${i + 1} of ${SESSIONS_FILE}: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Planner and evaluator sessions are read-only: the recorder never gives them a patch, so a
    // recording that carries one was edited by hand and is refused whole.
    if (session.role !== "worker" && session.patch !== "") {
      throw new BackendError("replay_invalid", `The ${session.role} session "${session.key}" on line ${i + 1} of ${SESSIONS_FILE} carries a patch; read-only sessions never change files`);
    }
    if (sessions.has(session.key)) {
      throw new BackendError("replay_invalid", `Duplicate session key "${session.key}" on line ${i + 1} of ${SESSIONS_FILE}`);
    }
    sessions.set(session.key, session);
  }
  return { manifest, sessions };
}

/** Runs `git apply` with the patch on stdin, hardened like the core's git. Resolves to an error message, or undefined on success. */
async function applyPatch(patch: string, cwd: string, gitDir?: string): Promise<string | undefined> {
  // With the harness's recorded admin dir, a `.git` file the replayed work might replace is never read.
  const repo = gitDir ? [`--git-dir=${gitDir}`, `--work-tree=${cwd}`] : [];
  const r = await runGit(cwd, ["apply", "--binary", "--whitespace=nowarn", "-"], patch, undefined, repo);
  return r.code === 0 ? undefined : r.stderr.trim().slice(0, 2000) || `git apply exited with ${r.code}`;
}

function failure(error: string, finalText: string): AgentResult {
  return { ok: false, finalText, model: "replay", usage: { ...ZERO_USAGE }, numTurns: 0, durationMs: 0, toolCalls: [], error };
}

export function createReplayBackend(dir: string): AgentBackend {
  let loaded: ReturnType<typeof loadRecording> | undefined;
  return {
    name: "replay",
    provider: "replay",
    async run(req: AgentRequest): Promise<AgentResult> {
      loaded ??= loadRecording(dir);
      const { sessions } = await loaded;
      const session = sessions.get(req.sessionKey);
      if (!session) {
        return failure("replay_missing", `The recording in ${dir} has no session with key "${req.sessionKey}". The run has diverged from the recorded one.`);
      }
      if (session.patch !== "") {
        // Only an edit session may change files, whatever role the recording claims for it.
        if (req.tools !== "edit") {
          return failure("replay_invalid", `The recorded session "${req.sessionKey}" carries a patch, but the request is read-only (tools "${req.tools}"); refusing to apply it in ${req.cwd}`);
        }
        const err = await applyPatch(session.patch, req.cwd, req.gitDir);
        if (err !== undefined) {
          return failure("replay_patch_failed", `The patch for session "${req.sessionKey}" did not apply in ${req.cwd}: ${err}`);
        }
      }
      return { ...session.result, toolCalls: session.result.toolCalls.map((c) => ({ ...c })), usage: { ...session.result.usage } };
    },
  };
}

// Recording format: what the recorder writes and the replay backend reads.
// A recording is a directory with manifest.json and sessions.jsonl (one line per agent session).
// Shared contract file: builders import it and never edit it.
import { z } from "zod";

export const RECORDING_FORMAT = "longrun.recording/v1";

export const ManifestSchema = z.strictObject({
  format: z.literal(RECORDING_FORMAT),
  name: z.string().min(1).max(100),
  created_at: z.iso.datetime({ offset: true }),
  /**
   * live: real model output captured by the recorder from the sdk or cli backend.
   * scripted: hand-written sessions used to test the harness's control logic. Never presented as model output.
   */
  source: z.enum(["live", "scripted"]),
  backend: z.string().min(1).max(50),
  model: z.string().min(1).max(100),
  longrun_version: z.string().min(1).max(50),
  goal: z.string().min(1).max(4000),
  notes: z.string().max(4000).default(""),
});
export type Manifest = z.infer<typeof ManifestSchema>;

export const RecordedSessionSchema = z.strictObject({
  key: z.string().min(1).max(200),
  role: z.enum(["planner", "worker", "evaluator"]),
  result: z.strictObject({
    ok: z.boolean(),
    finalText: z.string(),
    sessionId: z.string().optional(),
    model: z.string(),
    usage: z.strictObject({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      cacheReadTokens: z.number().int().nonnegative(),
      cacheWriteTokens: z.number().int().nonnegative(),
    }),
    costUsd: z.number().nonnegative().optional(),
    numTurns: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative(),
    toolCalls: z.array(
      z.strictObject({
        name: z.string(),
        args: z.string(),
        ok: z.boolean(),
        startOffsetMs: z.number().int().nonnegative(),
        endOffsetMs: z.number().int().nonnegative(),
      }),
    ),
    error: z.string().optional(),
  }),
  /**
   * The session's effect on its working directory: output of `git diff --binary HEAD` after staging every
   * change (including new files and .longrun-handoff.json). Empty for planner and evaluator sessions.
   * Replay applies it with `git apply --binary` in the request's cwd.
   */
  patch: z.string(),
});
export type RecordedSession = z.infer<typeof RecordedSessionSchema>;

/**
 * Scripted sessions: hand-written agent behaviour for tests, eval scenarios and the no-key demo.
 * Keyed by session key. The scripted backend applies `writes` to the request's cwd (never outside it)
 * and returns the rest as the AgentResult. Clearly labelled "scripted" everywhere it surfaces.
 */
export const ScriptedSessionSchema = z.strictObject({
  ok: z.boolean().default(true),
  error: z.string().optional(),
  finalText: z.string().default(""),
  /** Repo-relative path -> new file content, or null to delete the file. */
  writes: z.record(z.string(), z.string().nullable()).default({}),
  /** Repo-relative path -> symlink target. Exists so attack scenarios can test symlink rejection. */
  symlinks: z.record(z.string(), z.string()).default({}),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().optional(),
  numTurns: z.number().int().nonnegative().default(1),
  durationMs: z.number().int().nonnegative().default(1000),
  toolCalls: z
    .array(
      z.strictObject({
        name: z.string(),
        args: z.string().default("{}"),
        ok: z.boolean().default(true),
        startOffsetMs: z.number().int().nonnegative().default(0),
        endOffsetMs: z.number().int().nonnegative().default(0),
      }),
    )
    .default([]),
});
export type ScriptedSession = z.infer<typeof ScriptedSessionSchema>;
export const ScriptSchema = z.record(z.string(), ScriptedSessionSchema);
export type Script = z.infer<typeof ScriptSchema>;

export const MANIFEST_FILE = "manifest.json";
export const SESSIONS_FILE = "sessions.jsonl";

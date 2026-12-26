// What every CLI adapter does the same way.
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import type { AgentRequest, AgentResult, Failure, FailureKind, ModelRef, Usage } from "../types.ts";
import { baseEnv, classifyFailure, noUsage, runProcess, scrubSecrets, type SpawnResult } from "./process.ts";

/** API keys bill by the token, so they are only passed when the person says so. */
export const apiKeysAllowed = (): boolean => process.env["LONGRUN_ALLOW_API_KEYS"] === "1";

/** For the "not signed in" message, so that a key that is set but not used is no riddle. */
export const unusedKey = (...names: string[]): string => {
  const name = apiKeysAllowed() ? undefined : names.find((n) => process.env[n]);
  return name ? ` ${name} is set but not used, because it bills by the token. To allow that, set LONGRUN_ALLOW_API_KEYS=1.` : "";
};

export function childEnv(ref: ModelRef, names: string[]): Record<string, string> {
  return { ...baseEnv(names), ...ref.env };
}

export function findBinary(bin: string, cwd: string = process.cwd()): string | null {
  const paths = bin.includes("/")
    ? [resolve(cwd, bin)]
    : (process.env["PATH"] ?? "").split(delimiter).map((dir) => join(dir || ".", bin));
  for (const path of paths) {
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      // try the next one
    }
  }
  return null;
}

export function probe(argv: string[], env: Record<string, string>): Promise<SpawnResult> {
  return runProcess({ argv, env, cwd: process.cwd(), timeoutMs: 20_000 });
}

export function runSession(argv: string[], env: Record<string, string>, req: AgentRequest, onLine?: (line: string) => void): Promise<SpawnResult> {
  return runProcess({
    argv,
    env,
    cwd: req.cwd,
    stdin: req.prompt,
    timeoutMs: req.timeoutMs,
    ...(req.signal ? { signal: req.signal } : {}),
    ...(req.logFile ? { logFile: req.logFile } : {}),
    ...(onLine ? { onLine } : {}),
  });
}

/** A JSON object from one line of CLI output, or null for anything else. */
export function parseLine(line: string): Record<string, unknown> | null {
  if (!line.trimStart().startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(line);
    return record(value);
  } catch {
    return null;
  }
}
export const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
export const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export interface Outcome {
  text: string;
  usage?: Usage | undefined;
  sessionId?: string | undefined;
  model?: string | undefined;
  failure?: { kind?: FailureKind | undefined; message: string; resetsAt?: string | undefined } | undefined;
}

/** Turns what an adapter parsed into a result. Why longrun stopped a session outranks what the CLI said. */
export function toResult(proc: SpawnResult, argv: string[], outcome: Outcome): AgentResult {
  let failure: Failure | undefined;
  if (proc.aborted) failure = { kind: "aborted", message: "Stopped by longrun." };
  else if (proc.spawnError) failure = { kind: "error", message: `Could not start ${argv[0]}: ${proc.spawnError}` };
  else if (outcome.failure) {
    const { message, resetsAt } = outcome.failure;
    const kind = outcome.failure.kind ?? classifyFailure(message).kind;
    failure = { kind, message: scrubSecrets(message).slice(0, 2_000), ...(resetsAt ? { resetsAt } : {}) };
  }
  // A session that finished just as the clock ran out still counts.
  if (proc.timedOut && !proc.aborted && failure) failure = { kind: "timeout", message: "The session ran out of time and was stopped." };
  return {
    ok: !failure,
    text: scrubSecrets(outcome.text),
    usage: outcome.usage ?? noUsage(),
    durationMs: proc.durationMs,
    ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
    ...(outcome.model ? { model: outcome.model } : {}),
    ...(failure ? { failure } : {}),
  };
}

/** The best words a CLI left behind when it gave no structured error. */
export function lastWords(proc: SpawnResult): string {
  const text = (proc.stderr.trim() || proc.stdout.trim()).slice(-1_500);
  return text || `The CLI exited with code ${proc.code} and no output.`;
}

// Run state shared by build, evaluate and merge: the run directory inside the repo, the per-run work
// directory outside it, loading a run with its contract hash checked, and running acceptance checks on a
// pinned commit, each in its own throwaway checkout.
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseContract } from "../contract/schema.ts";
import type { Check, Contract } from "../contract/schema.ts";
import type { SpanHandle, Tracer } from "../trace/types.ts";
import { runCheck } from "./checks.ts";
import type { RunGuard } from "./integrity.ts";
import { sha256 } from "./integrity.ts";
import type { CheckRun, RunSummary } from "./types.ts";
import { BudgetExhaustedError } from "./session.ts";
import { addDetachedWorktree, removeWorktree } from "./worktree.ts";

export const SUMMARY_FORMAT = "longrun.summary/v1";

/** <repoDir>/.longrun/runs/<runId> */
export function runDirFor(repoDir: string, runId: string): string {
  return join(repoDir, ".longrun", "runs", runId);
}

export function assertRunId(runId: string): void {
  // The run id becomes a directory name and part of branch names.
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(runId)) {
    throw new Error(`invalid run id ${JSON.stringify(runId)}: use letters, digits, "-" and "_" only`);
  }
}

/**
 * A fresh directory for one run's (or one merge's or evaluation's) worktrees under the system temp dir:
 * <tmp>/longrun-<runId>-<random>/. Outside the repository, so code running in a worktree cannot reach
 * the run's contract or summary through a relative path such as ../../contract.yaml.
 */
export function makeWorkDir(runId: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `longrun-${runId}-`));
}

/**
 * Reads a run's summary and frozen contract. Refuses when the contract's SHA-256 differs from the one
 * recorded when the run started, or when no hash was recorded: the contract decides which checks run
 * and who owns what, so a changed one is never trusted.
 */
export async function loadRun(repoDir: string, runId: string): Promise<{ summary: RunSummary; contract: Contract; runDir: string; contractSha256: string }> {
  assertRunId(runId);
  const runDir = runDirFor(repoDir, runId);
  let summary: RunSummary;
  try {
    summary = JSON.parse(await readFile(join(runDir, "summary.json"), "utf8")) as RunSummary;
  } catch (err) {
    throw new Error(`cannot read run ${runId}: ${(err as Error).message}`, { cause: err });
  }
  if (summary.format !== SUMMARY_FORMAT || summary.runId !== runId) throw new Error(`run ${runId} has an unrecognised summary.json`);
  const text = await readFile(join(runDir, "contract.yaml"));
  const hash = sha256(text);
  if (typeof summary.contractSha256 !== "string") {
    throw new Error(`run ${runId} records no contract hash, so its contract.yaml cannot be verified; rebuild it with this version of longrun`);
  }
  if (hash !== summary.contractSha256) {
    throw new Error(
      `refusing run ${runId}: its contract.yaml has changed since the run started (sha-256 ${hash}, recorded ${summary.contractSha256}). Something rewrote the approved contract.`,
    );
  }
  // Summaries written before cacheTokens was recorded lack it.
  for (const cost of [summary.costByRole.planner, summary.costByRole.worker, summary.costByRole.evaluator, summary.totals]) {
    cost.cacheTokens = typeof cost.cacheTokens === "number" ? cost.cacheTokens : 0;
  }
  return { summary, contract: parseContract(text.toString("utf8")), runDir, contractSha256: hash };
}

export interface PinnedChecksOptions {
  repoDir: string;
  /** The commit to check out, pinned in memory by the caller; never a branch name. */
  commit: string;
  checks: Check[];
  /** The contract's check_env: extra environment variable names passed to every check. */
  env?: readonly string[];
  /** Aborts the running check (its process group is killed) and skips the rest (Ctrl-C). */
  signal?: AbortSignal;
  /** Where the throwaway checkouts go (the run's work dir). */
  workDir: string;
  /** Prefix for checkout names, for example "r2" or "merge". */
  label: string;
  guard: RunGuard;
  tracer: Tracer;
  parent: SpanHandle;
  now: () => number;
  round?: number;
  /** Called with each check run as soon as it finishes, so a run stopped part way still records it. */
  onRun?: (run: CheckRun) => void;
  /** Milliseconds left of the wall-clock budget: caps each check's timeout; no check starts once it is spent. */
  wallClockLeftMs?: () => number;
}

/**
 * Runs each check in contract order in its own fresh detached checkout of `commit`, removed right
 * after, so a check can neither commit onto a branch through its HEAD nor leave files (ignored or not)
 * for a later check. After every check the guard verifies branches, config and run files and throws
 * IntegrityError on any change. Each check is traced as an execute_tool span acceptance_check:<id>.
 * Once `signal` is aborted no further check starts, so fewer runs than checks come back.
 */
export async function runPinnedChecks(o: PinnedChecksOptions): Promise<CheckRun[]> {
  const runs: CheckRun[] = [];
  for (const [i, original] of o.checks.entries()) {
    if (o.signal?.aborted) break;
    let check = original;
    if (o.wallClockLeftMs !== undefined) {
      const left = Math.floor(o.wallClockLeftMs());
      if (!(left > 0)) throw new BudgetExhaustedError("budget_wall_clock", `no wall-clock time is left for check ${check.id}`);
      if (left < check.timeout_ms) check = { ...check, timeout_ms: left };
    }
    const wt = await addDetachedWorktree(o.repoDir, { path: join(o.workDir, "checks", `${o.label}-${i + 1}`), commit: o.commit });
    let run: CheckRun;
    try {
      await o.guard.trackWorktree(wt.gitDir);
      const startMs = o.now();
      const span = o.tracer.start(
        "execute_tool",
        {
          "gen_ai.tool.name": `acceptance_check:${check.id}`,
          "gen_ai.tool.call.arguments": check.run,
          ...(o.round !== undefined ? { "longrun.round": o.round } : {}),
        },
        o.parent,
        startMs,
      );
      run = await runCheck(check, wt.path, { env: o.env ?? [], ...(o.signal ? { signal: o.signal } : {}) });
      o.tracer.end(
        span,
        {
          "longrun.check_passed": run.passed,
          "longrun.exit_code": run.exitCode,
          ...(run.passed ? {} : { "error.type": run.timedOut ? "timeout" : "check_failed" }),
        },
        Math.max(o.now(), startMs + run.durationMs),
      );
    } finally {
      o.guard.untrackWorktree(wt.gitDir);
      await removeWorktree(o.repoDir, wt.path, { gitDir: wt.gitDir });
    }
    runs.push(run);
    o.onRun?.(run);
    await o.guard.verify(`check ${check.id}`);
  }
  return runs;
}

/** One evaluator session's text as it is, or each session's text under a header line. */
export function formatEvaluatorTexts(sessions: [key: string, text: string][]): string {
  if (sessions.length === 1) return sessions[0]?.[1] ?? "";
  return sessions.map(([key, text]) => `----- ${key} -----\n${text}`).join("\n\n");
}

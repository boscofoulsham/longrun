// Run records shared by the core, the CLI, the report and the eval suite.
// Shared contract file: builders import it and never edit it.
import { z } from "zod";

/** Written by a worker at the root of its worktree as .longrun-handoff.json before it stops. */
export const HandoffSchema = z.object({
  status: z.enum(["done", "partial", "blocked"]),
  summary: z.string().max(4000),
  /** What is left, one item per entry. Empty when status is done. */
  remaining: z.array(z.string().max(1000)).max(50).default([]),
  /** Notes for the next session of this worker after a context reset. */
  notes_for_next: z.string().max(4000).default(""),
});
export type Handoff = z.infer<typeof HandoffSchema>;

/** The evaluator's reply: a JSON object in its final message (inside a ```json fence or bare). */
export const EvaluatorReplySchema = z.object({
  items: z
    .array(
      z.object({
        /** A check id from the contract. */
        id: z.string(),
        verdict: z.enum(["pass", "fail"]),
        evidence: z.string().max(4000),
        /** What the owning worker should change. Required in spirit when verdict is fail. */
        notes_for_worker: z.string().max(4000).default(""),
      }),
    )
    .max(50),
  summary: z.string().max(4000).default(""),
});
export type EvaluatorReply = z.infer<typeof EvaluatorReplySchema>;

export interface CheckRun {
  checkId: string;
  command: string;
  exitCode: number | null;
  passed: boolean;
  timedOut: boolean;
  durationMs: number;
  /** Last 4,000 characters of combined stdout and stderr. */
  outputTail: string;
}

/**
 * Final verdict for one check in one round. The harness runs every check itself; the evaluator can
 * only make a verdict stricter. final is "pass" only when harness is "pass" AND evaluator is "pass":
 * a missing evaluator verdict is a fail, because nothing ships without an independent verdict.
 */
export interface ItemVerdict {
  checkId: string;
  harness: "pass" | "fail";
  evaluator: "pass" | "fail" | "missing";
  final: "pass" | "fail";
  evidence: string;
  notesForWorker: string;
  /** Workers this item is routed to when it fails (owners of the deliverables it covers). */
  owners: string[];
}

export interface OwnershipViolation {
  workerId: string;
  round: number;
  session: number;
  /** Repo-relative paths that were outside the worker's ownership, reserved, or symlinks. */
  paths: string[];
  reason: "unowned" | "reserved" | "symlink" | "submodule" | "case_collision";
}

export interface WorkerSessionRecord {
  workerId: string;
  round: number;
  session: number;
  sessionKey: string;
  ok: boolean;
  handoff: Handoff | null;
  /** Files the worker changed in this session (accepted or not). */
  changedPaths: string[];
  accepted: boolean;
  commit: string | null;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  error?: string;
}

export interface RoundRecord {
  round: number;
  workers: WorkerSessionRecord[];
  violations: OwnershipViolation[];
  /** Worker ids merged into the integration branch this round, in merge order. */
  mergeOrder: string[];
  checks: CheckRun[];
  verdicts: ItemVerdict[];
  evaluatorOk: boolean;
  evaluatorSummary: string;
  passed: boolean;
  /** The integration commit the checks and the evaluator ran on, pinned in memory, never re-read from the branch. */
  integrationHead?: string;
  /** One entry per harness merge this round: the accepted worker commit and the merge commit made from it. */
  merges?: Array<{ workerId: string; workerCommit: string; commit: string }>;
  /**
   * Accepted worker commits that conflicted with the integration branch and were not merged: failing
   * items of the round, routed back to their worker, which retries on the new integration head next round.
   */
  mergeConflicts?: Array<{ workerId: string; workerCommit: string; paths: string[] }>;
}

/** merge_failed: `longrun merge` made the result branch but a check failed when rerun there. */
export type RunStatus = "planned" | "building" | "evaluating" | "passed" | "failed" | "budget_exhausted" | "merged" | "merge_failed";

export type StopReason =
  | "all_checks_passed"
  | "max_rounds"
  | "budget_cost"
  | "budget_tokens"
  | "budget_wall_clock"
  | "no_progress"
  | "error"
  /** Something an untrusted step could change (a branch, git config, a run file) was not as the harness left it. */
  | "integrity"
  /** The user interrupted the run (Ctrl-C or SIGTERM); running sessions and checks were aborted. */
  | "interrupted";

export interface RoleCost {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  /** Cache read plus cache write tokens. With Claude Code most input arrives this way. */
  cacheTokens: number;
  sessions: number;
  durationMs: number;
}

/** Written to .longrun/runs/<runId>/summary.json at the end of `build`, updated by `merge`. */
export interface RunSummary {
  format: "longrun.summary/v1";
  runId: string;
  goal: string;
  backend: string;
  status: RunStatus;
  stopReason: StopReason;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  baseCommit: string;
  integrationBranch: string;
  rounds: RoundRecord[];
  costByRole: { planner: RoleCost; worker: RoleCost; evaluator: RoleCost };
  totals: RoleCost;
  /** Set by merge: the branch the result was merged into locally and the final check runs. */
  merge?: { into: string; commit: string; checks: CheckRun[]; passed: boolean };
  /** SHA-256 of the frozen contract.yaml. merge and evaluate refuse a run whose contract no longer matches. */
  contractSha256?: string;
  /** The per-run directory under the system temp dir that held the worktrees, outside the repository. */
  workDir?: string;
  /** Set when the run stopped with stopReason "integrity": after which step, what had changed, and which branches were put back. */
  integrity?: { step: string; problems: string[]; restored: string[] };
}

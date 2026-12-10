// The build loop (DESIGN.md 3.8). Run files live in <repo>/.longrun/runs/<runId>/; worktrees live in a
// per-run directory under the system temp dir. Every worker works in its own worktree on its own branch,
// but controls only file contents: after each session the harness checks the worktree's tree against the
// worker's ownership and commits it itself, dropping whatever commits the session made. Accepted commits
// are merged by sha, with a pinned merge base and without a worktree, into the integration branch, which
// the harness moves only with a compare-and-swap after checking the merge tree to tree. Checks and the
// evaluator run in throwaway checkouts of a pinned commit, and after every untrusted step (worker session,
// check, evaluator session) the run guard verifies that branches, refs, git config and run files are as
// the harness left them, stopping the run with "integrity" if not. evaluateRun and mergeRun live in their
// own modules.
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentBackend, AgentRequest, AgentResult, AgentRole, Usage } from "../backends/types.ts";
import { ContractError, saveContract } from "../contract/schema.ts";
import type { Contract, Worker } from "../contract/schema.ts";
import { estimateCostUsd } from "../trace/cost.ts";
import type { SpanHandle, Tracer } from "../trace/types.ts";
import { BudgetTracker, emptyCost } from "./budget.ts";
import type { BudgetStop } from "./budget.ts";
import { BudgetExhaustedError, runAgentSession } from "./session.ts";
import type { SessionHooks, SessionOutcome } from "./session.ts";
import { evaluate } from "./evaluator.ts";
import { exists, json, writeAtomic } from "./fs.ts";
import { worktreeTree } from "./capture.ts";
import { ObjectIntegrityError, changedTreePaths, commitTree, git, gitOkNoFilters, moveBranch, resolveRef, treePaths, verifiedTree, verifyObjectStore } from "./git.ts";
import { synthesiseHandoff, takeHandoff } from "./handoff.ts";
import { IntegrityError, RunGuard, harnessMergeMessage, mergeProblems, recordIntegrityStop, sha256, workerCommitMessage } from "./integrity.ts";
import { checkOwnership, validateOwnershipLayout } from "./ownership.ts";
import { buildWorkerPrompt, newFenceNonce, workerSystemPrompt } from "./prompts.ts";
import type { WorkerFeedbackItem } from "./prompts.ts";
import { SUMMARY_FORMAT, assertRunId, formatEvaluatorTexts, makeWorkDir, runDirFor, runPinnedChecks } from "./run-dir.ts";
import type { Handoff, OwnershipViolation, RoundRecord, RunSummary, StopReason, WorkerSessionRecord } from "./types.ts";
import { addDetachedWorktree, createBranch, createWorktree, ensureExcluded, mergeCommits, removeWorktree, restoreGitfile } from "./worktree.ts";
import type { WorktreeInfo } from "./worktree.ts";

export { runDirFor } from "./run-dir.ts";
export { evaluateRun } from "./evaluate-run.ts";
export { mergeRun } from "./merge-run.ts";
export type { MergeOptions } from "./merge-run.ts";

const DEFAULT_SESSION_TIMEOUT_MS = 30 * 60_000;

export interface SessionEvent {
  kind: "session";
  key: string;
  role: AgentRole;
  /** Workers only: whether the session's work was accepted. */
  accepted?: boolean;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
}

export interface BuildOptions {
  repoDir: string;
  contract: Contract; // must have status "approved"; runBuild throws otherwise
  backend: AgentBackend;
  tracer: Tracer;
  defaultModel: string; // used when contract.models has no entry for a role
  runId?: string; // default newRunId()
  parallel?: number; // max concurrent workers, default: number of workers
  memoryContext?: string; // pre-rendered by integrations/memory.ts, given to every worker
  now?: () => number; // injectable clock for tests
  log?: (line: string) => void; // progress lines for the CLI
  sessionTimeoutMs?: number; // per agent session, default 30 minutes
  /** Keep the worktrees on disk when the run ends (--keep-worktrees). Branches are always kept. */
  keepWorktrees?: boolean;
  /**
   * What the planner spent, from plan(). Recorded into the budget tracker as role "planner" before the first
   * worker session, so it shows in costByRole.planner and the totals and counts against max_cost_usd and max_tokens.
   */
  planner?: { costUsd: number; inputTokens: number; outputTokens: number; cacheTokens?: number; durationMs: number; sessions: number };
  /** Structured progress, one event per finished session, for callers that show tokens and cost. `log` is unaffected. */
  onEvent?: (e: SessionEvent) => void;
  /** Cost estimate for backends that report no cost. Defaults to the price table in trace/cost.ts. */
  estimateCost?: (model: string, usage: Usage) => number | undefined;
  /**
   * Interrupts the run (Ctrl-C): no new session or check starts, running ones are aborted through their
   * AgentRequest.signal and runCheck signal, worktrees are cleaned up and the run ends with status
   * "failed" and stopReason "interrupted".
   */
  signal?: AbortSignal;
  /** Where the run guard looks for the user's Claude Code files; defaults to userClaudeDir() (tests point it at a temp dir). */
  claudeDir?: string;
  /** The home directory `@~/` imports resolve from in the guard; defaults to os.homedir(). */
  homeDir?: string;
}

/** Thrown by the budget check before a session; caught by runBuild, which stops the run. */
class BudgetStopError extends Error {
  readonly reason: BudgetStop;
  constructor(reason: BudgetStop) {
    super(`budget exhausted: ${reason}`);
    this.name = "BudgetStopError";
    this.reason = reason;
  }
}

/** Thrown once the build's signal is aborted, at the next point the run can stop cleanly; caught by runBuild. */
class InterruptedError extends Error {
  constructor() {
    super("the run was interrupted");
    this.name = "InterruptedError";
  }
}

function throwIfInterrupted(ctx: RunContext): void {
  if (ctx.opts.signal?.aborted) throw new InterruptedError();
}

/** Milliseconds left of the contract's max_wall_minutes for a run that started at startedAtMs. */
export function wallClockLeft(contract: Contract, now: () => number, startedAtMs: number): number {
  return contract.budgets.max_wall_minutes * 60_000 - (now() - startedAtMs);
}

/** "20261209-114500-a1b2" style: UTC date-time plus 4 hex. */
export function newRunId(now: number = Date.now()): string {
  const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}

/**
 * Splits the workers in `todo` into levels that can run in parallel, in topological order over
 * depends_on and in contract order within a level. A dependency outside `todo` is treated as met.
 */
export function dependencyLevels(workers: readonly Worker[], todo: ReadonlySet<string>): Worker[][] {
  let pending = workers.filter((w) => todo.has(w.id));
  const placed = new Set<string>();
  const levels: Worker[][] = [];
  while (pending.length > 0) {
    const level = pending.filter((w) => w.depends_on.every((d) => !todo.has(d) || placed.has(d)));
    // The contract schema rejects cycles; this guards against a contract built without it.
    if (level.length === 0) throw new Error(`workers have a dependency cycle: ${pending.map((w) => w.id).join(", ")}`);
    for (const w of level) placed.add(w.id);
    levels.push(level);
    pending = pending.filter((w) => !placed.has(w.id));
  }
  return levels;
}

/**
 * Runs fn over items with at most `limit` running at once. After the first failure no new item
 * starts, the ones already running finish, then the first error is thrown.
 */
export async function runPool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const lane = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const item = items[next++] as T;
      try {
        await fn(item);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
      }
    }
  };
  const lanes = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  await Promise.all(Array.from({ length: lanes }, lane));
  if (failed) throw firstError;
}

/** The commands of the checks covering a worker's deliverables, in contract order, then the contract's worker_commands, without repeats. */
export function commandsForWorker(contract: Contract, workerId: string): string[] {
  const mine = new Set(contract.deliverables.filter((d) => d.owner === workerId).map((d) => d.id));
  return [...new Set([...contract.checks.filter((c) => c.deliverables.some((d) => mine.has(d))).map((c) => c.run), ...contract.worker_commands])];
}

/**
 * Runs a harness git command that writes files into a worker's worktree (reset --hard, clean, checkout),
 * right after verifying the run guard and with every configured filter switched off
 * (gitOkNoFilters; core.attributesFile=/dev/null is on every harness command). What remains is the
 * window between that verification, the filter listing and git reading its config at startup, in which
 * a process running at the same time (another worker's session) could define a new filter (DESIGN.md 3.1).
 */
async function writeWorktree(ctx: RunContext, wt: WorktreeInfo, step: string, args: string[]): Promise<void> {
  await ctx.guard.verify(step);
  await gitOkNoFilters(args, { cwd: wt.path, gitDir: wt.gitDir });
}

/** Puts a worktree back to a commit: tracked files reset, untracked and ignored files and nested repositories removed. */
async function resetWorktree(ctx: RunContext, wt: WorktreeInfo, commit: string, step: string): Promise<void> {
  await writeWorktree(ctx, wt, step, ["reset", "--hard", "--quiet", commit]);
  await writeWorktree(ctx, wt, step, ["clean", "-ffdx", "--quiet"]);
}

// ---------------------------------------------------------------------------------------------
// runBuild

interface RunContext {
  opts: BuildOptions;
  contract: Contract;
  contractSha256: string;
  repoDir: string;
  runId: string;
  runDir: string;
  /** <tmp>/longrun-<runId>-<random>: every worktree of the run, outside the repository. */
  workDir: string;
  integrationBranch: string;
  baseCommit: string;
  now: () => number;
  root: SpanHandle;
  budget: BudgetTracker;
  hooks: SessionHooks;
  /** Worker sessions that can run at once in the level being built. */
  concurrency: { workers: number };
  guard: RunGuard;
  summary: RunSummary;
  /** The round in progress, recorded in the summary when it ends (or when the run stops part way). */
  current: RoundRecord | null;
  /** Worktrees created by this run and still on disk, by path, removed when it ends. */
  worktrees: Map<string, WorktreeInfo>;
  /** Final text of every evaluator session, by session key. */
  evaluatorTexts: Map<string, string>;
  progress: (line: string) => Promise<void>;
}

/** Runs the build loop of DESIGN.md 3.8 for an approved contract and returns the final summary. */
export async function runBuild(opts: BuildOptions): Promise<RunSummary> {
  const contract = opts.contract;
  if (contract.status !== "approved") {
    throw new ContractError("refusing to build a contract that is not approved", [
      `status is "${contract.status}": review the contract, then approve it (or pass --yes)`,
    ]);
  }
  const layoutIssues = validateOwnershipLayout(contract);
  if (layoutIssues.length > 0) throw new ContractError("the contract's ownership layout is not safe", layoutIssues);

  const now = opts.now ?? Date.now;
  const startedAtMs = now();
  const runId = opts.runId ?? newRunId(startedAtMs);
  assertRunId(runId);
  const repoDir = resolve(opts.repoDir);
  const runDir = runDirFor(repoDir, runId);
  if (await exists(runDir)) throw new Error(`run ${runId} already exists at ${runDir}`);

  await ensureExcluded(repoDir);
  const baseCommit = await resolveRef(repoDir, contract.base);
  // Snapshot before the first untrusted step, and before the run directory and branch exist, so a guard
  // that cannot take its snapshot (a user file it cannot watch in full) leaves nothing half made. From
  // here on nothing outside the harness may change what it holds.
  const guard = await RunGuard.create(repoDir, baseCommit, { runId, claudeDir: opts.claudeDir, homeDir: opts.homeDir });
  for (const dir of ["handoffs", "checks", "evaluator"]) await mkdir(join(runDir, dir), { recursive: true });
  const contractPath = join(runDir, "contract.yaml");
  await saveContract(contractPath, contract);
  const contractSha256 = sha256(await readFile(contractPath));
  const integrationBranch = `longrun/${runId}/integration`;
  await createBranch(repoDir, integrationBranch, baseCommit);
  const workDir = await makeWorkDir(runId);

  guard.expectBranch(integrationBranch, baseCommit);
  guard.expectFile(contractPath, contractSha256);

  const budget = new BudgetTracker(contract.budgets, now, startedAtMs);
  // cacheTokens is optional at this boundary: plan sidecars written before it existed lack it.
  if (opts.planner) budget.addRole("planner", { ...opts.planner, cacheTokens: opts.planner.cacheTokens ?? 0 });
  const evaluatorTexts = new Map<string, string>();
  // Worker sessions that can run at once in the current dependency level, for the per-session spend cap.
  const concurrency = { workers: 1 };
  const hooks: SessionHooks = {
    now,
    estimateCost: opts.estimateCost ?? estimateCostUsd,
    beforeSession: () => {
      if (opts.signal?.aborted) throw new InterruptedError();
      const reason = budget.exceeded();
      if (reason) throw new BudgetStopError(reason);
    },
    // Each session's spend cap: what is left of the run's budget, shared by the sessions that can run at
    // once (the workers of a level, bounded by parallel; the evaluator runs alone).
    sessionBudgetUsd: (req) => budget.remainingCostUsd() / (req.role === "worker" ? concurrency.workers : 1),
    // Every session's timeout is capped at what is left of max_wall_minutes.
    wallClockLeftMs: () => wallClockLeft(contract, now, startedAtMs),
    ...(opts.signal ? { signal: opts.signal } : {}),
    afterSession: (o: SessionOutcome) => {
      budget.record(o.req.role, {
        costUsd: o.costUsd,
        inputTokens: o.result.usage.inputTokens,
        outputTokens: o.result.usage.outputTokens,
        cacheTokens: o.result.usage.cacheReadTokens + o.result.usage.cacheWriteTokens,
        durationMs: o.result.durationMs,
      });
      // Worker events are emitted once the session's acceptance is known.
      if (o.req.role !== "worker") opts.onEvent?.(sessionEvent(o.req.sessionKey, o.req.role, o.costUsd, o.result));
      if (o.req.role === "evaluator") evaluatorTexts.set(o.req.sessionKey, o.result.finalText);
    },
  };

  let progressChain = Promise.resolve();
  const progressFile = join(runDir, "progress.md");
  const progress = (line: string): Promise<void> => {
    const stamped = `${new Date(now()).toISOString().slice(11, 19)} ${line}`;
    opts.log?.(stamped);
    // Chained so lines from parallel workers never interleave or reorder.
    progressChain = progressChain.then(() => appendFile(progressFile, `- ${stamped}\n`, "utf8"));
    return progressChain;
  };

  const root = opts.tracer.start(
    "invoke_agent",
    {
      "gen_ai.agent.name": "longrun",
      "longrun.role": "run",
      "gen_ai.provider.name": opts.backend.provider,
      "gen_ai.request.model": opts.defaultModel,
      "longrun.run_id": runId,
      "longrun.phase": "build",
    },
    undefined,
    startedAtMs,
  );

  const ctx: RunContext = {
    opts,
    contract,
    contractSha256,
    repoDir,
    runId,
    runDir,
    workDir,
    integrationBranch,
    baseCommit,
    now,
    root,
    budget,
    hooks,
    concurrency,
    guard,
    current: null,
    worktrees: new Map(),
    evaluatorTexts,
    progress,
    summary: {
      format: SUMMARY_FORMAT,
      runId,
      goal: contract.goal,
      backend: opts.backend.name,
      status: "building",
      // Only meaningful once status is final; overwritten when the run stops.
      stopReason: "max_rounds",
      startedAt: new Date(startedAtMs).toISOString(),
      endedAt: new Date(startedAtMs).toISOString(),
      durationMs: 0,
      baseCommit,
      integrationBranch,
      rounds: [],
      costByRole: { planner: emptyCost(), worker: emptyCost(), evaluator: emptyCost() },
      totals: emptyCost(),
      contractSha256,
      workDir,
    },
  };

  let failure: unknown = null;
  let summaryError: unknown = null;
  try {
    await progress(`run ${runId} started from ${baseCommit.slice(0, 12)} with ${contract.workers.length} worker(s), backend ${opts.backend.name}; worktrees in ${workDir}`);
    await writeSummary(ctx);
    const end = await buildLoop(ctx);
    ctx.summary.status = end.status;
    ctx.summary.stopReason = end.stopReason;
  } catch (err) {
    if (err instanceof BudgetStopError || err instanceof BudgetExhaustedError) {
      ctx.summary.status = "budget_exhausted";
      ctx.summary.stopReason = err.reason;
    } else if (err instanceof InterruptedError) {
      ctx.summary.status = "failed";
      ctx.summary.stopReason = "interrupted";
      await progress("interrupted: running sessions and checks were stopped");
    } else if (err instanceof IntegrityError) {
      ctx.summary.status = "failed";
      ctx.summary.stopReason = "integrity";
      // Recorded outside the run directory before anything else, so evaluate and merge refuse the run
      // even if summary.json cannot be written below.
      const unrecorded = await recordIntegrityStop(repoDir, runId, err.step, err.problems);
      const restored = await guard.restoreBranches();
      ctx.summary.integrity = { step: err.step, problems: unrecorded === null ? err.problems : [...err.problems, unrecorded], restored };
      await progress(`INTEGRITY: after ${err.step}: ${err.problems.join("; ")}`);
      if (unrecorded !== null) await progress(`INTEGRITY STOP NOT RECORDED: ${unrecorded}`);
      if (restored.length > 0) await progress(`put back where the harness left them: ${restored.join(", ")}`);
    } else {
      failure = err;
      ctx.summary.status = "failed";
      ctx.summary.stopReason = "error";
    }
    // A round cut short still cost money and may hold accepted work or check runs: keep it if any ran.
    if (ctx.current && (ctx.current.workers.length > 0 || ctx.current.checks.length > 0)) {
      ctx.current.evaluatorSummary ||= `The round stopped before evaluation finished: ${ctx.summary.stopReason}.`;
      ctx.summary.rounds.push(sortRound(contract, ctx.current));
    }
    ctx.current = null;
  }

  try {
    if (failure) await progress(`run failed with an error: ${(failure as Error).message ?? String(failure)}`);
    await progress(`run ended: ${ctx.summary.status} (${ctx.summary.stopReason}) after ${ctx.summary.rounds.length} round(s)`);
  } finally {
    await cleanupWorktrees(ctx);
    try {
      await writeSummary(ctx);
    } catch (err) {
      // Reported after the trace is closed. The summary on disk keeps a status that is not final, so
      // evaluate and merge refuse the run.
      summaryError = err;
    }
    const t = budget.totals();
    opts.tracer.end(
      root,
      {
        "gen_ai.usage.input_tokens": t.inputTokens,
        "gen_ai.usage.output_tokens": t.outputTokens,
        "longrun.cost_usd": t.costUsd,
        "longrun.status": ctx.summary.status,
        "longrun.stop_reason": ctx.summary.stopReason,
        "longrun.rounds": ctx.summary.rounds.length,
        ...(ctx.summary.status === "passed" ? {} : { "error.type": ctx.summary.stopReason }),
      },
      now(),
    );
    await opts.tracer.flush();
  }
  if (failure) throw failure;
  if (summaryError !== null) {
    throw new Error(
      `run ${runId} ended ${ctx.summary.status} (${ctx.summary.stopReason}), but its summary.json could not be written (${(summaryError as Error).message ?? String(summaryError)}); its status on disk is not final, so longrun evaluate and merge refuse it`,
      { cause: summaryError },
    );
  }
  return ctx.summary;
}

function sessionEvent(key: string, role: AgentRole, costUsd: number, result: AgentResult): SessionEvent {
  return { kind: "session", key, role, costUsd, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, durationMs: result.durationMs };
}

async function writeSummary(ctx: RunContext): Promise<void> {
  const endMs = ctx.now();
  ctx.summary.endedAt = new Date(endMs).toISOString();
  ctx.summary.durationMs = Math.max(0, endMs - Date.parse(ctx.summary.startedAt));
  ctx.summary.costByRole = ctx.budget.byRole();
  ctx.summary.totals = ctx.budget.totals();
  const path = join(ctx.runDir, "summary.json");
  const text = json(ctx.summary);
  await writeAtomic(path, text);
  // A summary rewritten by anything else during the run is an integrity failure.
  ctx.guard.expectFile(path, sha256(text));
}

async function addWorktree(ctx: RunContext, wt: WorktreeInfo): Promise<WorktreeInfo> {
  ctx.worktrees.set(wt.path, wt);
  await ctx.guard.trackWorktree(wt.gitDir);
  return wt;
}

async function dropWorktree(ctx: RunContext, path: string): Promise<void> {
  const wt = ctx.worktrees.get(path);
  if (!wt) return;
  ctx.guard.untrackWorktree(wt.gitDir);
  await removeWorktree(ctx.repoDir, wt.path, { gitDir: wt.gitDir });
  ctx.worktrees.delete(path);
}

/** Removes every worktree and then the work dir, unless --keep-worktrees. Never runs git inside a worktree. */
async function cleanupWorktrees(ctx: RunContext): Promise<void> {
  if (ctx.opts.keepWorktrees) return;
  for (const path of [...ctx.worktrees.keys()]) {
    try {
      await dropWorktree(ctx, path);
    } catch (err) {
      await ctx.progress(`could not remove worktree ${path}: ${(err as Error).message}`);
    }
  }
  await rm(ctx.workDir, { recursive: true, force: true });
}

/** Parallel workers finish in any order; records are kept in contract order, then by session. */
function sortRound(contract: Contract, r: RoundRecord): RoundRecord {
  const order = new Map(contract.workers.map((w, i) => [w.id, i]));
  r.workers.sort((a, b) => (order.get(a.workerId) ?? 0) - (order.get(b.workerId) ?? 0) || a.session - b.session);
  r.violations.sort((a, b) => (order.get(a.workerId) ?? 0) - (order.get(b.workerId) ?? 0) || a.session - b.session);
  return r;
}

/** The integration commit the harness last set, from memory. */
function integrationHead(ctx: RunContext): string {
  const head = ctx.guard.expected(ctx.integrationBranch);
  if (head === undefined) throw new Error("internal: the integration branch is not tracked");
  return head;
}

async function buildLoop(ctx: RunContext): Promise<{ status: RunSummary["status"]; stopReason: StopReason }> {
  const { contract } = ctx;
  const lastHandoffs = new Map<string, Handoff>();
  let previous: RoundRecord | null = null;

  for (let round = 1; round <= contract.budgets.max_rounds; round++) {
    const todo = new Set(
      previous === null
        ? contract.workers.map((w) => w.id)
        : [...previous.verdicts.filter((v) => v.final === "fail").flatMap((v) => v.owners), ...(previous.mergeConflicts ?? []).map((c) => c.workerId)],
    );
    const rr: RoundRecord = {
      round,
      workers: [],
      violations: [],
      mergeOrder: [],
      checks: [],
      verdicts: [],
      evaluatorOk: false,
      evaluatorSummary: "",
      passed: false,
      merges: [],
    };
    ctx.current = rr;
    ctx.summary.status = "building";
    await ctx.progress(`round ${round}: workers ${[...todo].join(", ") || "(none)"}`);

    for (const level of dependencyLevels(contract.workers, todo)) {
      const from = integrationHead(ctx);
      const accepted = new Map<string, string>();
      const parallel = ctx.opts.parallel ?? contract.workers.length;
      ctx.concurrency.workers = Math.max(1, Math.min(parallel, level.length));
      await runPool(level, parallel, async (worker) => {
        const feedback = previous ? feedbackFor(contract, previous, worker.id) : [];
        const out = await runWorkerRound(ctx, rr, worker, round, from, lastHandoffs.get(worker.id) ?? null, feedback);
        if (out.lastHandoff) lastHandoffs.set(worker.id, out.lastHandoff);
        if (out.acceptedCommit) accepted.set(worker.id, out.acceptedCommit);
      });
      throwIfInterrupted(ctx);
      // Merge in contract order within the level, so the result does not depend on which worker finished first.
      for (const worker of level) {
        const commit = accepted.get(worker.id);
        if (commit) await mergeAccepted(ctx, rr, worker, commit, round, from);
      }
    }
    sortRound(contract, rr);

    // Evaluate: the harness runs every check itself, then the evaluator judges a fresh checkout. Both
    // work on the integration commit pinned in memory, never on whatever the branch says now.
    ctx.summary.status = "evaluating";
    const head = integrationHead(ctx);
    rr.integrationHead = head;
    await runPinnedChecks({
      repoDir: ctx.repoDir,
      commit: head,
      checks: contract.checks,
      env: contract.check_env,
      ...(ctx.opts.signal ? { signal: ctx.opts.signal } : {}),
      workDir: ctx.workDir,
      label: `r${round}`,
      guard: ctx.guard,
      tracer: ctx.opts.tracer,
      parent: ctx.root,
      now: ctx.now,
      round,
      wallClockLeftMs: () => wallClockLeft(contract, ctx.now, Date.parse(ctx.summary.startedAt)),
      onRun: (run) => rr.checks.push(run),
    });
    // Checks cut short by an interrupt prove nothing: record what ran, then stop.
    throwIfInterrupted(ctx);
    await writeAtomic(join(ctx.runDir, "checks", `r${round}.json`), json(rr.checks));
    await ctx.progress(`round ${round}: checks ${rr.checks.map((c) => `${c.checkId} ${c.passed ? "pass" : "fail"}`).join(", ")}`);

    const evalWt = await addWorktree(ctx, await addDetachedWorktree(ctx.repoDir, { path: join(ctx.workDir, `eval-r${round}`), commit: head }));
    const ev = await evaluate({
      contract,
      cwd: evalWt.path,
      gitDir: evalWt.gitDir,
      baseCommit: ctx.baseCommit,
      headCommit: head,
      checks: rr.checks,
      round,
      backend: ctx.opts.backend,
      tracer: ctx.opts.tracer,
      model: contract.models.evaluator ?? ctx.opts.defaultModel,
      parent: ctx.root,
      timeoutMs: ctx.opts.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS,
      hooks: ctx.hooks,
    }).finally(async () => {
      if (!ctx.opts.keepWorktrees) await dropWorktree(ctx, evalWt.path);
    });
    await ctx.guard.verify(`the evaluator (round ${round})`);
    await writeEvaluatorText(ctx, round);
    throwIfInterrupted(ctx);

    rr.verdicts = ev.verdicts;
    rr.evaluatorOk = ev.ok;
    rr.evaluatorSummary = ev.summary;
    // A worker whose accepted work conflicted was not merged: its work is a failing item of the round.
    rr.passed = ev.ok && ev.verdicts.every((v) => v.final === "pass") && (rr.mergeConflicts ?? []).length === 0;
    if (rr.passed) {
      // Nothing untrusted runs after this point in the build: the backstop for anything the guard and the
      // verified tree walk cannot see is that every object in the store still matches its id.
      const storeProblems = await verifyObjectStore(ctx.repoDir);
      if (storeProblems.length > 0) throw new IntegrityError(`the object store check before passing round ${round}`, storeProblems);
    }
    ctx.summary.rounds.push(rr);
    ctx.current = null;
    await ctx.progress(
      `round ${round}: ${rr.passed ? "passed" : "failed"} (${ev.verdicts.map((v) => `${v.checkId} ${v.final}${v.harness !== v.final || v.evaluator !== v.final ? ` [harness ${v.harness}, evaluator ${v.evaluator}]` : ""}`).join(", ")})`,
    );
    await writeSummary(ctx);

    if (!ev.ok) return { status: "failed", stopReason: "error" };
    if (rr.passed) return { status: "passed", stopReason: "all_checks_passed" };
    if (!rr.workers.some((w) => w.accepted)) return { status: "failed", stopReason: "no_progress" };
    previous = rr;
  }
  return { status: "failed", stopReason: "max_rounds" };
}

/**
 * Merges one accepted worker commit, by sha, into the integration commit the harness holds in memory,
 * with the merge base pinned to `from`, the integration commit the worker's worktree was created from.
 * Before moving the integration branch (with a compare-and-swap) it checks the merge tree to tree:
 * what it changes must be owned by the worker and lie inside the worker's accepted work, so a merge can
 * never revert another worker's work. Verifies first that nothing moved the worker's branch since its
 * commit was accepted.
 */
async function mergeAccepted(ctx: RunContext, rr: RoundRecord, worker: Worker, commit: string, round: number, from: string): Promise<void> {
  const workerId = worker.id;
  await ctx.guard.verify(`the workers' sessions, before merging ${workerId}`);
  const ours = integrationHead(ctx);
  const message = harnessMergeMessage({ runId: ctx.runId, workerId, round, contractSha256: ctx.contractSha256 });
  const merged = await mergeCommits(ctx.repoDir, ours, commit, message, from);
  if (!merged.ok) {
    // Not dropped silently: a failing item of the round, routed back to the worker, which redoes the work
    // on the new integration head next round (feedbackFor).
    rr.mergeConflicts = [...(rr.mergeConflicts ?? []), { workerId, workerCommit: commit, paths: merged.conflicts }];
    await ctx.progress(`round ${round}: could not merge ${workerId}, conflicts in ${merged.conflicts.join(", ")}; its work is not merged and goes back to it next round`);
    return;
  }
  const problems = await mergeProblems(ctx.repoDir, worker, { base: from, ours, theirs: commit, merged: merged.commit });
  if (problems.length > 0) throw new IntegrityError(`merging ${workerId}`, problems);
  try {
    await moveBranch(ctx.repoDir, ctx.integrationBranch, merged.commit, ours);
  } catch (err) {
    throw new IntegrityError(`merging ${workerId}`, [`refs/heads/${ctx.integrationBranch} was not at ${ours} when the harness moved it: ${(err as Error).message}`]);
  }
  ctx.guard.expectBranch(ctx.integrationBranch, merged.commit);
  rr.mergeOrder.push(workerId);
  rr.merges?.push({ workerId, workerCommit: commit, commit: merged.commit });
  await ctx.progress(`round ${round}: merged ${workerId} (${commit.slice(0, 12)}) into the integration branch (${merged.commit.slice(0, 12)})`);
}

async function writeEvaluatorText(ctx: RunContext, round: number): Promise<void> {
  const prefix = `evaluator:r${round}:`;
  const sessions = [...ctx.evaluatorTexts].filter(([key]) => key.startsWith(prefix));
  await writeAtomic(join(ctx.runDir, "evaluator", `r${round}.txt`), formatEvaluatorTexts(sessions));
}

function workerBranch(ctx: RunContext, workerId: string, round: number): string {
  return `longrun/${ctx.runId}/${workerId}-r${round}`;
}

/** Check id of the failing item a merge conflict becomes in the next round's feedback. */
export const MERGE_CONFLICT_ITEM = "merge-conflict";

/** The failing items of the previous round that are routed to this worker, with their check output, and its merge conflict if it had one. */
function feedbackFor(contract: Contract, previous: RoundRecord, workerId: string): WorkerFeedbackItem[] {
  const conflicts: WorkerFeedbackItem[] = (previous.mergeConflicts ?? [])
    .filter((c) => c.workerId === workerId)
    .map((c) => ({
      checkId: MERGE_CONFLICT_ITEM,
      description: "Your accepted work could not be merged into the integration branch.",
      command: "",
      harness: "fail",
      evaluator: "missing",
      evidence: `Merging your commit ${c.workerCommit} conflicted with work merged before it.`,
      notesForWorker: `Conflicting paths: ${c.paths.join(", ")}. Your worktree now starts from the new integration head, which has the other workers' changes; redo your change on top of it.`,
      checkOutput: "",
    }));
  return [...conflicts, ...checkFeedback(contract, previous, workerId)];
}

function checkFeedback(contract: Contract, previous: RoundRecord, workerId: string): WorkerFeedbackItem[] {
  return previous.verdicts
    .filter((v) => v.final === "fail" && v.owners.includes(workerId))
    .map((v) => {
      const check = contract.checks.find((c) => c.id === v.checkId);
      const run = previous.checks.find((c) => c.checkId === v.checkId);
      return {
        checkId: v.checkId,
        description: check?.description ?? "",
        command: check?.run ?? "",
        harness: v.harness,
        evaluator: v.evaluator,
        evidence: v.evidence,
        notesForWorker: v.notesForWorker,
        checkOutput: run?.outputTail ?? "",
      };
    });
}

/**
 * After a session: makes sure the worktree is still on the worker's branch. If not, puts it back on
 * the branch at the session start and returns the problem. Workers are told never to touch git; this
 * catches the ones that do anyway, before anything is committed on the wrong branch.
 */
async function ensureOnBranch(ctx: RunContext, wt: WorktreeInfo, branch: string, sessionStart: string, step: string): Promise<string | null> {
  const where = { cwd: wt.path, gitDir: wt.gitDir };
  const ref = await git(["symbolic-ref", "--quiet", "HEAD"], where);
  if (ref.code !== 0 || ref.stdout.trim() !== `refs/heads/${branch}`) {
    await writeWorktree(ctx, wt, step, ["checkout", "--quiet", "--force", branch, "--"]);
    await resetWorktree(ctx, wt, sessionStart, step);
    return "the session left its branch; its work was discarded";
  }
  return null;
}

/**
 * The session's work: the worktree's tree (captured without filters), its changes from the session's start
 * read through the verified tree walk, the start tree's paths when something was added (for the
 * case-collision check), and paths git refused to store. An object that does not match its id is an
 * integrity failure.
 */
async function sessionChanges(
  ctx: RunContext,
  wt: WorktreeInfo,
  sessionStart: string,
  step: string,
): Promise<{ tree: string; changes: Awaited<ReturnType<typeof changedTreePaths>>; basePaths: string[] | undefined; refused: string[] }> {
  try {
    const startTree = await verifiedTree(ctx.repoDir, sessionStart);
    const { tree, refused } = await worktreeTree(wt.path, wt.gitDir, startTree);
    const changes = await changedTreePaths(ctx.repoDir, startTree, tree);
    const basePaths = changes.some((c) => c.status === "A") ? await treePaths(ctx.repoDir, startTree) : undefined;
    return { tree, changes, basePaths, refused };
  } catch (err) {
    if (err instanceof ObjectIntegrityError) throw new IntegrityError(step, [err.message]);
    throw err;
  }
}

async function runWorkerRound(
  ctx: RunContext,
  rr: RoundRecord,
  worker: Worker,
  round: number,
  from: string,
  carriedHandoff: Handoff | null,
  feedback: WorkerFeedbackItem[],
): Promise<{ acceptedCommit: string | null; lastHandoff: Handoff | null }> {
  const { contract, opts } = ctx;
  const branch = workerBranch(ctx, worker.id, round);
  const path = join(ctx.workDir, "worktrees", worker.id);
  // The worker's worktree from its previous round, if any, is replaced by one on this round's branch.
  await dropWorktree(ctx, path);
  const wt = await addWorktree(ctx, await createWorktree(ctx.repoDir, { path, branch, from }));
  // The harness's own idea of the branch tip; the ref is checked against it after every untrusted step.
  let tip = from;
  ctx.guard.expectBranch(branch, tip);

  const allowedCommands = commandsForWorker(contract, worker.id);
  const model = worker.model ?? contract.models.worker ?? opts.defaultModel;
  let handoff = carriedHandoff;
  let progressNotes: string | null = null;
  let violations: OwnershipViolation[] = [];
  let discardedReason: string | null = null;
  let accepted = false;

  for (let session = 1; session <= contract.budgets.max_sessions_per_worker; session++) {
    const sessionStart = tip;
    // One fence nonce per prompt, shared by the system prompt and the prompt it describes.
    const nonce = newFenceNonce();
    const req: AgentRequest = {
      role: "worker",
      agentName: `worker:${worker.id}`,
      sessionKey: `worker:${worker.id}:r${round}:s${session}`,
      cwd: wt.path,
      gitDir: wt.gitDir,
      systemPrompt: workerSystemPrompt({ worker, allowedCommands, nonce }),
      prompt: buildWorkerPrompt({
        contract,
        worker,
        round,
        session,
        allowedCommands,
        memoryContext: opts.memoryContext,
        previousHandoff: handoff,
        previousProgress: progressNotes,
        violations,
        discardedReason,
        feedback,
        nonce,
      }),
      model,
      maxTurns: contract.budgets.max_turns_per_session,
      tools: "edit",
      allowedCommands,
      timeoutMs: opts.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS,
    };
    // The worker may commit on its own branch during its session; everything else stays checked.
    ctx.guard.forgetBranch(branch);
    // Throws BudgetStopError before the session starts when a budget is spent.
    const { result, costUsd } = await runAgentSession(req, { ...ctx.hooks, backend: opts.backend, tracer: opts.tracer, parent: ctx.root, round });
    // Before any harness git command in the worktree: config, other branches and run files unchanged.
    await ctx.guard.verify(`session ${req.sessionKey}`);
    // An interrupted session's work is not accepted: the run stops here.
    throwIfInterrupted(ctx);

    const problems: string[] = [];
    if (!result.ok) problems.push(result.error ?? "the session failed");
    if (await restoreGitfile(wt)) problems.push("the session replaced the worktree's .git file; the harness ignored it and put it back");

    const taken = await takeHandoff(wt.path);
    const sessionHandoff = taken.handoff ?? synthesiseHandoff(result);
    await writeAtomic(join(ctx.runDir, "handoffs", `${worker.id}-r${round}-s${session}.json`), json(sessionHandoff));

    // Work discarded because the session left its branch.
    const discarded = await ensureOnBranch(ctx, wt, branch, sessionStart, `session ${req.sessionKey}, before putting its worktree back on its branch`);
    if (discarded) problems.push(discarded);

    // Only the worktree's content counts. Whatever commits the session made, with whatever parents, are
    // dropped: the harness makes its own commit of the verified tree on top of the session's start.
    // The capture runs no filter and the diff re-hashes every tree it reads; a tree that does not match its
    // id (a forged subtree that makes an unowned change look unchanged) stops the run.
    const { tree, changes, basePaths, refused } = await sessionChanges(ctx, wt, sessionStart, `session ${req.sessionKey}`);
    const sessionViolations = checkOwnership(worker, changes, { round, session }, basePaths);
    // Paths git will not store (".git" in any spelling) never reach the tree; the session is rejected for them.
    if (refused.length > 0) sessionViolations.push({ workerId: worker.id, round, session, paths: refused, reason: "reserved" });
    const rejected = sessionViolations.length > 0;
    const acceptedNow = !rejected && changes.length > 0;
    let head = sessionStart;
    if (acceptedNow) {
      head = await commitTree(ctx.repoDir, tree, [sessionStart], workerCommitMessage({ runId: ctx.runId, workerId: worker.id, round, session, contractSha256: ctx.contractSha256 }));
      accepted = true;
    }
    // reset --hard moves the branch (HEAD is on it, see ensureOnBranch) to the harness's commit, or back
    // to the start. Ignored files such as installed dependencies stay unless the work was rejected.
    const step = `session ${req.sessionKey}, before resetting its worktree`;
    await writeWorktree(ctx, wt, step, ["reset", "--hard", "--quiet", head]);
    if (rejected) await writeWorktree(ctx, wt, step, ["clean", "-ffdx", "--quiet"]);
    tip = head;
    ctx.guard.expectBranch(branch, tip);
    opts.onEvent?.({ ...sessionEvent(req.sessionKey, "worker", costUsd, result), accepted: acceptedNow });

    const record: WorkerSessionRecord = {
      workerId: worker.id,
      round,
      session,
      sessionKey: req.sessionKey,
      ok: result.ok,
      handoff: sessionHandoff,
      changedPaths: changes.map((c) => c.path),
      accepted: acceptedNow,
      commit: acceptedNow ? head : null,
      costUsd,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      durationMs: result.durationMs,
      ...(problems.length > 0 ? { error: problems.join("; ") } : {}),
    };
    rr.workers.push(record);
    rr.violations.push(...sessionViolations);

    const what = discarded
      ? "discarded"
      : rejected
        ? `rejected: ${sessionViolations.map((v) => `${v.reason} ${v.paths.join(", ")}`).join("; ")}`
        : acceptedNow
          ? `accepted ${changes.length} changed path(s) (${head.slice(0, 12)})`
          : "no changes";
    await ctx.progress(`round ${round}: ${req.sessionKey} ${what}; handoff ${sessionHandoff.status}${taken.handoff ? "" : " (synthesised)"}`);

    handoff = sessionHandoff;
    progressNotes = taken.progress;
    violations = sessionViolations;
    discardedReason = discarded;
    // Rejected or discarded work never counts as done: try again while sessions remain, whatever the handoff says.
    if (rejected || discarded) continue;
    if (sessionHandoff.status !== "partial") break;
  }
  return { acceptedCommit: accepted ? tip : null, lastHandoff: handoff };
}

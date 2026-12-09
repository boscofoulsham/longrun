// The build loop (DESIGN.md 3.8), the standalone re-evaluation behind `longrun evaluate`, and merge.
// Every run lives in <repo>/.longrun/runs/<runId>/; every worker works in its own worktree on its own
// branch; only commits that pass the ownership check are merged into the integration branch; and a
// round passes only when the harness's check runs and an independent evaluator both say pass.
import { randomBytes } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentBackend, AgentRequest, AgentResult, AgentRole, Usage } from "../backends/types.ts";
import { ContractError, loadContract, saveContract } from "../contract/schema.ts";
import type { Check, Contract, Worker } from "../contract/schema.ts";
import { estimateCostUsd } from "../trace/cost.ts";
import { NULL_TRACER } from "../trace/types.ts";
import type { SpanHandle, Tracer } from "../trace/types.ts";
import { BudgetTracker } from "./budget.ts";
import type { BudgetStop } from "./budget.ts";
import { runAgentSession } from "./session.ts";
import type { SessionHooks, SessionOutcome } from "./session.ts";
import { runCheck } from "./checks.ts";
import { evaluate } from "./evaluator.ts";
import { changedPaths, commitAll, git, gitOk, headCommit, resolveRef } from "./git.ts";
import { synthesiseHandoff, takeHandoff } from "./handoff.ts";
import { checkOwnership, validateOwnershipLayout } from "./ownership.ts";
import { buildWorkerPrompt, workerSystemPrompt } from "./prompts.ts";
import type { WorkerFeedbackItem } from "./prompts.ts";
import type { CheckRun, Handoff, OwnershipViolation, RoleCost, RoundRecord, RunSummary, StopReason, WorkerSessionRecord } from "./types.ts";
import { createBranch, createWorktree, ensureExcluded, mergeBranch, removeWorktree } from "./worktree.ts";

const DEFAULT_SESSION_TIMEOUT_MS = 30 * 60_000;
const SUMMARY_FORMAT = "longrun.summary/v1";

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
  planner?: { costUsd: number; inputTokens: number; outputTokens: number; durationMs: number; sessions: number };
  /** Structured progress, one event per finished session, for callers that show tokens and cost. `log` is unaffected. */
  onEvent?: (e: SessionEvent) => void;
  /** Cost estimate for backends that report no cost. Defaults to the price table in trace/cost.ts. */
  estimateCost?: (model: string, usage: Usage) => number | undefined;
}

export interface MergeOptions {
  repoDir: string;
  runId: string;
  into?: string;
  force?: boolean;
  tracer?: Tracer;
}

/** Thrown by the budget check before a session; caught by runBuild, which stops the run. */
export class BudgetStopError extends Error {
  readonly reason: BudgetStop;
  constructor(reason: BudgetStop) {
    super(`budget exhausted: ${reason}`);
    this.name = "BudgetStopError";
    this.reason = reason;
  }
}

/** "20261209-114500-a1b2" style: UTC date-time plus 4 hex. */
export function newRunId(now: number = Date.now()): string {
  const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}

/** <repoDir>/.longrun/runs/<runId> */
export function runDirFor(repoDir: string, runId: string): string {
  return join(repoDir, ".longrun", "runs", runId);
}

function assertRunId(runId: string): void {
  // The run id becomes a directory name and part of branch names.
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(runId)) {
    throw new Error(`invalid run id ${JSON.stringify(runId)}: use letters, digits, "-" and "_" only`);
  }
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

/** The commands of the checks covering a worker's deliverables, in contract order, without repeats. */
export function commandsForWorker(contract: Contract, workerId: string): string[] {
  const mine = new Set(contract.deliverables.filter((d) => d.owner === workerId).map((d) => d.id));
  return [...new Set(contract.checks.filter((c) => c.deliverables.some((d) => mine.has(d))).map((c) => c.run))];
}

const emptyCost = (): RoleCost => ({ costUsd: 0, inputTokens: 0, outputTokens: 0, sessions: 0, durationMs: 0 });

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** Writes via a temporary file and rename, so a reader never sees half a file. */
async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, path);
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** Runs each check in order and traces it as an execute_tool span named acceptance_check:<id>. */
async function runTracedChecks(checks: Check[], cwd: string, tracer: Tracer, parent: SpanHandle, now: () => number, round?: number): Promise<CheckRun[]> {
  const runs: CheckRun[] = [];
  for (const check of checks) {
    const startMs = now();
    const span = tracer.start(
      "execute_tool",
      {
        "gen_ai.tool.name": `acceptance_check:${check.id}`,
        "gen_ai.tool.call.arguments": check.run,
        ...(round !== undefined ? { "longrun.round": round } : {}),
      },
      parent,
      startMs,
    );
    const run = await runCheck(check, cwd);
    tracer.end(
      span,
      {
        "longrun.check_passed": run.passed,
        "longrun.exit_code": run.exitCode,
        ...(run.passed ? {} : { "error.type": run.timedOut ? "timeout" : "check_failed" }),
      },
      Math.max(now(), startMs + run.durationMs),
    );
    runs.push(run);
  }
  return runs;
}

/** Puts a worktree back to a commit: tracked files reset, untracked and ignored files removed. */
async function resetWorktree(cwd: string, commit: string): Promise<void> {
  await gitOk(["reset", "--hard", "--quiet", commit], { cwd });
  await gitOk(["clean", "-fdx", "--quiet"], { cwd });
}

async function addDetachedWorktree(repoDir: string, path: string, commit: string): Promise<void> {
  await removeWorktree(repoDir, path);
  await gitOk(["worktree", "add", "--quiet", "--detach", path, commit], { cwd: repoDir });
}

// ---------------------------------------------------------------------------------------------
// runBuild

interface RunContext {
  opts: BuildOptions;
  contract: Contract;
  repoDir: string;
  runId: string;
  runDir: string;
  worktreesDir: string;
  integrationBranch: string;
  integrationWt: string;
  baseCommit: string;
  now: () => number;
  root: SpanHandle;
  budget: BudgetTracker;
  hooks: SessionHooks;
  summary: RunSummary;
  /** The round in progress, recorded in the summary when it ends (or when the run stops part way). */
  current: RoundRecord | null;
  /** Worktree paths created by this run, removed when it ends. */
  worktrees: Set<string>;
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
  for (const dir of ["handoffs", "checks", "evaluator", "worktrees"]) await mkdir(join(runDir, dir), { recursive: true });
  await saveContract(join(runDir, "contract.yaml"), contract);

  const budget = new BudgetTracker(contract.budgets, now, startedAtMs);
  if (opts.planner) budget.addRole("planner", opts.planner);
  const evaluatorTexts = new Map<string, string>();
  const hooks: SessionHooks = {
    now,
    estimateCost: opts.estimateCost ?? estimateCostUsd,
    beforeSession: () => {
      const reason = budget.exceeded();
      if (reason) throw new BudgetStopError(reason);
    },
    afterSession: (o: SessionOutcome) => {
      budget.record(o.req.role, {
        costUsd: o.costUsd,
        inputTokens: o.result.usage.inputTokens,
        outputTokens: o.result.usage.outputTokens,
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

  const integrationBranch = `longrun/${runId}/integration`;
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
    repoDir,
    runId,
    runDir,
    worktreesDir: join(runDir, "worktrees"),
    integrationBranch,
    integrationWt: join(runDir, "worktrees", "_integration"),
    baseCommit,
    now,
    root,
    budget,
    hooks,
    current: null,
    worktrees: new Set(),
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
    },
  };

  let failure: unknown = null;
  try {
    await progress(`run ${runId} started from ${baseCommit.slice(0, 12)} with ${contract.workers.length} worker(s), backend ${opts.backend.name}`);
    await createWorktree(repoDir, { path: ctx.integrationWt, branch: integrationBranch, from: baseCommit });
    ctx.worktrees.add(ctx.integrationWt);
    await writeSummary(ctx);
    const end = await buildLoop(ctx);
    ctx.summary.status = end.status;
    ctx.summary.stopReason = end.stopReason;
  } catch (err) {
    if (err instanceof BudgetStopError) {
      ctx.summary.status = "budget_exhausted";
      ctx.summary.stopReason = err.reason;
    } else {
      failure = err;
      ctx.summary.status = "failed";
      ctx.summary.stopReason = "error";
    }
    // A round cut short still cost money and may hold accepted work: keep it if any session ran.
    if (ctx.current && ctx.current.workers.length > 0) {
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
    await writeSummary(ctx);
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
  await writeAtomic(join(ctx.runDir, "summary.json"), json(ctx.summary));
}

async function cleanupWorktrees(ctx: RunContext): Promise<void> {
  if (ctx.opts.keepWorktrees) return;
  for (const path of ctx.worktrees) {
    try {
      await removeWorktree(ctx.repoDir, path);
    } catch (err) {
      await ctx.progress(`could not remove worktree ${path}: ${(err as Error).message}`);
    }
  }
  ctx.worktrees.clear();
}

/** Parallel workers finish in any order; records are kept in contract order, then by session. */
function sortRound(contract: Contract, r: RoundRecord): RoundRecord {
  const order = new Map(contract.workers.map((w, i) => [w.id, i]));
  r.workers.sort((a, b) => (order.get(a.workerId) ?? 0) - (order.get(b.workerId) ?? 0) || a.session - b.session);
  r.violations.sort((a, b) => (order.get(a.workerId) ?? 0) - (order.get(b.workerId) ?? 0) || a.session - b.session);
  return r;
}

/** One evaluator session's text as it is, or each session's text under a header line. */
function formatEvaluatorTexts(sessions: [key: string, text: string][]): string {
  if (sessions.length === 1) return sessions[0]?.[1] ?? "";
  return sessions.map(([key, text]) => `----- ${key} -----\n${text}`).join("\n\n");
}

async function buildLoop(ctx: RunContext): Promise<{ status: RunSummary["status"]; stopReason: StopReason }> {
  const { contract } = ctx;
  const lastHandoffs = new Map<string, Handoff>();
  let previous: RoundRecord | null = null;

  for (let round = 1; round <= contract.budgets.max_rounds; round++) {
    const todo = new Set(
      previous === null ? contract.workers.map((w) => w.id) : previous.verdicts.filter((v) => v.final === "fail").flatMap((v) => v.owners),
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
    };
    ctx.current = rr;
    ctx.summary.status = "building";
    await ctx.progress(`round ${round}: workers ${[...todo].join(", ") || "(none)"}`);

    for (const level of dependencyLevels(contract.workers, todo)) {
      const from = await headCommit(ctx.integrationWt);
      const accepted = new Set<string>();
      await runPool(level, ctx.opts.parallel ?? contract.workers.length, async (worker) => {
        const feedback = previous ? feedbackFor(contract, previous, worker.id) : [];
        const out = await runWorkerRound(ctx, rr, worker, round, from, lastHandoffs.get(worker.id) ?? null, feedback);
        if (out.lastHandoff) lastHandoffs.set(worker.id, out.lastHandoff);
        if (out.accepted) accepted.add(worker.id);
      });
      // Merge in contract order within the level, so the result does not depend on which worker finished first.
      for (const worker of level) {
        if (!accepted.has(worker.id)) continue;
        const branch = workerBranch(ctx, worker.id, round);
        const merged = await mergeBranch(ctx.integrationWt, branch, `longrun: merge ${worker.id} (round ${round})`);
        if (merged.ok) {
          rr.mergeOrder.push(worker.id);
          await ctx.progress(`round ${round}: merged ${worker.id} into the integration branch (${merged.commit.slice(0, 12)})`);
        } else {
          await ctx.progress(`round ${round}: could not merge ${worker.id}, conflicts in ${merged.conflicts.join(", ")}; its work is not merged`);
        }
      }
    }
    sortRound(contract, rr);

    // Evaluate: the harness runs every check itself, then the evaluator judges a fresh checkout.
    ctx.summary.status = "evaluating";
    rr.checks = await runTracedChecks(contract.checks, ctx.integrationWt, ctx.opts.tracer, ctx.root, ctx.now, round);
    await writeAtomic(join(ctx.runDir, "checks", `r${round}.json`), json(rr.checks));
    await ctx.progress(`round ${round}: checks ${rr.checks.map((c) => `${c.checkId} ${c.passed ? "pass" : "fail"}`).join(", ")}`);
    // Checks may leave build output behind; clear it so the next round's merges start clean.
    const head = await headCommit(ctx.integrationWt);
    await gitOk(["reset", "--hard", "--quiet", head], { cwd: ctx.integrationWt });
    await gitOk(["clean", "-fd", "--quiet"], { cwd: ctx.integrationWt });

    const evalWt = join(ctx.worktreesDir, `_eval-r${round}`);
    await addDetachedWorktree(ctx.repoDir, evalWt, head);
    ctx.worktrees.add(evalWt);
    const ev = await evaluate({
      contract,
      cwd: evalWt,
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
      if (!ctx.opts.keepWorktrees) {
        await removeWorktree(ctx.repoDir, evalWt);
        ctx.worktrees.delete(evalWt);
      }
    });
    await writeEvaluatorText(ctx, round);

    rr.verdicts = ev.verdicts;
    rr.evaluatorOk = ev.ok;
    rr.evaluatorSummary = ev.summary;
    rr.passed = ev.ok && ev.verdicts.every((v) => v.final === "pass");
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

async function writeEvaluatorText(ctx: RunContext, round: number): Promise<void> {
  const prefix = `evaluator:r${round}:`;
  const sessions = [...ctx.evaluatorTexts].filter(([key]) => key.startsWith(prefix));
  await writeAtomic(join(ctx.runDir, "evaluator", `r${round}.txt`), formatEvaluatorTexts(sessions));
}

function workerBranch(ctx: RunContext, workerId: string, round: number): string {
  return `longrun/${ctx.runId}/${workerId}-r${round}`;
}

/** The failing items of the previous round that are routed to this worker, with their check output. */
function feedbackFor(contract: Contract, previous: RoundRecord, workerId: string): WorkerFeedbackItem[] {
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
async function ensureOnBranch(cwd: string, branch: string, sessionStart: string): Promise<string | null> {
  const ref = await git(["symbolic-ref", "--quiet", "HEAD"], { cwd });
  if (ref.code !== 0 || ref.stdout.trim() !== `refs/heads/${branch}`) {
    await gitOk(["checkout", "--quiet", "--force", branch, "--"], { cwd });
    await resetWorktree(cwd, sessionStart);
    return "the session left its branch; its work was discarded";
  }
  return null;
}

async function runWorkerRound(
  ctx: RunContext,
  rr: RoundRecord,
  worker: Worker,
  round: number,
  from: string,
  carriedHandoff: Handoff | null,
  feedback: WorkerFeedbackItem[],
): Promise<{ accepted: boolean; lastHandoff: Handoff | null }> {
  const { contract, opts } = ctx;
  const branch = workerBranch(ctx, worker.id, round);
  const wt = join(ctx.worktreesDir, worker.id);
  // The worker's worktree from its previous round, if any, is replaced by one on this round's branch.
  await removeWorktree(ctx.repoDir, wt);
  await createWorktree(ctx.repoDir, { path: wt, branch, from });
  ctx.worktrees.add(wt);

  const allowedCommands = commandsForWorker(contract, worker.id);
  const model = worker.model ?? contract.models.worker ?? opts.defaultModel;
  let handoff = carriedHandoff;
  let progressNotes: string | null = null;
  let violations: OwnershipViolation[] = [];
  let discardedReason: string | null = null;
  let accepted = false;

  for (let session = 1; session <= contract.budgets.max_sessions_per_worker; session++) {
    const sessionStart = await headCommit(wt);
    const req: AgentRequest = {
      role: "worker",
      agentName: `worker:${worker.id}`,
      sessionKey: `worker:${worker.id}:r${round}:s${session}`,
      cwd: wt,
      systemPrompt: workerSystemPrompt({ worker, allowedCommands }),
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
      }),
      model,
      maxTurns: contract.budgets.max_turns_per_session,
      tools: "edit",
      allowedCommands,
      timeoutMs: opts.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS,
    };
    // Throws BudgetStopError before the session starts when a budget is spent.
    const { result, costUsd } = await runAgentSession(req, { ...ctx.hooks, backend: opts.backend, tracer: opts.tracer, parent: ctx.root, round });

    const taken = await takeHandoff(wt);
    const sessionHandoff = taken.handoff ?? synthesiseHandoff(result);
    await writeAtomic(join(ctx.runDir, "handoffs", `${worker.id}-r${round}-s${session}.json`), json(sessionHandoff));

    const problems: string[] = [];
    if (!result.ok) problems.push(result.error ?? "the session failed");
    // Work discarded because the session broke the git rules (left its branch, rewrote history).
    let discarded = await ensureOnBranch(wt, branch, sessionStart);

    await commitAll(wt, `longrun: ${worker.id} round ${round} session ${session}`);
    let head = await headCommit(wt);
    if (head !== sessionStart && (await git(["merge-base", "--is-ancestor", sessionStart, head], { cwd: wt })).code !== 0) {
      await resetWorktree(wt, sessionStart);
      head = sessionStart;
      discarded = "the session rewrote history behind its starting commit; its work was discarded";
    }
    if (discarded) problems.push(discarded);
    const changes = head === sessionStart ? [] : await changedPaths(wt, sessionStart, head);
    const sessionViolations = checkOwnership(worker, changes, { round, session });
    const rejected = sessionViolations.length > 0;
    if (rejected) await resetWorktree(wt, sessionStart);
    const acceptedNow = !rejected && changes.length > 0;
    if (acceptedNow) accepted = true;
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
  return { accepted, lastHandoff: handoff };
}

// ---------------------------------------------------------------------------------------------
// Loading a run, evaluateRun and mergeRun

async function loadRun(repoDir: string, runId: string): Promise<{ summary: RunSummary; contract: Contract; runDir: string }> {
  assertRunId(runId);
  const runDir = runDirFor(resolve(repoDir), runId);
  let summary: RunSummary;
  try {
    summary = JSON.parse(await readFile(join(runDir, "summary.json"), "utf8")) as RunSummary;
  } catch (err) {
    throw new Error(`cannot read run ${runId}: ${(err as Error).message}`, { cause: err });
  }
  if (summary.format !== SUMMARY_FORMAT || summary.runId !== runId) throw new Error(`run ${runId} has an unrecognised summary.json`);
  const contract = await loadContract(join(runDir, "contract.yaml"));
  return { summary, contract, runDir };
}

function addCost(into: RoleCost, o: SessionOutcome): void {
  into.costUsd += o.costUsd;
  into.inputTokens += o.result.usage.inputTokens;
  into.outputTokens += o.result.usage.outputTokens;
  into.durationMs += o.result.durationMs;
  into.sessions += 1;
}

/** Runs the harness checks and the evaluator once against an existing run's integration branch, as round N+1 of that run, without any fix loop. Appends the round to summary.json and returns it. */
export async function evaluateRun(opts: { repoDir: string; runId: string; backend: AgentBackend; tracer: Tracer; defaultModel: string }): Promise<RoundRecord> {
  const repoDir = resolve(opts.repoDir);
  const { summary, contract, runDir } = await loadRun(repoDir, opts.runId);
  if (summary.status === "merged") throw new Error(`run ${opts.runId} is already merged into ${summary.merge?.into ?? "a branch"}; evaluate that branch's checks instead`);
  const round = (summary.rounds.at(-1)?.round ?? 0) + 1;
  const head = await resolveRef(repoDir, summary.integrationBranch);
  const now = Date.now;
  const root = opts.tracer.start(
    "invoke_agent",
    { "gen_ai.agent.name": "longrun", "longrun.role": "run", "gen_ai.provider.name": opts.backend.provider, "longrun.run_id": opts.runId, "longrun.phase": "evaluate", "longrun.round": round },
    undefined,
    now(),
  );
  const texts: [string, string][] = [];
  const hooks: SessionHooks = {
    afterSession: (o) => {
      addCost(summary.costByRole.evaluator, o);
      addCost(summary.totals, o);
      texts.push([o.req.sessionKey, o.result.finalText]);
    },
  };
  const checksWt = join(runDir, "worktrees", `_checks-r${round}`);
  const evalWt = join(runDir, "worktrees", `_eval-r${round}`);
  try {
    await mkdir(join(runDir, "checks"), { recursive: true });
    await mkdir(join(runDir, "evaluator"), { recursive: true });
    await addDetachedWorktree(repoDir, checksWt, head);
    const checks = await runTracedChecks(contract.checks, checksWt, opts.tracer, root, now, round);
    await writeAtomic(join(runDir, "checks", `r${round}.json`), json(checks));
    await addDetachedWorktree(repoDir, evalWt, head);
    const ev = await evaluate({
      contract,
      cwd: evalWt,
      baseCommit: summary.baseCommit,
      headCommit: head,
      checks,
      round,
      backend: opts.backend,
      tracer: opts.tracer,
      model: contract.models.evaluator ?? opts.defaultModel,
      parent: root,
      hooks,
    });
    await writeAtomic(join(runDir, "evaluator", `r${round}.txt`), formatEvaluatorTexts(texts));
    const record: RoundRecord = {
      round,
      workers: [],
      violations: [],
      mergeOrder: [],
      checks,
      verdicts: ev.verdicts,
      evaluatorOk: ev.ok,
      evaluatorSummary: ev.summary,
      passed: ev.ok && ev.verdicts.every((v) => v.final === "pass"),
    };
    summary.rounds.push(record);
    // The latest evaluation decides the status, so a run that now passes can be merged and one that
    // no longer passes cannot. A failed re-evaluation keeps the earlier stop reason when it still fits.
    if (record.passed) {
      summary.status = "passed";
      summary.stopReason = "all_checks_passed";
    } else {
      summary.status = "failed";
      summary.stopReason = !ev.ok ? "error" : summary.stopReason === "all_checks_passed" ? "max_rounds" : summary.stopReason;
    }
    await writeAtomic(join(runDir, "summary.json"), json(summary));
    await appendFile(
      join(runDir, "progress.md"),
      `- ${new Date(now()).toISOString().slice(11, 19)} evaluate: round ${round} ${record.passed ? "passed" : "failed"} (${ev.verdicts.map((v) => `${v.checkId} ${v.final}`).join(", ")})\n`,
      "utf8",
    );
    opts.tracer.end(root, { "longrun.status": summary.status, ...(record.passed ? {} : { "error.type": summary.stopReason }) }, now());
    return record;
  } catch (err) {
    opts.tracer.end(root, { "error.type": "error" }, now());
    throw err;
  } finally {
    await removeWorktree(repoDir, checksWt);
    await removeWorktree(repoDir, evalWt);
    await opts.tracer.flush();
  }
}

/** The path of the worktree that has `branch` checked out, or null. */
async function worktreeWithBranch(repoDir: string, branch: string): Promise<string | null> {
  const out = await gitOk(["worktree", "list", "--porcelain", "-z"], { cwd: repoDir });
  let path: string | null = null;
  for (const field of out.split("\0")) {
    if (field.startsWith("worktree ")) path = field.slice("worktree ".length);
    else if (field === `branch refs/heads/${branch}`) return path ?? repoDir;
  }
  return null;
}

/** Refuses unless the summary status is "passed" (or force). Creates `into` (default longrun/<runId>/result) from the base commit if it does not exist, merges the integration branch, reruns every check there, updates summary.json with `merge` and status "merged". Never pushes and never changes a branch that is checked out in any worktree. */
export async function mergeRun(opts: MergeOptions): Promise<RunSummary> {
  const repoDir = resolve(opts.repoDir);
  const { summary, contract, runDir } = await loadRun(repoDir, opts.runId);
  if (summary.status !== "passed" && !opts.force) {
    throw new Error(`run ${opts.runId} has status "${summary.status}" (${summary.stopReason}); only a passed run is merged. Pass --force to merge it anyway.`);
  }
  const into = opts.into ?? `longrun/${opts.runId}/result`;
  if (into.startsWith("-") || (await git(["check-ref-format", "--branch", into], { cwd: repoDir })).code !== 0) {
    throw new Error(`invalid branch name ${JSON.stringify(into)}`);
  }
  const checkedOutIn = await worktreeWithBranch(repoDir, into);
  if (checkedOutIn !== null) {
    throw new Error(
      `"${into}" is checked out in ${checkedOutIn}, and longrun never changes a checked-out branch. Merge the result yourself there: git merge ${summary.integrationBranch}`,
    );
  }
  const exists = (await git(["show-ref", "--verify", "--quiet", `refs/heads/${into}`], { cwd: repoDir })).code === 0;
  if (!exists) await createBranch(repoDir, into, summary.baseCommit);

  const tracer = opts.tracer ?? NULL_TRACER;
  const now = Date.now;
  const root = tracer.start("invoke_agent", { "gen_ai.agent.name": "longrun", "longrun.role": "run", "longrun.run_id": opts.runId, "longrun.phase": "merge" }, undefined, now());
  const wt = join(runDir, "worktrees", "_merge");
  await removeWorktree(repoDir, wt);
  try {
    await mkdir(join(runDir, "worktrees"), { recursive: true });
    await gitOk(["worktree", "add", "--quiet", wt, into], { cwd: repoDir });
    const merged = await mergeBranch(wt, summary.integrationBranch, `longrun: merge run ${opts.runId}`);
    if (!merged.ok) throw new Error(`merging ${summary.integrationBranch} into ${into} conflicts in: ${merged.conflicts.join(", ")}`);
    const checks = await runTracedChecks(contract.checks, wt, tracer, root, now);
    const passed = checks.every((c) => c.passed);
    summary.merge = { into, commit: merged.commit, checks, passed };
    summary.status = "merged";
    await writeAtomic(join(runDir, "summary.json"), json(summary));
    await appendFile(
      join(runDir, "progress.md"),
      `- ${new Date(now()).toISOString().slice(11, 19)} merged into ${into} at ${merged.commit.slice(0, 12)}; checks ${passed ? "pass" : "FAIL"} (${checks.map((c) => `${c.checkId} ${c.passed ? "pass" : "fail"}`).join(", ")})\n`,
      "utf8",
    );
    tracer.end(root, { "longrun.status": "merged", "longrun.checks_passed": passed, ...(passed ? {} : { "error.type": "check_failed" }) }, now());
    return summary;
  } catch (err) {
    tracer.end(root, { "error.type": "error" }, now());
    throw err;
  } finally {
    await removeWorktree(repoDir, wt);
    await tracer.flush();
  }
}

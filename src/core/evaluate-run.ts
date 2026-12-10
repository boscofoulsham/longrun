// `longrun evaluate`: runs the harness checks and the evaluator once more against an existing run's
// integration branch, as round N+1, without a fix loop. Trusts nothing the run left on disk: the
// contract must match its recorded hash and the branch's history is re-verified from git first.
import { appendFile, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentBackend } from "../backends/types.ts";
import type { Tracer } from "../trace/types.ts";
import { evaluate } from "./evaluator.ts";
import { json, writeAtomic } from "./fs.ts";
import { branchCommit, verifyObjectStore } from "./git.ts";
import { IntegrityError, RunGuard, verifyRunHistory } from "./integrity.ts";
import { assertRunEnded, formatEvaluatorTexts, loadRun, makeWorkDir, recordStop, runPinnedChecks } from "./run-dir.ts";
import type { SessionHooks, SessionOutcome } from "./session.ts";
import type { RoleCost, RoundRecord } from "./types.ts";
import { addDetachedWorktree, removeWorktree } from "./worktree.ts";
import type { WorktreeInfo } from "./worktree.ts";

function addCost(into: RoleCost, o: SessionOutcome): void {
  into.costUsd += o.costUsd;
  into.inputTokens += o.result.usage.inputTokens;
  into.outputTokens += o.result.usage.outputTokens;
  into.cacheTokens += o.result.usage.cacheReadTokens + o.result.usage.cacheWriteTokens;
  into.durationMs += o.result.durationMs;
  into.sessions += 1;
}

/** Runs the harness checks and the evaluator once against an existing run's integration branch, as round N+1 of that run, without any fix loop. Appends the round to summary.json and returns it. */
export async function evaluateRun(opts: { repoDir: string; runId: string; backend: AgentBackend; tracer: Tracer; defaultModel: string; signal?: AbortSignal; claudeDir?: string; homeDir?: string }): Promise<RoundRecord> {
  const repoDir = resolve(opts.repoDir);
  const { summary, contract, runDir, contractSha256 } = await loadRun(repoDir, opts.runId);
  if (summary.status === "merged" || summary.status === "merge_failed") {
    throw new Error(`run ${opts.runId} is already merged into ${summary.merge?.into ?? "a branch"}; evaluate that branch's checks instead`);
  }
  if (summary.stopReason === "integrity" || summary.integrity !== undefined) {
    // Never re-evaluated into a mergeable run: its checkouts would run whatever the repository's git
    // config now says, and the integrity record stays on the run for good.
    throw new Error(
      `run ${opts.runId} stopped on an integrity failure (${summary.integrity?.problems.join("; ") ?? "see progress.md"}); inspect the repository's git config, hooks, objects and branches, then build again. longrun will not evaluate it.`,
    );
  }
  await assertRunEnded(repoDir, opts.runId, summary, "evaluate");
  // What is left of the contract's budgets, counting everything the run has spent so far.
  const costLeft = contract.budgets.max_cost_usd - summary.totals.costUsd;
  if (!(costLeft > 0)) {
    throw new Error(`run ${opts.runId} has no cost budget left (budget_exhausted: spent ${summary.totals.costUsd.toFixed(4)} of max_cost_usd ${contract.budgets.max_cost_usd}); raise max_cost_usd in a new contract and build again`);
  }
  const startedMs = Date.now();
  const wallLeft = () => contract.budgets.max_wall_minutes * 60_000 - summary.durationMs - (Date.now() - startedMs);
  if (!(wallLeft() > 0)) {
    throw new Error(`run ${opts.runId} has no wall-clock budget left (budget_exhausted: it ran ${Math.round(summary.durationMs / 60_000)} of max_wall_minutes ${contract.budgets.max_wall_minutes})`);
  }
  const head = await branchCommit(repoDir, summary.integrationBranch);
  if (head === null) throw new Error(`run ${opts.runId} has no integration branch ${summary.integrationBranch}`);
  const historyProblems = await verifyRunHistory(repoDir, {
    runId: opts.runId,
    baseCommit: summary.baseCommit,
    head,
    contract,
    contractSha256,
    recordedMerges: summary.rounds.flatMap((r) => (r.merges ?? []).map((m) => m.commit)),
    recordedWorkerCommits: summary.rounds.flatMap((r) => (r.merges ?? []).map((m) => m.workerCommit)),
  });
  if (historyProblems.length > 0) {
    throw new Error(`refusing to evaluate run ${opts.runId}: its integration branch is not what the harness built:\n  - ${historyProblems.join("\n  - ")}`);
  }

  const round = (summary.rounds.at(-1)?.round ?? 0) + 1;
  const now = Date.now;
  const root = opts.tracer.start(
    "invoke_agent",
    { "gen_ai.agent.name": "longrun", "longrun.role": "run", "gen_ai.provider.name": opts.backend.provider, "longrun.run_id": opts.runId, "longrun.phase": "evaluate", "longrun.round": round },
    undefined,
    now(),
  );
  const texts: [string, string][] = [];
  const hooks: SessionHooks = {
    // The evaluator runs alone, so its cap is what is left of the contract's cost budget.
    sessionBudgetUsd: () => contract.budgets.max_cost_usd - summary.totals.costUsd,
    wallClockLeftMs: wallLeft,
    ...(opts.signal ? { signal: opts.signal } : {}),
    afterSession: (o) => {
      addCost(summary.costByRole.evaluator, o);
      addCost(summary.totals, o);
      texts.push([o.req.sessionKey, o.result.finalText]);
    },
  };
  const guard = await RunGuard.create(repoDir, summary.baseCommit, { runId: opts.runId, claudeDir: opts.claudeDir, homeDir: opts.homeDir });
  guard.expectBranch(summary.integrationBranch, head);
  const workDir = await makeWorkDir(opts.runId);
  let evalWt: WorktreeInfo | null = null;
  try {
    await mkdir(join(runDir, "checks"), { recursive: true });
    await mkdir(join(runDir, "evaluator"), { recursive: true });
    const checks = await runPinnedChecks({
      repoDir,
      commit: head,
      checks: contract.checks,
      env: contract.check_env,
      ...(opts.signal ? { signal: opts.signal } : {}),
      workDir,
      label: `r${round}`,
      guard,
      tracer: opts.tracer,
      parent: root,
      now,
      round,
      wallClockLeftMs: wallLeft,
    });
    if (opts.signal?.aborted) throw new Error("evaluation interrupted before its checks finished; nothing was recorded");
    await writeAtomic(join(runDir, "checks", `r${round}.json`), json(checks));
    evalWt = await addDetachedWorktree(repoDir, { path: join(workDir, `eval-r${round}`), commit: head });
    await guard.trackWorktree(evalWt.gitDir);
    const ev = await evaluate({
      contract,
      cwd: evalWt.path,
      gitDir: evalWt.gitDir,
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
    await guard.verify(`the evaluator (round ${round})`);
    if (opts.signal?.aborted) throw new Error("evaluation interrupted; nothing was recorded");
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
      integrationHead: head,
      merges: [],
    };
    if (record.passed) {
      // The backstop before a round is declared passed: every object in the store matches its id.
      const storeProblems = await verifyObjectStore(repoDir);
      if (storeProblems.length > 0) throw new IntegrityError(`the object store check before passing round ${round}`, storeProblems);
    }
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
    if (err instanceof IntegrityError) {
      opts.tracer.end(root, { "error.type": "integrity" }, now());
      throw await recordStop(repoDir, opts.runId, runDir, summary, guard, err);
    }
    opts.tracer.end(root, { "error.type": "error" }, now());
    throw err;
  } finally {
    if (evalWt) await removeWorktree(repoDir, evalWt.path, { gitDir: evalWt.gitDir });
    await rm(workDir, { recursive: true, force: true });
    await opts.tracer.flush();
  }
}

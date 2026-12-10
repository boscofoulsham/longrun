// `longrun merge`: merges a passed run's integration branch into a local result branch and reruns every
// check there. Trusts nothing the run left on disk: the contract must match its recorded hash, and the
// integration branch's history is re-verified from git (harness merges only, every change owned) before
// anything is merged. Never pushes and never changes a branch that is checked out in any worktree.
import { appendFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { NULL_TRACER } from "../trace/types.ts";
import type { Tracer } from "../trace/types.ts";
import { json, writeAtomic } from "./fs.ts";
import { branchCommit, changedTreePaths, git, gitOk, moveBranch, verifiedTree, verifyObjectStore } from "./git.ts";
import { IntegrityError, RunGuard, verifyRunHistory } from "./integrity.ts";
import { assertRunEnded, loadRun, makeWorkDir, recordStop, runPinnedChecks } from "./run-dir.ts";
import type { RunSummary } from "./types.ts";
import { mergeCommits } from "./worktree.ts";

export interface MergeOptions {
  repoDir: string;
  runId: string;
  into?: string;
  force?: boolean;
  /** Aborts the final checks (Ctrl-C); the merge then throws without recording a result. */
  signal?: AbortSignal;
  /** Receives the merge's invoke_agent span (longrun.role "run", longrun.phase "merge") and one execute_tool span per final check. */
  tracer?: Tracer;
  /** Where the run guard looks for the user's Claude Code files; defaults to userClaudeDir() (tests point it at a temp dir). */
  claudeDir?: string;
  /** The home directory `@~/` imports resolve from in the guard; defaults to os.homedir(). */
  homeDir?: string;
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

/**
 * Refuses unless the summary status is "passed" (or force), the run has no integrity record in its summary
 * or under the git common dir and a final status (both even with force), the contract matches its recorded hash and the integration branch's history verifies (force
 * skips only the status check); nothing is printed or merged before that. Then, under a run guard
 * created before the merge: merges the verified integration commit into `into` (default
 * longrun/<runId>/result; the run's base commit when it does not exist yet) without a worktree and with
 * the merge base pinned to the run's base, refuses a merge that changes paths the run did not, reruns
 * every check in a throwaway checkout of the merge commit, verifies the guard and then the whole object
 * store (git fsck), and only then creates or moves `into` with a compare-and-swap. Status becomes
 * "merged" when every check passes and "merge_failed" when one fails (the result branch is set either
 * way, for inspection). Never pushes and never changes a branch that is checked out in any worktree;
 * for one that is, it names the verified commit by its full sha.
 */
export async function mergeRun(opts: MergeOptions): Promise<RunSummary> {
  const repoDir = resolve(opts.repoDir);
  const { summary, contract, runDir, contractSha256 } = await loadRun(repoDir, opts.runId);
  if (summary.stopReason === "integrity" || summary.integrity !== undefined) {
    // Even with --force: the repository's git config or branches were tampered with during the run, and
    // the merge's own checkout would run whatever the config now says.
    throw new Error(
      `run ${opts.runId} stopped on an integrity failure (${summary.integrity?.problems.join("; ") ?? "see progress.md"}); inspect the repository's git config, hooks and branches, then build again. longrun will not merge it, even with --force.`,
    );
  }
  await assertRunEnded(repoDir, opts.runId, summary, "merge");
  if (summary.status !== "passed" && !opts.force) {
    throw new Error(`run ${opts.runId} has status "${summary.status}" (${summary.stopReason}); only a passed run is merged. Pass --force to merge it anyway.`);
  }
  const into = opts.into ?? `longrun/${opts.runId}/result`;
  if (into.startsWith("-") || (await git(["check-ref-format", "--branch", into], { cwd: repoDir })).code !== 0) {
    throw new Error(`invalid branch name ${JSON.stringify(into)}`);
  }
  // The integration branch as git has it now, verified from git alone before anything is merged or
  // any advice is printed.
  const head = await branchCommit(repoDir, summary.integrationBranch);
  if (head === null) throw new Error(`run ${opts.runId} has no integration branch ${summary.integrationBranch}`);
  const merges = summary.rounds.flatMap((r) => r.merges ?? []);
  const problems = await verifyRunHistory(repoDir, {
    runId: opts.runId,
    baseCommit: summary.baseCommit,
    head,
    contract,
    contractSha256,
    recordedMerges: merges.map((m) => m.commit),
    recordedWorkerCommits: merges.map((m) => m.workerCommit),
  });
  if (problems.length > 0) {
    throw new Error(`refusing to merge run ${opts.runId}: its integration branch is not what the harness built:\n  - ${problems.join("\n  - ")}`);
  }

  const checkedOutIn = await worktreeWithBranch(repoDir, into);
  if (checkedOutIn !== null) {
    // A full sha, never a branch name: a tag or other ref named like the branch would win over it.
    const intoTip = await branchCommit(repoDir, into);
    const ff = intoTip !== null && (await git(["merge-base", "--is-ancestor", intoTip, head], { cwd: repoDir })).code === 0;
    throw new Error(
      `"${into}" is checked out in ${checkedOutIn}, and longrun never changes a checked-out branch. The integration commit ${head} passed history verification; merge it yourself there: git merge ${ff ? "--ff-only " : ""}${head}`,
    );
  }

  // From here on the merge and the final checks are guarded: refs, config and the branches it sets.
  const guard = await RunGuard.create(repoDir, summary.baseCommit, { runId: opts.runId, claudeDir: opts.claudeDir, homeDir: opts.homeDir });
  guard.expectBranch(summary.integrationBranch, head);
  const tracer = opts.tracer ?? NULL_TRACER;
  const now = Date.now;
  const root = tracer.start("invoke_agent", { "gen_ai.agent.name": "longrun", "longrun.role": "run", "longrun.run_id": opts.runId, "longrun.phase": "merge" }, undefined, now());
  const workDir = await makeWorkDir(opts.runId);
  try {
    // `into` is neither created nor moved until the final checks have run and the object store has been
    // verified: nothing a check does can leave a result branch behind for a later push.
    const intoTip = await branchCommit(repoDir, into);
    const intoExisted = intoTip !== null;
    const intoBefore = intoTip ?? summary.baseCommit;
    if (intoExisted) guard.expectBranch(into, intoBefore);
    else guard.expectNoBranch(into);
    // The merge base is pinned to the run's base, so nothing in the history of `into` or of the run can
    // turn the target branch's own changes into changes to undo.
    const merged = await mergeCommits(
      repoDir,
      intoBefore,
      head,
      `longrun: merge run ${opts.runId}\n\nLongrun-Run: ${opts.runId}\nLongrun-Contract-Sha256: ${contractSha256}\n`,
      summary.baseCommit,
    );
    if (!merged.ok) throw new Error(`merging ${summary.integrationBranch} into ${into} conflicts in: ${merged.conflicts.join(", ")}`);
    const outside = await changesOutsideRun(repoDir, { base: summary.baseCommit, head, intoBefore, merged: merged.commit });
    if (outside.length > 0) {
      throw new Error(`refusing to merge run ${opts.runId} into ${into}: the merge would change paths the run did not: ${outside.join(", ")}`);
    }
    await guard.verify("the merge");

    const checks = await runPinnedChecks({
      repoDir,
      commit: merged.commit,
      checks: contract.checks,
      env: contract.check_env,
      workDir,
      label: "merge",
      guard,
      tracer,
      parent: root,
      now,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    await guard.verify("the final checks");
    if (opts.signal?.aborted) {
      throw new Error(`merge interrupted: its final checks did not all run, so ${into} was not ${intoExisted ? "moved" : "created"}`);
    }
    // Immediately before `into` moves, with no process the harness started still in its process groups: every
    // object in the store must still match its id, or the branch would point at content its ids do not name.
    const storeProblems = await verifyObjectStore(repoDir);
    if (storeProblems.length > 0) throw new IntegrityError("the object store check before moving the result branch", storeProblems);
    await moveBranch(repoDir, into, merged.commit, intoExisted ? intoBefore : null);
    guard.expectBranch(into, merged.commit);
    const passed = checks.every((c) => c.passed);
    summary.merge = { into, commit: merged.commit, checks, passed };
    summary.status = passed ? "merged" : "merge_failed";
    await writeAtomic(join(runDir, "summary.json"), json(summary));
    await appendFile(
      join(runDir, "progress.md"),
      `- ${new Date(now()).toISOString().slice(11, 19)} merged into ${into} at ${merged.commit.slice(0, 12)}; checks ${passed ? "pass" : "FAIL"} (${checks.map((c) => `${c.checkId} ${c.passed ? "pass" : "fail"}`).join(", ")})${passed ? "" : `; ${into} is left in place for inspection`}\n`,
      "utf8",
    );
    tracer.end(root, { "longrun.status": summary.status, "longrun.checks_passed": passed, ...(passed ? {} : { "error.type": "check_failed" }) }, now());
    return summary;
  } catch (err) {
    if (err instanceof IntegrityError) {
      tracer.end(root, { "error.type": "integrity" }, now());
      throw await recordStop(repoDir, opts.runId, runDir, summary, guard, err, "merge: ");
    }
    tracer.end(root, { "error.type": "error" }, now());
    throw err;
  } finally {
    await rm(workDir, { recursive: true, force: true });
    await tracer.flush();
  }
}

/**
 * Paths the final merge changes on `into` that the run itself did not change: diff(intoBefore, merged)
 * must lie inside diff(base, head), tree to tree. Empty when the merge only brings in the run's work.
 */
async function changesOutsideRun(repoDir: string, m: { base: string; head: string; intoBefore: string; merged: string }): Promise<string[]> {
  const [base, head, before, merged] = await Promise.all([m.base, m.head, m.intoBefore, m.merged].map((c) => verifiedTree(repoDir, c)));
  const run = new Set((await changedTreePaths(repoDir, base as string, head as string)).map((c) => c.path));
  return (await changedTreePaths(repoDir, before as string, merged as string)).map((c) => c.path).filter((p) => !run.has(p));
}

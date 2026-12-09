// `longrun merge`: merges a passed run's integration branch into a local result branch and reruns every
// check there. Trusts nothing the run left on disk: the contract must match its recorded hash, and the
// integration branch's history is re-verified from git (harness merges only, every change owned) before
// anything is merged. Never pushes and never changes a branch that is checked out in any worktree.
import { appendFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { NULL_TRACER } from "../trace/types.ts";
import type { Tracer } from "../trace/types.ts";
import { json, writeAtomic } from "./fs.ts";
import { branchCommit, git, gitOk, moveBranch } from "./git.ts";
import { IntegrityError, RunGuard, verifyRunHistory } from "./integrity.ts";
import { loadRun, makeWorkDir, runPinnedChecks } from "./run-dir.ts";
import type { RunSummary } from "./types.ts";
import { createBranch, mergeCommits } from "./worktree.ts";

export interface MergeOptions {
  repoDir: string;
  runId: string;
  into?: string;
  force?: boolean;
  /** Receives the merge's invoke_agent span (longrun.role "run", longrun.phase "merge") and one execute_tool span per final check. */
  tracer?: Tracer;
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
 * Refuses unless the summary status is "passed" (or force), the contract matches its recorded hash and
 * the integration branch's history verifies (force skips only the status check). Creates `into`
 * (default longrun/<runId>/result) from the base commit if it does not exist, merges the verified
 * integration commit into it without a worktree, moves `into` with a compare-and-swap, then reruns every
 * check in a throwaway checkout of the merge commit. Status becomes "merged" when every check passes and
 * "merge_failed" when one fails (the result branch stays, for inspection). Never pushes and never
 * changes a branch that is checked out in any worktree.
 */
export async function mergeRun(opts: MergeOptions): Promise<RunSummary> {
  const repoDir = resolve(opts.repoDir);
  const { summary, contract, runDir, contractSha256 } = await loadRun(repoDir, opts.runId);
  if (summary.stopReason === "integrity") {
    // Even with --force: the repository's git config or branches were tampered with during the run, and
    // the merge's own checkout would run whatever the config now says.
    throw new Error(
      `run ${opts.runId} stopped on an integrity failure (${summary.integrity?.problems.join("; ") ?? "see progress.md"}); inspect the repository's git config, hooks and branches, then build again. longrun will not merge it, even with --force.`,
    );
  }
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

  // The integration branch as git has it now, verified from git alone before anything is merged.
  const head = await branchCommit(repoDir, summary.integrationBranch);
  if (head === null) throw new Error(`run ${opts.runId} has no integration branch ${summary.integrationBranch}`);
  const problems = await verifyRunHistory(repoDir, {
    runId: opts.runId,
    baseCommit: summary.baseCommit,
    head,
    contract,
    contractSha256,
    recordedMerges: summary.rounds.flatMap((r) => (r.merges ?? []).map((m) => m.commit)),
  });
  if (problems.length > 0) {
    throw new Error(`refusing to merge run ${opts.runId}: its integration branch is not what the harness built:\n  - ${problems.join("\n  - ")}`);
  }

  if ((await branchCommit(repoDir, into)) === null) await createBranch(repoDir, into, summary.baseCommit);
  const intoBefore = await branchCommit(repoDir, into);
  if (intoBefore === null) throw new Error(`could not create ${into}`);
  const merged = await mergeCommits(repoDir, intoBefore, head, `longrun: merge run ${opts.runId}\n\nLongrun-Run: ${opts.runId}\nLongrun-Contract-Sha256: ${contractSha256}\n`);
  if (!merged.ok) throw new Error(`merging ${summary.integrationBranch} into ${into} conflicts in: ${merged.conflicts.join(", ")}`);
  await moveBranch(repoDir, into, merged.commit, intoBefore);

  const tracer = opts.tracer ?? NULL_TRACER;
  const now = Date.now;
  const root = tracer.start("invoke_agent", { "gen_ai.agent.name": "longrun", "longrun.role": "run", "longrun.run_id": opts.runId, "longrun.phase": "merge" }, undefined, now());
  // The final checks run the merged code: guard the branches and config while they do.
  const guard = await RunGuard.create(repoDir, summary.baseCommit);
  guard.expectBranch(summary.integrationBranch, head);
  guard.expectBranch(into, merged.commit);
  const workDir = await makeWorkDir(opts.runId);
  try {
    const checks = await runPinnedChecks({ repoDir, commit: merged.commit, checks: contract.checks, workDir, label: "merge", guard, tracer, parent: root, now });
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
      const restored = await guard.restoreBranches();
      summary.status = "failed";
      summary.stopReason = "integrity";
      summary.integrity = { step: `merge: ${err.step}`, problems: err.problems, restored };
      await writeAtomic(join(runDir, "summary.json"), json(summary));
    }
    tracer.end(root, { "error.type": err instanceof IntegrityError ? "integrity" : "error" }, now());
    throw err;
  } finally {
    await rm(workDir, { recursive: true, force: true });
    await tracer.flush();
  }
}

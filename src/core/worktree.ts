// Worktrees and branches for a run. Worker branches are created from the integration head, worked
// on in their own worktree, then merged back with --no-ff so every accepted session stays visible.
import { lstat, mkdir, readFile, appendFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { GitError, IDENTITY_CONFIG, assertNotOption, git, gitOk, headCommit, resolveRef } from "./git.ts";

const EXCLUDE_LINE = ".longrun/";

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** Adds ".longrun/" to <git common dir>/info/exclude once, so run files never show up as changes. */
export async function ensureExcluded(repoDir: string): Promise<void> {
  const common = await gitOk(["rev-parse", "--git-common-dir"], { cwd: repoDir });
  const infoDir = join(isAbsolute(common) ? common : resolve(repoDir, common), "info");
  const file = join(infoDir, "exclude");
  await mkdir(infoDir, { recursive: true });
  let current = "";
  try {
    current = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (current.split(/\r?\n/).some((line) => line.trim() === EXCLUDE_LINE)) return;
  const sep = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  await appendFile(file, `${sep}${EXCLUDE_LINE}\n`, "utf8");
}

async function assertValidBranchName(repoDir: string, branch: string): Promise<void> {
  assertNotOption("branch name", branch);
  const r = await git(["check-ref-format", "--branch", branch], { cwd: repoDir });
  if (r.code !== 0) throw new GitError(["check-ref-format", "--branch", branch], r.code, r.stderr, `invalid branch name ${JSON.stringify(branch)}`);
}

async function branchExists(repoDir: string, branch: string): Promise<boolean> {
  const r = await git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repoDir });
  return r.code === 0;
}

/** git worktree add -b <branch> <path> <from>. Fails if the branch exists. */
export async function createWorktree(repoDir: string, opts: { path: string; branch: string; from: string }): Promise<void> {
  await assertValidBranchName(repoDir, opts.branch);
  // An absolute path can never be mistaken for an option.
  const path = resolve(repoDir, opts.path);
  if (await exists(path)) throw new Error(`cannot create worktree: path already exists: ${path}`);
  if (await branchExists(repoDir, opts.branch)) throw new Error(`cannot create worktree: branch already exists: ${opts.branch}`);
  const commit = await resolveRef(repoDir, opts.from);
  await gitOk(["worktree", "add", "--quiet", "-b", opts.branch, path, commit], { cwd: repoDir });
}

/** git worktree remove --force <path>, then prune. Never throws if it is already gone. */
export async function removeWorktree(repoDir: string, path: string): Promise<void> {
  const abs = resolve(repoDir, path);
  // Forcing twice also removes a worktree that something locked.
  const removed = await git(["worktree", "remove", "--force", "--force", abs], { cwd: repoDir });
  await git(["worktree", "prune"], { cwd: repoDir });
  if (removed.code !== 0 && (await exists(abs))) {
    throw new GitError(["worktree", "remove", "--force", abs], removed.code, removed.stderr);
  }
}

/** Creates branch at commit (git branch), failing if it exists. */
export async function createBranch(repoDir: string, branch: string, at: string): Promise<void> {
  await assertValidBranchName(repoDir, branch);
  if (await branchExists(repoDir, branch)) throw new Error(`cannot create branch: it already exists: ${branch}`);
  const commit = await resolveRef(repoDir, at);
  await gitOk(["branch", "--no-track", branch, commit], { cwd: repoDir });
}

/** In `cwd` (a worktree with `into` checked out), merges `branch` with --no-ff. On conflict aborts the merge and returns the conflicting paths. */
export async function mergeBranch(
  cwd: string,
  branch: string,
  message: string,
): Promise<{ ok: true; commit: string } | { ok: false; conflicts: string[] }> {
  assertNotOption("branch", branch);
  // rerere off: a recorded resolution must never quietly settle a conflict between workers.
  const args = [...IDENTITY_CONFIG, "-c", "rerere.enabled=false", "merge", "--no-ff", "--no-edit", "--no-verify", "-m", message, "--end-of-options", branch];
  const r = await git(args, { cwd });
  if (r.code === 0) return { ok: true, commit: await headCommit(cwd) };

  const unmerged = await git(["diff", "--name-only", "--diff-filter=U", "-z"], { cwd });
  const conflicts = [...new Set(unmerged.stdout.split("\0").filter((p) => p.length > 0))];
  const inMerge = await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd });
  if (inMerge.code === 0) await gitOk(["merge", "--abort"], { cwd });
  if (conflicts.length === 0) {
    // Not a content conflict (dirty tree, unknown branch, unrelated histories): a real error.
    throw new GitError(["merge", branch], r.code, `${r.stdout}\n${r.stderr}`);
  }
  return { ok: false, conflicts };
}

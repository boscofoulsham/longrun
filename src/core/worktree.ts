// Worktrees and branches for a run. Worker branches are created from the integration head, worked
// on in their own worktree, then merged back with --no-ff so every accepted session stays visible.
import { lstat, mkdir, readFile, appendFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { GitError, IDENTITY_CONFIG, assertNotOption, git, gitOk, headCommit, resolveRef } from "./git.ts";

// Run files and traces live inside the target repo but must never show up as changes or be recorded.
const EXCLUDE_LINES = [".longrun/", ".traces/"];

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** Adds ".longrun/" and ".traces/" to <git common dir>/info/exclude once, so run files and traces never show up as changes. */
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
  const present = new Set(current.split(/\r?\n/).map((line) => line.trim()));
  const missing = EXCLUDE_LINES.filter((line) => !present.has(line));
  if (missing.length === 0) return;
  const sep = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  await appendFile(file, `${sep}${missing.join("\n")}\n`, "utf8");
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

// git does not support two `worktree add`/`remove`/`prune` calls at once in one repository: each reads
// every entry under .git/worktrees, so it can read another call's half-written entry and fail. Parallel
// workers would hit this, so every worktree change is queued per repository (keyed by its resolved path).
const queues = new Map<string, Promise<unknown>>();

async function serialised<T>(repoDir: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(repoDir);
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, settled);
  try {
    return await next;
  } finally {
    if (queues.get(key) === settled) queues.delete(key);
  }
}

/** git worktree add -b <branch> <path> <from>. Fails if the branch exists. */
export function createWorktree(repoDir: string, opts: { path: string; branch: string; from: string }): Promise<void> {
  return serialised(repoDir, () => createWorktreeNow(repoDir, opts));
}

async function createWorktreeNow(repoDir: string, opts: { path: string; branch: string; from: string }): Promise<void> {
  await assertValidBranchName(repoDir, opts.branch);
  // An absolute path can never be mistaken for an option.
  const path = resolve(repoDir, opts.path);
  if (await exists(path)) throw new Error(`cannot create worktree: path already exists: ${path}`);
  if (await branchExists(repoDir, opts.branch)) throw new Error(`cannot create worktree: branch already exists: ${opts.branch}`);
  const commit = await resolveRef(repoDir, opts.from);
  await gitOk(["worktree", "add", "--quiet", "-b", opts.branch, path, commit], { cwd: repoDir });
}

/** git worktree remove --force <path>, then prune. Never throws if it is already gone. */
export function removeWorktree(repoDir: string, path: string): Promise<void> {
  return serialised(repoDir, () => removeWorktreeNow(repoDir, path));
}

async function removeWorktreeNow(repoDir: string, path: string): Promise<void> {
  const abs = resolve(repoDir, path);
  // Forcing twice also removes a worktree that something locked.
  const removed = await git(["worktree", "remove", "--force", "--force", abs], { cwd: repoDir });
  await git(["worktree", "prune"], { cwd: repoDir });
  if (removed.code !== 0 && (await exists(abs))) {
    throw new GitError(["worktree", "remove", "--force", abs], removed.code, removed.stderr);
  }
}

/** Creates branch at commit (git branch), failing if it exists. */
export function createBranch(repoDir: string, branch: string, at: string): Promise<void> {
  return serialised(repoDir, () => createBranchNow(repoDir, branch, at));
}

async function createBranchNow(repoDir: string, branch: string, at: string): Promise<void> {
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

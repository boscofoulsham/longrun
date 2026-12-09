// Worktrees and branches for a run. Worker branches are created from the integration head and worked
// on in their own worktree. Accepted worker commits are merged without any worktree (mergeCommits), so
// nothing a worker or a check left on disk can take part in a merge.
import { appendFile, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { exists } from "./fs.ts";
import { GitError, assertNotOption, assertSha, commitTree, git, gitOk, gitOkNoFilters, resolveRef } from "./git.ts";

// Run files and traces live inside the target repo but must never show up as changes or be recorded.
const EXCLUDE_LINES = [".longrun/", ".traces/"];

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

/** A worktree the harness created: its path and the admin dir git keeps for it under <common>/worktrees/. */
export interface WorktreeInfo {
  path: string;
  gitDir: string;
}

/** git worktree add -b <branch> <path> <from>. Fails if the branch exists. Returns the worktree's admin dir. */
export function createWorktree(repoDir: string, opts: { path: string; branch: string; from: string }): Promise<WorktreeInfo> {
  return serialised(repoDir, () => createWorktreeNow(repoDir, opts));
}

async function createWorktreeNow(repoDir: string, opts: { path: string; branch: string; from: string }): Promise<WorktreeInfo> {
  await assertValidBranchName(repoDir, opts.branch);
  // An absolute path can never be mistaken for an option.
  const path = resolve(repoDir, opts.path);
  if (await exists(path)) throw new Error(`cannot create worktree: path already exists: ${path}`);
  if (await branchExists(repoDir, opts.branch)) throw new Error(`cannot create worktree: branch already exists: ${opts.branch}`);
  const commit = await resolveRef(repoDir, opts.from);
  // worktree add checks files out: every configured filter is switched off for it.
  await gitOkNoFilters(["worktree", "add", "--quiet", "-b", opts.branch, path, commit], { cwd: repoDir });
  return { path, gitDir: await adminDirOf(repoDir, path) };
}

/** git worktree add --detach <path> <commit>: a checkout of one commit on no branch, so nothing run in it can move a branch by committing. */
export function addDetachedWorktree(repoDir: string, opts: { path: string; commit: string }): Promise<WorktreeInfo> {
  return serialised(repoDir, async () => {
    assertSha(opts.commit);
    const path = resolve(repoDir, opts.path);
    if (await exists(path)) throw new Error(`cannot create worktree: path already exists: ${path}`);
    await gitOkNoFilters(["worktree", "add", "--quiet", "--detach", path, opts.commit], { cwd: repoDir });
    return { path, gitDir: await adminDirOf(repoDir, path) };
  });
}

/**
 * The admin dir of a worktree git has just created, read once from its fresh `.git` file and checked
 * to be <common>/worktrees/<name> pointing back at the worktree. From then on the harness passes it
 * explicitly (--git-dir) and never reads the `.git` file again.
 */
async function adminDirOf(repoDir: string, path: string): Promise<string> {
  const common = await gitOk(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: repoDir });
  const admin = await gitOk(["rev-parse", "--absolute-git-dir"], { cwd: path });
  const back = (await readFile(join(admin, "gitdir"), "utf8")).trim();
  if (!isInside(join(common, "worktrees"), admin) || (await real(back)) !== (await real(join(path, ".git")))) {
    throw new Error(`worktree ${path} has an unexpected admin dir ${admin}`);
  }
  return admin;
}

/** The path with symlinks resolved (macOS tmp dirs live behind /var -> /private/var), or as given if it does not exist. */
async function real(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Puts the worktree's `.git` file back to `gitdir: <admin dir>` if something replaced it (with another
 * file, a directory or a symlink). Returns true when it had to. The harness's own git ignores that
 * file anyway; this keeps the agents' git and `git worktree` working on the real repository.
 */
export async function restoreGitfile(wt: WorktreeInfo): Promise<boolean> {
  const file = join(wt.path, ".git");
  const want = `gitdir: ${wt.gitDir}\n`;
  try {
    const st = await lstat(file);
    if (st.isFile() && (await readFile(file, "utf8")) === want) return false;
  } catch {
    // Missing: written below.
  }
  await rm(file, { recursive: true, force: true });
  await writeFile(file, want, "utf8");
  return true;
}

/**
 * Removes a linked worktree: deletes its directory and its admin dir, then prunes. Reads nothing
 * inside the worktree, so a replaced `.git` file, a lock or local changes cannot stop it, and no filter
 * runs. Never throws if it is already gone. Refuses the main worktree and paths that are not worktrees.
 */
export function removeWorktree(repoDir: string, path: string, opts: { gitDir?: string } = {}): Promise<void> {
  return serialised(repoDir, () => removeWorktreeNow(repoDir, path, opts.gitDir));
}

async function removeWorktreeNow(repoDir: string, path: string, knownAdmin: string | undefined): Promise<void> {
  const abs = resolve(repoDir, path);
  const absReal = await real(abs);
  const common = await gitOk(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: repoDir });
  const listing = await gitOk(["worktree", "list", "--porcelain", "-z"], { cwd: repoDir });
  const paths = listing
    .split("\0")
    .filter((f) => f.startsWith("worktree "))
    .map((f) => resolve(f.slice("worktree ".length)));
  if (paths[0] === abs || paths[0] === absReal) throw new GitError(["worktree", "remove", abs], null, "", `refusing to remove the main worktree ${abs}`);
  const admin = knownAdmin ?? (await findAdminDir(common, [join(abs, ".git"), join(absReal, ".git")]));
  if (admin !== null && !isInside(join(common, "worktrees"), admin)) {
    throw new GitError(["worktree", "remove", abs], null, "", `refusing to remove ${admin}: not a worktree admin dir of this repository`);
  }
  if ((await exists(abs)) && admin === null && !paths.includes(abs) && !paths.includes(absReal)) {
    throw new GitError(["worktree", "remove", abs], null, "", `${abs} is not a worktree of this repository`);
  }
  await rm(abs, { recursive: true, force: true });
  if (admin !== null) await rm(admin, { recursive: true, force: true });
  await git(["worktree", "prune"], { cwd: repoDir });
}

/** The admin dir whose gitdir file names one of `gitfiles`, or null. */
async function findAdminDir(common: string, gitfiles: string[]): Promise<string | null> {
  const dir = join(common, "worktrees");
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    try {
      if (gitfiles.includes(resolve((await readFile(join(dir, name, "gitdir"), "utf8")).trim()))) return join(dir, name);
    } catch {
      // Not an admin dir, or half removed.
    }
  }
  return null;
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

/**
 * Merges commit `theirs` into commit `ours` without a worktree or index: git merge-tree --write-tree
 * with the merge base pinned to `mergeBase` computes the merged tree, then commit-tree makes a merge
 * commit (always two parents, never a fast-forward) as longrun. The base is pinned so that the history
 * of `theirs` cannot choose it: a commit with an extra parent would otherwise move the base and turn the
 * other side's work into changes to undo. Directory rename detection is off, so a merge never moves a
 * file that `theirs` did not touch. Moves no ref: the caller moves its branch with a compare-and-swap.
 * On a conflict returns the conflicting paths and creates nothing.
 */
export async function mergeCommits(
  repoDir: string,
  ours: string,
  theirs: string,
  message: string,
  mergeBase: string,
): Promise<{ ok: true; commit: string; tree: string } | { ok: false; conflicts: string[] }> {
  assertSha(ours);
  assertSha(theirs);
  assertSha(mergeBase);
  const tree = await mergeTree(repoDir, ours, theirs, mergeBase);
  if (!tree.ok) return tree;
  const commit = await commitTree(repoDir, tree.tree, [ours, theirs], message);
  return { ok: true, commit, tree: tree.tree };
}

/** The tree `git merge-tree --write-tree --merge-base=<mergeBase>` makes of two commits, or the conflicting paths. */
export async function mergeTree(repoDir: string, ours: string, theirs: string, mergeBase: string): Promise<{ ok: true; tree: string } | { ok: false; conflicts: string[] }> {
  assertSha(ours);
  assertSha(theirs);
  assertSha(mergeBase);
  // rerere off: a recorded resolution must never quietly settle a conflict between workers.
  const r = await git(
    ["-c", "rerere.enabled=false", "-c", "merge.directoryRenames=false", "merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", `--merge-base=${mergeBase}`, ours, theirs],
    { cwd: repoDir },
  );
  const fields = r.stdout.split("\0");
  const tree = fields[0] ?? "";
  const treeOk = /^[0-9a-f]{40,64}$/.test(tree);
  const conflicts = [...new Set(fields.slice(1).filter((p) => p.length > 0))];
  // Exit 1 with a tree and conflicting paths is a content conflict; anything else (an unknown commit)
  // is a real error.
  if (r.code === 1 && treeOk && conflicts.length > 0) return { ok: false, conflicts };
  if (r.code !== 0 || !treeOk) throw new GitError(["merge-tree", ours, theirs], r.code, `${r.stdout}\n${r.stderr}`);
  return { ok: true, tree };
}

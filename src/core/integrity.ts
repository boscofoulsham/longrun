// Integrity checks around untrusted steps. Worker sessions, acceptance checks and evaluator sessions all
// run code the harness did not write, with the user's permissions, in worktrees that share one git
// repository. Such code can move branches, add filters to the shared git config or rewrite run files.
// The harness cannot stop that without a container, but it can notice: it keeps what it expects in
// memory, compares after every untrusted step, and stops the run (fail closed) on any difference.
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Contract } from "../contract/schema.ts";
import { assertNotOption, assertSha, changedPaths, git, gitOk } from "./git.ts";
import { checkOwnership } from "./ownership.ts";

/** Something an untrusted step could change did change. `problems` says what, one line each. */
export class IntegrityError extends Error {
  readonly step: string;
  readonly problems: string[];
  constructor(step: string, problems: string[]) {
    super(`integrity check failed after ${step}: ${problems.join("; ")}`);
    this.name = "IntegrityError";
    this.step = step;
    this.problems = problems;
  }
}

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The absolute git common directory of the repository at repoDir. */
export async function commonDirOf(repoDir: string): Promise<string> {
  return gitOk(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: repoDir });
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/**
 * What is at path, as a short string that changes whenever its content does: "absent", the sha-256 of
 * a file, a symlink's target, or for a directory the names and fingerprints of its direct entries
 * (directories inside it count by name only). Anything unreadable is "unreadable", so a change of
 * permissions also shows up.
 */
async function fingerprint(path: string, depth = 0): Promise<string> {
  let st;
  try {
    st = await lstat(path);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
  }
  try {
    if (st.isSymbolicLink()) return `symlink:${await readlink(path)}`;
    if (st.isFile()) return `file:${st.mode.toString(8)}:${sha256(await readFile(path))}`;
    if (st.isDirectory()) {
      if (depth > 0) return "dir";
      const names = (await readdir(path)).sort();
      const parts: string[] = [];
      for (const name of names) parts.push(`${name}\0${await fingerprint(join(path, name), depth + 1)}`);
      return `dir:${sha256(parts.join("\0"))}`;
    }
    return `other:${st.mode.toString(8)}`;
  } catch {
    return "unreadable";
  }
}

const EFFECTIVE_CONFIG = "effective git config (git config --list --show-origin)";

/** The repository's effective config with every include resolved, as git reads it. Reading config runs nothing. */
async function effectiveConfig(repoDir: string): Promise<string> {
  const r = await git(["config", "--list", "--show-origin", "-z"], { cwd: repoDir });
  return r.code === 0 ? `ok:${sha256(r.stdout)}` : `error:${r.code}:${sha256(r.stderr)}`;
}

/** Files under the common git dir that change what the harness's own git commands run or see. */
const COMMON_FILES = ["config", "config.worktree", "info/attributes", "info/exclude", "info/grafts", "shallow", "objects/info/alternates", "hooks"];
/** Files of one linked worktree's admin dir: its own config, and where it says the common dir and the worktree are. */
const ADMIN_FILES = ["config.worktree", "commondir", "gitdir"];

export interface GitConfigSnapshot {
  repoDir: string;
  commonDir: string;
  /** What was found, by absolute path (or the effective-config label). */
  entries: Map<string, string>;
}

/**
 * Fingerprints everything that configures the harness's own git commands: <common>/config and
 * config.worktree, info/attributes, info/exclude, info/grafts, shallow, objects/info/alternates, the
 * hooks directory and any directory core.hooksPath names, and the effective config with includes
 * resolved (which covers the user's global config). Admin dirs of worktrees the harness creates are
 * added with trackWorktreeAdmin; other worktrees' admin dirs are left out on purpose, so a second run
 * in the same repository adding or removing its own worktrees is not mistaken for tampering.
 */
export async function snapshotGitConfig(repoDir: string): Promise<GitConfigSnapshot> {
  const commonDir = await commonDirOf(repoDir);
  const entries = new Map<string, string>();
  for (const f of COMMON_FILES) entries.set(join(commonDir, f), await fingerprint(join(commonDir, f)));
  // The harness's own git never runs hooks (core.hooksPath=/dev/null on its command line), but the
  // user's next git command does, so a hooks directory the user configured is watched too.
  const hooksPath = await git(["config", "--show-scope", "--get-all", "core.hooksPath"], { cwd: repoDir });
  for (const line of hooksPath.stdout.split("\n")) {
    const [scope, value] = line.split("\t");
    if (!value || scope === "command") continue;
    const p = resolve(repoDir, value);
    entries.set(p, await fingerprint(p));
  }
  entries.set(EFFECTIVE_CONFIG, await effectiveConfig(repoDir));
  return { repoDir, commonDir, entries };
}

/** Adds a worktree admin dir the harness just created to the snapshot. It must be <common>/worktrees/<name>. */
export async function trackWorktreeAdmin(snapshot: GitConfigSnapshot, adminDir: string): Promise<void> {
  if (!isInside(join(snapshot.commonDir, "worktrees"), adminDir)) {
    throw new IntegrityError("creating a worktree", [`its admin dir ${adminDir} is not inside ${join(snapshot.commonDir, "worktrees")}`]);
  }
  for (const f of ADMIN_FILES) snapshot.entries.set(join(adminDir, f), await fingerprint(join(adminDir, f)));
}

/** Drops a worktree admin dir from the snapshot, when the harness removes that worktree. */
export function untrackWorktreeAdmin(snapshot: GitConfigSnapshot, adminDir: string): void {
  for (const f of ADMIN_FILES) snapshot.entries.delete(join(adminDir, f));
}

/** Lists what differs from the snapshot; empty when nothing does. */
export async function gitConfigChanges(snapshot: GitConfigSnapshot): Promise<string[]> {
  const problems: string[] = [];
  for (const [key, before] of [...snapshot.entries]) {
    const now = key === EFFECTIVE_CONFIG ? await effectiveConfig(snapshot.repoDir) : await fingerprint(key);
    if (now !== before) {
      problems.push(
        key === EFFECTIVE_CONFIG
          ? `the ${key} changed: inspect your git config files before running git in this repository`
          : `${key} changed${describe(before) === describe(now) ? "" : ` (${describe(before)} -> ${describe(now)})`}: inspect it before running git in this repository, it may now run a command`,
      );
    }
  }
  return problems;
}

/** Throws IntegrityError if anything in the snapshot changed. */
export async function verifyGitConfig(snapshot: GitConfigSnapshot, step = "an untrusted step"): Promise<void> {
  const problems = await gitConfigChanges(snapshot);
  if (problems.length > 0) throw new IntegrityError(step, problems);
}

function describe(fp: string): string {
  if (fp.startsWith("symlink:")) return fp;
  const kind = fp.split(":")[0] ?? fp;
  return kind === "dir" ? "directory" : kind;
}

/** Reads refs in one call: refname -> object id. */
async function readRefs(repoDir: string, patterns: string[]): Promise<Map<string, string>> {
  // No pattern would list every ref.
  if (patterns.length === 0) return new Map();
  const out = await gitOk(["for-each-ref", "--format=%(refname)%00%(objectname)", "--", ...patterns], { cwd: repoDir });
  const refs = new Map<string, string>();
  for (const line of out.split("\n")) {
    const [name, sha] = line.split("\0");
    if (name && sha) refs.set(name, sha);
  }
  return refs;
}

/**
 * Everything one run expects to stay as the harness left it: branch tips it set (the integration
 * branch and accepted worker commits), the base commit, refs/replace, git config (see
 * snapshotGitConfig) and run files such as the frozen contract. verify() compares all of it.
 */
export class RunGuard {
  readonly repoDir: string;
  readonly config: GitConfigSnapshot;
  readonly baseCommit: string;
  readonly #baseTree: string;
  readonly #replaceRefs: string;
  readonly #branches = new Map<string, string>();
  readonly #files = new Map<string, string>();

  private constructor(repoDir: string, config: GitConfigSnapshot, baseCommit: string, baseTree: string, replaceRefs: string) {
    this.repoDir = repoDir;
    this.config = config;
    this.baseCommit = baseCommit;
    this.#baseTree = baseTree;
    this.#replaceRefs = replaceRefs;
  }

  /** Takes the snapshot. Call it before the first untrusted step. */
  static async create(repoDir: string, baseCommit: string): Promise<RunGuard> {
    assertSha(baseCommit);
    const config = await snapshotGitConfig(repoDir);
    const baseTree = await gitOk(["rev-parse", "--verify", "--end-of-options", `${baseCommit}^{tree}`], { cwd: repoDir });
    const replace = await RunGuard.#replaceListing(repoDir);
    return new RunGuard(repoDir, config, baseCommit, baseTree, replace);
  }

  /**
   * Looks each ref up by its full name (cat-file resolves it directly), rather than listing a directory:
   * a listing can miss a ref while git renames a neighbour's lock file into the same directory.
   */
  async #readBranches(names: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (names.length === 0) return out;
    const r = await gitOk(["cat-file", "--batch-check=%(objectname)"], { cwd: this.repoDir, input: `${names.join("\n")}\n` });
    const lines = r.split("\n");
    names.forEach((name, i) => {
      const line = lines[i] ?? "";
      if (/^[0-9a-f]{40,64}$/.test(line)) out.set(name, line);
    });
    return out;
  }

  static async #replaceListing(repoDir: string): Promise<string> {
    return [...(await readRefs(repoDir, ["refs/replace/"]))].map(([n, s]) => `${n} ${s}`).join("\n");
  }

  /** From now on refs/heads/<branch> must point at sha. */
  expectBranch(branch: string, sha: string): void {
    assertNotOption("branch", branch);
    assertSha(sha);
    this.#branches.set(`refs/heads/${branch}`, sha);
  }

  /** Stops checking a branch, for example while its own worker session may commit on it. */
  forgetBranch(branch: string): void {
    this.#branches.delete(`refs/heads/${branch}`);
  }

  /** The sha a branch is expected at, or undefined if it is not checked. */
  expected(branch: string): string | undefined {
    return this.#branches.get(`refs/heads/${branch}`);
  }

  /** From now on the file at path must have this sha-256. */
  expectFile(path: string, sha: string): void {
    this.#files.set(path, sha);
  }

  trackWorktree(adminDir: string): Promise<void> {
    return trackWorktreeAdmin(this.config, adminDir);
  }

  untrackWorktree(adminDir: string): void {
    untrackWorktreeAdmin(this.config, adminDir);
  }

  /** Everything that differs from what the harness expects; empty when nothing does. */
  async problems(): Promise<string[]> {
    const problems: string[] = [];
    // A copy: parallel workers change the expectations while this awaits.
    const expected = [...this.#branches];
    const refs = await this.#readBranches(expected.map(([ref]) => ref));
    for (const [ref, want] of expected) {
      const got = refs.get(ref);
      if (got !== want) problems.push(`${ref} moved: the harness left it at ${want}, it is now ${got ?? "deleted"}`);
    }
    const tree = await git(["rev-parse", "--verify", "--end-of-options", `${this.baseCommit}^{tree}`], { cwd: this.repoDir });
    if (tree.code !== 0 || tree.stdout.trim() !== this.#baseTree) problems.push(`the base commit ${this.baseCommit} no longer reads as it did`);
    if ((await RunGuard.#replaceListing(this.repoDir)) !== this.#replaceRefs) {
      problems.push("refs/replace changed: a replace ref makes git show other content for a commit; list them with git replace -l and delete any you did not make");
    }
    for (const [path, want] of this.#files) {
      let got = "absent";
      try {
        got = sha256(await readFile(path));
      } catch {
        // Missing or unreadable: reported as changed.
      }
      if (got !== want) problems.push(`${path} changed after the harness wrote it`);
    }
    problems.push(...(await gitConfigChanges(this.config)));
    return problems;
  }

  /** Throws IntegrityError naming the step if anything changed. */
  async verify(step: string): Promise<void> {
    const problems = await this.problems();
    if (problems.length > 0) throw new IntegrityError(step, problems);
  }

  /**
   * Puts every checked branch that moved back where the harness left it, each with a compare-and-swap
   * against the value just read, so nothing is overwritten blindly. Touches refs only: no checkout, so
   * no filter can run. Returns the refs it restored.
   */
  async restoreBranches(): Promise<string[]> {
    const expected = [...this.#branches];
    const refs = await this.#readBranches(expected.map(([ref]) => ref));
    const restored: string[] = [];
    for (const [ref, want] of expected) {
      const got = refs.get(ref);
      if (got === want) continue;
      const r = await git(["update-ref", "--no-deref", "-m", "longrun: restore after integrity failure", ref, want, got ?? "0".repeat(want.length)], { cwd: this.repoDir });
      if (r.code === 0) restored.push(ref);
    }
    return restored;
  }
}

// ---------------------------------------------------------------------------------------------
// Harness merge commits and re-verifying a run's history from git alone.

/** The message of a harness merge commit, with trailers that tie it to the run, the worker and the contract. */
export function harnessMergeMessage(m: { runId: string; workerId: string; round: number; contractSha256: string }): string {
  return [
    `longrun: merge ${m.workerId} (round ${m.round})`,
    "",
    `Longrun-Run: ${m.runId}`,
    `Longrun-Worker: ${m.workerId}`,
    `Longrun-Round: ${m.round}`,
    `Longrun-Contract-Sha256: ${m.contractSha256}`,
    "",
  ].join("\n");
}

/** Trailer values by key; a key that appears more than once is kept as all its values. */
export function parseTrailers(message: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const line of message.split("\n")) {
    const m = /^(Longrun-[A-Za-z0-9-]+): (.*)$/.exec(line);
    if (!m) continue;
    const key = m[1] as string;
    out.set(key, [...(out.get(key) ?? []), m[2] as string]);
  }
  return out;
}

function single(trailers: Map<string, string[]>, key: string): string | null {
  const v = trailers.get(key);
  return v && v.length === 1 ? (v[0] as string) : null;
}

export interface HistoryRun {
  runId: string;
  baseCommit: string;
  /** The integration commit to verify, read from the branch by the caller. */
  head: string;
  contract: Contract;
  contractSha256: string;
  /** Merge commits in order as summary.json recorded them, when it did. */
  recordedMerges?: string[];
}

const MAX_HISTORY = 10_000;

/**
 * Re-verifies an integration branch from git alone, trusting nothing the run wrote to disk except the
 * contract (whose hash the caller has checked): every first-parent commit from head back to the base
 * must be a two-parent longrun merge commit carrying this run's id, a worker id from the contract and
 * the contract's hash; what it changed against its first parent, and what the merged worker commit
 * changed since it branched off, must both pass checkOwnership for that worker (owned paths, no
 * reserved paths, symlinks or submodules). A direct commit, a foreign merge or unowned work is a
 * problem. Returns the problems, empty when there are none.
 */
export async function verifyRunHistory(repoDir: string, run: HistoryRun): Promise<string[]> {
  const problems: string[] = [];
  assertSha(run.head);
  assertSha(run.baseCommit);
  const ancestor = await git(["merge-base", "--is-ancestor", run.baseCommit, run.head], { cwd: repoDir });
  if (ancestor.code !== 0) return [`the integration branch does not descend from the base commit ${run.baseCommit}`];
  const workers = new Map(run.contract.workers.map((w) => [w.id, w]));
  const chain: string[] = [];
  let c = run.head;
  for (let steps = 0; c !== run.baseCommit; steps++) {
    if (steps >= MAX_HISTORY) {
      problems.push(`the integration branch has more than ${MAX_HISTORY} commits after the base`);
      break;
    }
    const show = await gitOk(["show", "-s", "--no-show-signature", "--format=%P%x00%B", "--end-of-options", c], { cwd: repoDir });
    const [parentLine = "", message = ""] = show.split("\0");
    const parents = parentLine.split(" ").filter((p) => p.length > 0);
    const [p1, p2] = parents;
    if (parents.length !== 2 || !p1 || !p2) {
      problems.push(`commit ${c} on the integration branch is not a longrun merge commit (${parents.length} parent(s)): something committed on the branch directly`);
      break;
    }
    const trailers = parseTrailers(message);
    const workerId = single(trailers, "Longrun-Worker");
    const worker = workerId !== null ? workers.get(workerId) : undefined;
    if (single(trailers, "Longrun-Run") !== run.runId || single(trailers, "Longrun-Contract-Sha256") !== run.contractSha256 || !worker) {
      problems.push(`merge commit ${c} was not made by this run's harness for a worker in the approved contract (its Longrun-Run, Longrun-Worker or Longrun-Contract-Sha256 trailer does not match)`);
      break;
    }
    const mergeBase = await gitOk(["merge-base", "--end-of-options", p1, p2], { cwd: repoDir });
    for (const [what, from, to] of [
      ["the merge", p1, c],
      [`worker commit ${p2}`, mergeBase, p2],
    ] as const) {
      const violations = checkOwnership(worker, await changedPaths(repoDir, from, to), { round: 0, session: 0 });
      for (const v of violations) problems.push(`${what} in ${c} has ${v.reason} changes for worker ${worker.id}: ${v.paths.join(", ")}`);
    }
    chain.push(c);
    c = p1;
  }
  if (problems.length === 0 && run.recordedMerges !== undefined) {
    const actual = chain.reverse();
    if (actual.join(",") !== run.recordedMerges.join(",")) {
      problems.push(`the integration branch's merges (${actual.length}) are not the ones summary.json recorded (${run.recordedMerges.length})`);
    }
  }
  return problems;
}

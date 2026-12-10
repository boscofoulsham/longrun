// Integrity checks around untrusted steps. Worker sessions, acceptance checks and evaluator sessions all
// run code the harness did not write, with the user's permissions, in worktrees that share one git
// repository. Such code can move branches, add filters to the shared git config or rewrite run files.
// The harness cannot stop that without a container, but it can notice: it keeps what it expects in
// memory, compares after every untrusted step, and stops the run (fail closed) on any difference.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Contract, Worker } from "../contract/schema.ts";
import { GitError, LONGRUN_EMAIL, LONGRUN_NAME, ObjectIntegrityError, assertNotOption, assertSha, changedTreePaths, git, gitOk, readCommit, treePaths, verifiedTree } from "./git.ts";
import { exists, json, writeAtomic } from "./fs.ts";
import { checkOwnership } from "./ownership.ts";
import { assertRuleSafeConfigDir } from "../backends/tools.ts";
import { mergeTree } from "./worktree.ts";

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
async function commonDirOf(repoDir: string): Promise<string> {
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
    if (st.isFile()) {
      // Opened without following links or blocking: a FIFO swapped in after lstat is not read.
      const opened = await openRegular(path, false);
      return opened.kind === "file" ? `file:${opened.mode.toString(8)}:${sha256(opened.data)}` : `other:${st.mode.toString(8)}`;
    }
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
const PACK_LISTING = "objects/pack (names and sizes)";

/**
 * The names and sizes of the files in objects/pack. A forged pack or index (an .idx that files one
 * object's id at another object's offset) changes what git reads for an id; the harness's own git never
 * repacks (gc.auto=0), so any change here during a run is a sign of tampering. Loose objects are not
 * listed: the verified tree walk and git fsck check them.
 */
async function packListing(commonDir: string): Promise<string> {
  const dir = join(commonDir, "objects", "pack");
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
  }
  const parts: string[] = [];
  for (const name of names) {
    try {
      const st = await lstat(join(dir, name));
      parts.push(`${name}\0${st.isFile() ? st.size : `not a file:${st.mode.toString(8)}`}`);
    } catch {
      parts.push(`${name}\0gone`);
    }
  }
  return `listing:${sha256(parts.join("\0"))}`;
}

/** The repository's effective config with every include resolved, as git reads it. Reading config runs nothing. */
async function effectiveConfig(repoDir: string): Promise<string> {
  const r = await git(["config", "--list", "--show-origin", "-z"], { cwd: repoDir });
  return r.code === 0 ? `ok:${sha256(r.stdout)}` : `error:${r.code}:${sha256(r.stderr)}`;
}

/**
 * Files under the common git dir that change what the harness's own git commands run or see. The
 * commit-graph and multi-pack-index files are caches git would trust over the objects; the harness
 * turns them off for its own commands, and a new or changed one is still a sign of tampering.
 */
const CACHE_FILES = ["objects/info/commit-graph", "objects/info/commit-graphs", "objects/pack/multi-pack-index", "objects/pack/multi-pack-index.d"];
const COMMON_FILES = [
  "config",
  "config.worktree",
  "info/attributes",
  "info/exclude",
  "info/grafts",
  "shallow",
  "objects/info/alternates",
  ...CACHE_FILES,
  "hooks",
];
/** Files of one linked worktree's admin dir: its own config, and where it says the common dir and the worktree are. */
const ADMIN_FILES = ["config.worktree", "commondir", "gitdir"];

interface GitConfigSnapshot {
  repoDir: string;
  commonDir: string;
  /** What was found, by absolute path (or the effective-config label). */
  entries: Map<string, string>;
}

/**
 * Fingerprints everything that configures the harness's own git commands: <common>/config and
 * config.worktree, info/attributes, info/exclude, info/grafts, shallow, objects/info/alternates, the
 * commit-graph files and the multi-pack-index, the hooks directory and any directory core.hooksPath names, and the effective config with includes
 * resolved (which covers the user's global config). Admin dirs of worktrees the harness creates are
 * added with trackWorktreeAdmin; other worktrees' admin dirs are left out on purpose, so a second run
 * in the same repository adding or removing its own worktrees is not mistaken for tampering.
 */
async function snapshotGitConfig(repoDir: string): Promise<GitConfigSnapshot> {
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
  entries.set(PACK_LISTING, await packListing(commonDir));
  return { repoDir, commonDir, entries };
}

/** Adds a worktree admin dir the harness just created to the snapshot. It must be <common>/worktrees/<name>. */
async function trackWorktreeAdmin(snapshot: GitConfigSnapshot, adminDir: string): Promise<void> {
  if (!isInside(join(snapshot.commonDir, "worktrees"), adminDir)) {
    throw new IntegrityError("creating a worktree", [`its admin dir ${adminDir} is not inside ${join(snapshot.commonDir, "worktrees")}`]);
  }
  for (const f of ADMIN_FILES) snapshot.entries.set(join(adminDir, f), await fingerprint(join(adminDir, f)));
}

/** Drops a worktree admin dir from the snapshot, when the harness removes that worktree. */
function untrackWorktreeAdmin(snapshot: GitConfigSnapshot, adminDir: string): void {
  for (const f of ADMIN_FILES) snapshot.entries.delete(join(adminDir, f));
}

/** Lists what differs from the snapshot; empty when nothing does. */
async function gitConfigChanges(snapshot: GitConfigSnapshot): Promise<string[]> {
  const problems: string[] = [];
  for (const [key, before] of [...snapshot.entries]) {
    const now = key === EFFECTIVE_CONFIG ? await effectiveConfig(snapshot.repoDir) : key === PACK_LISTING ? await packListing(snapshot.commonDir) : await fingerprint(key);
    if (now !== before) {
      problems.push(
        key === PACK_LISTING
          ? `${join(snapshot.commonDir, "objects", "pack")} changed (a pack or pack index was added, removed or rewritten): a forged pack index makes git read other content for an object id; run git fsck before running git in this repository`
          : key === EFFECTIVE_CONFIG
          ? `the ${key} changed: inspect your git config files before running git in this repository`
          : `${key} changed${describe(before) === describe(now) ? "" : ` (${describe(before)} -> ${describe(now)})`}: ${
              CACHE_FILES.some((f) => key.endsWith(f))
                ? "a forged commit-graph or multi-pack-index makes git show other content than the objects hold; delete it (git commit-graph write rebuilds it) before running git in this repository"
                : "inspect it before running git in this repository, it may now run a command"
            }`,
      );
    }
  }
  return problems;
}

function describe(fp: string): string {
  if (fp.startsWith("symlink:")) return fp;
  const kind = fp.split(":")[0] ?? fp;
  return kind === "dir" ? "directory" : kind;
}

/** Every ref in the repository, in one call: refname -> object id. */
async function allRefs(repoDir: string): Promise<Map<string, string>> {
  const out = await gitOk(["for-each-ref", "--format=%(refname)%00%(objectname)"], { cwd: repoDir });
  const refs = new Map<string, string>();
  for (const line of out.split("\n")) {
    const [name, sha] = line.split("\0");
    if (name && sha) refs.set(name, sha);
  }
  return refs;
}

/** What #branches holds for a branch that must not exist. */
const ABSENT = "absent";

/**
 * The user-level Claude Code files that every later session of the run loads, checked with Claude Code
 * 2.1.340 and 2.1.341 in a throwaway HOME: settings.json (its apiKeyHelper still runs a command and its
 * `env` reaches every session), CLAUDE.md and the files it imports, and every file under rules/ (any
 * depth, and their imports). Check code runs with the user's HOME and can write them; an evaluator
 * started after that check would then load them. Watched so that such a change stops the run before the
 * next session starts. Hooks, auto memory and output styles are switched off in every session
 * (sessionSettings in backends/tools.ts), so the scripts hooks name, the memory directories and
 * output-styles/ are not watched. Skills, agents, commands, plugins, managed settings, .claude.json and
 * .credentials.json are not watched either; SECURITY.md says so.
 */
const USER_SETTINGS = "settings.json";
const USER_INSTRUCTIONS = "CLAUDE.md";
const USER_RULES = "rules";

/**
 * The largest user-level Claude Code file the guard hashes, and so the largest instruction file it
 * searches for imports. Claude Code loads imports from anywhere in a file, so a larger file is not
 * skimmed: it is a guard problem when the snapshot is taken (and at every check after), and the run does
 * not start. A real CLAUDE.md, rule or settings.json is far smaller.
 */
export const MAX_INSTRUCTION_BYTES = 1024 * 1024;
/** The most files the guard walks under rules/ (settings.json and CLAUDE.md are not counted); more is a guard problem, not a silent skip. */
export const MAX_TREE_FILES = 10_000;
/** How many directory levels under rules/ the guard walks; deeper is a guard problem too. */
export const MAX_TREE_DEPTH = 16;

/** One opened file, read without blocking and without trusting the name: what fstat says about the opened file. */
type Opened = { kind: "file"; mode: number; data: Buffer } | { kind: "other"; mode: number } | { kind: "large"; size: number };

/**
 * Opens path for reading with O_NONBLOCK, so a FIFO or a device cannot hang the guard, and with
 * O_NOFOLLOW unless follow is set, so a symlink swapped in after lstat fails to open instead of being
 * read. What is read is decided by fstat on the opened file: a non-regular file is not read, and a
 * regular file larger than cap (when given) is not read either. Throws what open throws.
 */
async function openRegular(path: string, follow: boolean, cap?: number): Promise<Opened> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (follow ? 0 : constants.O_NOFOLLOW));
  try {
    const st = await handle.stat();
    if (!st.isFile()) return { kind: "other", mode: st.mode };
    if (cap !== undefined && st.size > cap) return { kind: "large", size: st.size };
    const data = await handle.readFile();
    if (cap !== undefined && data.length > cap) return { kind: "large", size: data.length };
    return { kind: "file", mode: st.mode, data };
  } finally {
    await handle.close();
  }
}

/** One watched Claude Code file: its fingerprint, and its text when it is a regular file the guard read. */
interface ClaudeFile {
  fp: string;
  /** The file's content, for the import search; absent for anything that is not a regular file within the cap. */
  text?: string;
  /** The real path of what was read, which relative imports resolve from. */
  real?: string;
}

/**
 * Fingerprints one user-level Claude Code file. A symlink carries its target text, its real path and the
 * fingerprint of what it points at: dotfile managers often make ~/.claude/settings.json or CLAUDE.md a
 * link, and Claude Code reads through it, so a change to the target must show up as well as a change to
 * the link. A file over MAX_INSTRUCTION_BYTES is added to problems.
 */
async function claudeFile(path: string, problems: string[]): Promise<ClaudeFile> {
  let st;
  try {
    st = await lstat(path);
  } catch (err) {
    return { fp: (err as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable" };
  }
  if (st.isDirectory()) return { fp: await fingerprint(path) };
  let prefix = "";
  let real = path;
  const follow = st.isSymbolicLink();
  if (follow) {
    let link;
    try {
      link = await readlink(path);
      real = await realpath(path);
    } catch (err) {
      return { fp: `symlink:${link ?? ""}:${(err as NodeJS.ErrnoException).code === "ENOENT" ? "dangling" : "unreadable"}` };
    }
    prefix = `symlink:${link}:${real}:`;
  }
  let opened: Opened;
  try {
    opened = await openRegular(path, follow, MAX_INSTRUCTION_BYTES);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // A symlink that appeared after lstat is refused by O_NOFOLLOW (ELOOP); it shows as a change.
    return { fp: `${prefix}${code === "ENOENT" ? "absent" : code === "EISDIR" ? "dir" : "unreadable"}` };
  }
  if (opened.kind === "other") return { fp: `${prefix}other:${opened.mode.toString(8)}` };
  if (opened.kind === "large") {
    problems.push(`${path} is larger than ${MAX_INSTRUCTION_BYTES} bytes: the guard does not hash or search a file that large (Claude Code loads imports from anywhere in it); make it smaller`);
    return { fp: `${prefix}large:${opened.size}` };
  }
  return { fp: `${prefix}file:${opened.mode.toString(8)}:${sha256(opened.data)}`, text: opened.data.toString("utf8"), real };
}

/**
 * How many import hops from ~/.claude/CLAUDE.md are followed. Claude Code 2.1.340 and 2.1.341 load files up to four
 * hops away (checked with scripts in a throwaway HOME); one more is followed here in case a release
 * allows five, as its documentation says.
 */
const MAX_IMPORT_HOPS = 5;
/** Claude Code's import syntax: @path after the start of a line or whitespace, with `\ ` for a space. */
const IMPORT = /(?:^|\s)@((?:[^\s\\]|\\ )+)/g;
/** Claude Code drops trailing punctuation from an import ("see @notes.md." imports notes.md). */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"]+$/;

/**
 * The paths a CLAUDE.md-style file imports, resolved as Claude Code resolves them: `~/` from the home
 * directory, absolute as is, anything else from the directory of the importing file's real path. Each
 * import yields several candidates, so the guard watches every file Claude Code could have meant: the
 * path as written, with trailing punctuation dropped, and cut at the first `#` or `?` (Claude Code loads
 * `@notes.md#section` as notes.md). It does not skip imports inside code spans, code blocks or HTML
 * comments, which Claude Code ignores. The extra candidates are only ever more paths to watch.
 */
export function importedPaths(text: string, importerRealPath: string, home: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(IMPORT)) {
    const raw = (m[1] as string).replace(/\\ /g, " ");
    const candidates = new Set<string>();
    for (const p of [raw, raw.split("#")[0] as string, raw.split("?")[0] as string, raw.split(/[#?]/)[0] as string]) {
      candidates.add(p);
      candidates.add(p.replace(TRAILING_PUNCTUATION, ""));
    }
    for (const p of candidates) {
      if (p === "" || p === "~") continue;
      out.add(p.startsWith("~/") ? join(home, p.slice(2)) : resolve(dirname(importerRealPath), p));
    }
  }
  return [...out];
}

interface ClaudeFiles {
  /** Fingerprint by absolute path. */
  files: Map<string, string>;
  /** What the guard could not watch in full; non-empty means it cannot vouch for these files. */
  problems: string[];
}

/** State of one walk under rules/. */
interface Walk {
  files: Map<string, string>;
  /** Text of each regular .md file found, by path, for the import search. */
  md: Map<string, ClaudeFile>;
  problems: string[];
  seen: Set<string>;
  /** Files counted so far against MAX_TREE_FILES. */
  count: number;
  /** Set once MAX_TREE_FILES is passed: the walk stops there. */
  full: boolean;
}

/**
 * Adds every file under dir (following symlinked files and directories, as Claude Code reads through
 * them) to the walk's files, keyed by its path under dir. Empty directories leave no trace, so Claude
 * Code creating one is not a change.
 */
async function walkTree(dir: string, w: Walk, depth = 0): Promise<void> {
  let names: string[];
  try {
    const real = await realpath(dir);
    if (w.seen.has(real)) return;
    w.seen.add(real);
    names = (await readdir(dir)).sort();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") w.files.set(dir, "unreadable");
    return;
  }
  for (const name of names) {
    if (w.full) return;
    const path = join(dir, name);
    let isDir = false;
    try {
      isDir = (await stat(path)).isDirectory();
    } catch {
      // A dangling link or an unreadable entry: fingerprinted as a file below, so it shows as such.
    }
    if (isDir) {
      if (depth + 1 > MAX_TREE_DEPTH) {
        w.problems.push(`${path} is nested more than ${MAX_TREE_DEPTH} directories deep: the guard does not watch that deep`);
        continue;
      }
      await walkTree(path, w, depth + 1);
      continue;
    }
    if (w.count >= MAX_TREE_FILES) {
      w.full = true;
      w.problems.push(`more than ${MAX_TREE_FILES} files under ${dir.split(`${sep}${USER_RULES}`)[0]}${sep}${USER_RULES}: the guard does not watch that many`);
      return;
    }
    w.count++;
    const f = await claudeFile(path, w.problems);
    w.files.set(path, f.fp);
    if (name.endsWith(".md")) w.md.set(path, f);
  }
}

/**
 * Fingerprints the user's settings.json, CLAUDE.md and every file under rules/ (through symlinks), and
 * every file CLAUDE.md or a rules file imports, transitively up to MAX_IMPORT_HOPS hops. A missing import
 * is recorded as absent, so creating it later shows up too. Imports are searched in the same bytes that
 * were hashed.
 */
async function userClaudeFiles(claudeDir: string, home: string): Promise<ClaudeFiles> {
  const out = new Map<string, string>();
  const problems: string[] = [];
  const settings = join(claudeDir, USER_SETTINGS);
  out.set(settings, (await claudeFile(settings, problems)).fp);
  const walk: Walk = { files: out, md: new Map(), problems, seen: new Set(), count: 0, full: false };
  await walkTree(join(claudeDir, USER_RULES), walk);

  // Imports: rule files are already fingerprinted, but their imports are followed like CLAUDE.md's.
  let frontier = [join(claudeDir, USER_INSTRUCTIONS), ...walk.md.keys()];
  const scanned = new Set<string>();
  for (let hop = 0; hop <= MAX_IMPORT_HOPS && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const path of frontier) {
      if (scanned.has(path)) continue;
      scanned.add(path);
      let f = walk.md.get(path);
      if (f === undefined) {
        f = await claudeFile(path, problems);
        if (!out.has(path)) out.set(path, f.fp);
      }
      if (hop < MAX_IMPORT_HOPS && f.text !== undefined && f.real !== undefined) next.push(...importedPaths(f.text, f.real, home));
    }
    frontier = next;
  }
  return { files: out, problems: [...new Set(problems)] };
}

/**
 * Claude Code's user config dir: CLAUDE_CONFIG_DIR, else ~/.claude. A relative CLAUDE_CONFIG_DIR (a
 * literal `~` included) is refused: Claude Code resolves it against each session's own working
 * directory, so it names a different directory per session, and none of them is the one the guard
 * would watch. agentEnv refuses it for the same reason. So is one with glob characters, parentheses
 * or a backslash, which the sessions' deny rules for it could not name (configDirDenials in
 * backends/tools.ts): refusing here stops `build` before anything is made.
 */
export function userClaudeDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env["CLAUDE_CONFIG_DIR"];
  if (dir === undefined || dir === "") {
    const home = homedir();
    if (!isAbsolute(home)) {
      throw new Error(
        `HOME must be an absolute path, not ${JSON.stringify(home)}: Claude Code would resolve ~/.claude against each session's working directory.`,
      );
    }
    return join(home, ".claude");
  }
  if (!isAbsolute(dir)) {
    throw new Error(
      `CLAUDE_CONFIG_DIR must be an absolute path, not ${JSON.stringify(dir)}: Claude Code would resolve it against each session's working directory, so sessions would load user settings and hooks from the repository they work in. Set it to an absolute path or unset it.`,
    );
  }
  const out = resolve(dir);
  assertRuleSafeConfigDir(out);
  return out;
}

export interface RunGuardOptions {
  /** Where the user's Claude Code files live; defaults to userClaudeDir(). */
  claudeDir?: string;
  /** The home directory that `@~/` imports in CLAUDE.md resolve from; defaults to os.homedir(). */
  homeDir?: string;
  /**
   * The run's id. With it the guard also fails on any new or moved ref outside refs/heads/ whose name
   * contains longrun/<runId> (a tag, remote-tracking ref or refs/longrun/... ref that git would pick
   * before the branch when resolving the short name longrun/<runId>/...), and on anything appearing at
   * <common>/longrun, which git reads first of all for such a name.
   */
  runId?: string;
}

/**
 * Everything one run expects to stay as the harness left it: branch tips it set (the integration
 * branch and accepted worker commits), the base commit, refs/replace, tags and refs that could shadow
 * the run's branch names, git config (see snapshotGitConfig) and run files such as the frozen contract.
 * verify() compares all of it.
 */
export class RunGuard {
  readonly repoDir: string;
  readonly config: GitConfigSnapshot;
  readonly baseCommit: string;
  readonly runId: string | undefined;
  readonly #baseTree: string;
  readonly #refs: Map<string, string>;
  readonly #looseRunRefs: string;
  readonly #branches = new Map<string, string>();
  readonly #files = new Map<string, string>();
  readonly #claudeFiles: Map<string, string>;
  readonly #claudeDir: string;
  readonly #homeDir: string;

  private constructor(repoDir: string, config: GitConfigSnapshot, baseCommit: string, baseTree: string, refs: Map<string, string>, looseRunRefs: string, runId: string | undefined, claude: { dir: string; home: string; files: Map<string, string> }) {
    this.repoDir = repoDir;
    this.config = config;
    this.baseCommit = baseCommit;
    this.runId = runId;
    this.#baseTree = baseTree;
    this.#refs = refs;
    this.#looseRunRefs = looseRunRefs;
    this.#claudeDir = claude.dir;
    this.#homeDir = claude.home;
    this.#claudeFiles = claude.files;
  }

  /** Takes the snapshot. Call it before the first untrusted step. */
  static async create(repoDir: string, baseCommit: string, opts: RunGuardOptions = {}): Promise<RunGuard> {
    assertSha(baseCommit);
    const config = await snapshotGitConfig(repoDir);
    const baseTree = await verifiedTree(repoDir, baseCommit);
    const refs = await allRefs(repoDir);
    const loose = await fingerprint(join(config.commonDir, "longrun"));
    const dir = opts.claudeDir ?? userClaudeDir();
    const home = opts.homeDir ?? homedir();
    const claude = await userClaudeFiles(dir, home);
    // Fail closed: a file the guard cannot watch in full would leave a way to change what sessions load.
    if (claude.problems.length > 0) throw new IntegrityError("taking the guard snapshot", claude.problems);
    return new RunGuard(repoDir, config, baseCommit, baseTree, refs, loose, opts.runId, { dir, home, files: claude.files });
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

  /** New or moved refs that nothing in a run should make: replace refs, tags, and refs shadowing the run's branch names. */
  async #refProblems(): Promise<string[]> {
    const problems: string[] = [];
    const now = await allRefs(this.repoDir);
    let replaceChanged = false;
    for (const name of new Set([...now.keys(), ...this.#refs.keys()])) {
      const before = this.#refs.get(name);
      const after = now.get(name);
      if (before === after) continue;
      if (name.startsWith("refs/replace/")) replaceChanged = true;
      else if (after === undefined) continue;
      else if (name.startsWith("refs/tags/")) problems.push(`${name} ${before === undefined ? "was created" : "moved"} during the run: delete it if you did not make it`);
      else if (this.runId !== undefined && name.includes(`longrun/${this.runId}`) && !name.startsWith(`refs/heads/longrun/${this.runId}/`)) {
        problems.push(`${name} ${before === undefined ? "was created" : "moved"} during the run: it can shadow the run's branch names; delete it`);
      }
    }
    if (replaceChanged) {
      problems.push("refs/replace changed: a replace ref makes git show other content for a commit; list them with git replace -l and delete any you did not make");
    }
    const loose = join(this.config.commonDir, "longrun");
    if ((await fingerprint(loose)) !== this.#looseRunRefs) {
      problems.push(`${loose} changed during the run: git reads a file there before refs/heads/ when resolving a name like longrun/<run>/integration; delete it`);
    }
    return problems;
  }

  /** From now on refs/heads/<branch> must point at sha. */
  expectBranch(branch: string, sha: string): void {
    assertNotOption("branch", branch);
    assertSha(sha);
    this.#branches.set(`refs/heads/${branch}`, sha);
  }

  /** From now on refs/heads/<branch> must not exist (a branch the harness will create only later). */
  expectNoBranch(branch: string): void {
    assertNotOption("branch", branch);
    this.#branches.set(`refs/heads/${branch}`, ABSENT);
  }

  /** Stops checking a branch, for example while its own worker session may commit on it. */
  forgetBranch(branch: string): void {
    this.#branches.delete(`refs/heads/${branch}`);
  }

  /** The sha a branch is expected at, or undefined if it is not checked or expected to be absent. */
  expected(branch: string): string | undefined {
    const want = this.#branches.get(`refs/heads/${branch}`);
    return want === ABSENT ? undefined : want;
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
      const got = refs.get(ref) ?? ABSENT;
      if (got === want) continue;
      problems.push(want === ABSENT ? `${ref} was created (at ${got}): the harness had not made it yet` : `${ref} moved: the harness left it at ${want}, it is now ${got === ABSENT ? "deleted" : got}`);
    }
    const tree = await verifiedTree(this.repoDir, this.baseCommit).catch(() => null);
    if (tree !== this.#baseTree) problems.push(`the base commit ${this.baseCommit} no longer reads as it did`);
    problems.push(...(await this.#refProblems()));
    for (const [path, want] of this.#files) {
      let got = "absent";
      try {
        got = sha256(await readFile(path));
      } catch {
        // Missing or unreadable: reported as changed.
      }
      if (got !== want) problems.push(`${path} changed after the harness wrote it`);
    }
    // Recomputed whole, so an import added during the run shows up as well as a changed file.
    const claudeNow = await userClaudeFiles(this.#claudeDir, this.#homeDir);
    for (const path of new Set([...this.#claudeFiles.keys(), ...claudeNow.files.keys()])) {
      if (claudeNow.files.get(path) !== this.#claudeFiles.get(path)) {
        problems.push(`${path} changed during the run: every later Claude Code session loads it (settings, instructions, a rule or an import); inspect it before running claude again`);
      }
    }
    problems.push(...claudeNow.problems);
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
      if ((got ?? ABSENT) === want) continue;
      // A branch that should not exist yet is deleted, if it still points where it was just read.
      const r =
        want === ABSENT
          ? await git(["update-ref", "--no-deref", "-m", "longrun: restore after integrity failure", "-d", ref, got as string], { cwd: this.repoDir })
          : await git(["update-ref", "--no-deref", "-m", "longrun: restore after integrity failure", ref, want, got ?? "0".repeat(want.length)], { cwd: this.repoDir });
      if (r.code === 0) restored.push(ref);
    }
    return restored;
  }
}

// ---------------------------------------------------------------------------------------------
// The integrity stop record, kept outside the run directory.

/** The directory under the git common dir where integrity stops are recorded, one file per run. */
export const INTEGRITY_DIR = "longrun-integrity";

/** <git common dir>/longrun-integrity/<runId>: where an integrity stop of the run is recorded. */
export async function integrityStopPath(repoDir: string, runId: string): Promise<string> {
  // The same rule as assertRunId in run-dir.ts (which imports this module): the id is a file name here.
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(runId)) throw new Error(`invalid run id ${JSON.stringify(runId)}`);
  return join(await commonDirOf(repoDir), INTEGRITY_DIR, runId);
}

/**
 * Records an integrity stop before anything else is written. summary.json lives in the run directory,
 * which code running alongside the harness can make unwritable or rewrite; this file is a second,
 * separate record that evaluate and merge check too. Returns null once something is at the path (a
 * file planted there has the same effect: evaluate and merge refuse), or a problem line saying the
 * stop could not be recorded.
 */
export async function recordIntegrityStop(repoDir: string, runId: string, step: string, problems: string[]): Promise<string | null> {
  let path = `<git common dir>/${INTEGRITY_DIR}/${runId}`;
  try {
    path = await integrityStopPath(repoDir, runId);
    await mkdir(join(path, ".."), { recursive: true });
    await writeAtomic(path, json({ runId, step, problems }));
    return null;
  } catch (err) {
    if (await exists(path)) return null;
    return `longrun could not record this integrity stop in ${path} (${(err as Error).message}): do not evaluate or merge run ${runId}; delete it and build again`;
  }
}

/**
 * A problem line when <git common dir>/longrun-integrity exists but is not a real directory (a planted
 * file or symlink, dangling or not): integrity stops could then not be recorded there. Null otherwise.
 */
export async function integrityDirProblem(repoDir: string): Promise<string | null> {
  const dir = join(await commonDirOf(repoDir), INTEGRITY_DIR);
  try {
    const info = await lstat(dir);
    if (info.isDirectory()) return null;
    return `${dir} is ${info.isSymbolicLink() ? "a symlink" : "not a directory"}: an integrity stop could not be recorded there. Remove it before building.`;
  } catch {
    return null;
  }
}

/** The recorded integrity stop of a run, as text, or null when there is none. Anything at the path counts. */
export async function recordedIntegrityStop(repoDir: string, runId: string): Promise<string | null> {
  const path = await integrityStopPath(repoDir, runId);
  if (!(await exists(path))) return null;
  try {
    const record = JSON.parse(await readFile(path, "utf8")) as { step?: unknown; problems?: unknown };
    const problems = Array.isArray(record.problems) ? record.problems.map(String).join("; ") : "";
    return `${path}: after ${String(record.step)}: ${problems}`;
  } catch {
    return `${path} (unreadable)`;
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
function parseTrailers(message: string): Map<string, string[]> {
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

/** The message of a harness commit of one worker session's accepted work, with trailers like a merge's plus the session. */
export function workerCommitMessage(m: { runId: string; workerId: string; round: number; session: number; contractSha256: string }): string {
  return [
    `longrun: ${m.workerId} round ${m.round} session ${m.session}`,
    "",
    `Longrun-Run: ${m.runId}`,
    `Longrun-Worker: ${m.workerId}`,
    `Longrun-Round: ${m.round}`,
    `Longrun-Session: ${m.session}`,
    `Longrun-Contract-Sha256: ${m.contractSha256}`,
    "",
  ].join("\n");
}

const LONGRUN_COMMITTER = `${LONGRUN_NAME} <${LONGRUN_EMAIL}>`;

/**
 * Checks one harness merge against the work it merged, tree to tree: diff(base, theirs) is the worker's
 * accepted work and must pass checkOwnership; diff(ours, merged) is what the merge changed on the
 * integration branch and must pass checkOwnership too and touch only paths the accepted work touched.
 * A merge that changes anything else (it reverts another worker's work, or a branch the run is merged
 * into) is refused. `base` is the pinned merge base. Returns the problems, empty when there are none.
 */
export async function mergeProblems(repoDir: string, worker: Worker, m: { base: string; ours: string; theirs: string; merged: string }): Promise<string[]> {
  try {
    const [baseTree, oursTree, theirsTree, mergedTree] = await Promise.all([m.base, m.ours, m.theirs, m.merged].map((c) => verifiedTree(repoDir, c)));
    const work = await changedTreePaths(repoDir, baseTree as string, theirsTree as string);
    const merge = await changedTreePaths(repoDir, oursTree as string, mergedTree as string);
    const additions = [...work, ...merge].some((c) => c.status === "A");
    const basePaths = additions ? await treePaths(repoDir, baseTree as string) : undefined;
    const problems: string[] = [];
    for (const v of checkOwnership(worker, work, { round: 0, session: 0 }, basePaths)) {
      problems.push(`worker commit ${m.theirs} in ${m.merged} has ${v.reason} changes for worker ${worker.id}: ${v.paths.join(", ")}`);
    }
    for (const v of checkOwnership(worker, merge, { round: 0, session: 0 }, basePaths)) {
      problems.push(`the merge in ${m.merged} has ${v.reason} changes for worker ${worker.id}: ${v.paths.join(", ")}`);
    }
    const accepted = new Set(work.map((c) => c.path));
    const outside = merge.filter((c) => !accepted.has(c.path)).map((c) => c.path);
    if (outside.length > 0) problems.push(`the merge in ${m.merged} changes paths worker ${worker.id}'s accepted work did not: ${outside.join(", ")}`);
    return problems;
  } catch (err) {
    // A tree that does not hash to its id: whatever it reads as cannot be checked, so it is a problem.
    if (err instanceof ObjectIntegrityError) return [`merge ${m.merged} cannot be checked: ${err.message}`];
    throw err;
  }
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
  /** The worker commit each recorded merge merged, in the same order, when summary.json recorded them. */
  recordedWorkerCommits?: string[];
}

const MAX_HISTORY = 10_000;

function trailersMatch(trailers: Map<string, string[]>, run: HistoryRun): boolean {
  return single(trailers, "Longrun-Run") === run.runId && single(trailers, "Longrun-Contract-Sha256") === run.contractSha256;
}

/**
 * Walks back from a merged worker commit through the harness's single-parent session commits of that
 * worker until it reaches a commit on the integration branch's first-parent chain: the pinned merge
 * base. Returns it, or the problem.
 */
async function pinnedBase(repoDir: string, run: HistoryRun, worker: Worker, merge: string, theirs: string, chain: ReadonlySet<string>): Promise<{ base: string } | { problem: string }> {
  let c = theirs;
  for (let i = 0; i < run.contract.budgets.max_sessions_per_worker; i++) {
    const commit = await readCommit(repoDir, c);
    const trailers = parseTrailers(commit.message);
    const [parent] = commit.parents;
    if (commit.parents.length !== 1 || parent === undefined) {
      return { problem: `worker commit ${c} merged in ${merge} has ${commit.parents.length} parent(s): the harness makes every worker commit itself, with exactly one` };
    }
    if (commit.committer !== LONGRUN_COMMITTER || !trailersMatch(trailers, run) || single(trailers, "Longrun-Worker") !== worker.id || single(trailers, "Longrun-Session") === null) {
      return { problem: `worker commit ${c} merged in ${merge} was not made by this run's harness for worker ${worker.id}` };
    }
    if (chain.has(parent)) return { base: parent };
    c = parent;
  }
  return { problem: `worker commit ${theirs} merged in ${merge} does not start from the integration branch within ${run.contract.budgets.max_sessions_per_worker} session commit(s)` };
}

/**
 * Re-verifies an integration branch from git alone, trusting nothing the run wrote to disk except the
 * contract (whose hash the caller has checked). Every commit is read from its hash-checked object.
 * Every first-parent commit from head back to the base must be a longrun merge commit with exactly two
 * parents, this run's id, a worker id from the contract and the contract's hash. Its second parent must
 * be a chain of single-parent longrun commits of that worker starting from a commit on the first-parent
 * chain at or before the first parent: that commit is the pinned merge base. The merge's tree must equal
 * what merge-tree makes of the two parents with that base, and mergeProblems must find nothing. A direct
 * commit, a foreign merge, worker history the harness did not make or unowned work is a problem.
 * Returns the problems, empty when there are none.
 */
export async function verifyRunHistory(repoDir: string, run: HistoryRun): Promise<string[]> {
  try {
    return await historyProblems(repoDir, run);
  } catch (err) {
    if (err instanceof GitError) return [`the integration branch cannot be read safely: ${err.message}`];
    throw err;
  }
}

async function historyProblems(repoDir: string, run: HistoryRun): Promise<string[]> {
  assertSha(run.head);
  assertSha(run.baseCommit);
  const ancestor = await git(["merge-base", "--is-ancestor", run.baseCommit, run.head], { cwd: repoDir });
  if (ancestor.code !== 0) return [`the integration branch does not descend from the base commit ${run.baseCommit}`];
  const workers = new Map(run.contract.workers.map((w) => [w.id, w]));
  const merges: Array<{ sha: string; tree: string; p1: string; p2: string; worker: Worker }> = [];
  let c = run.head;
  for (let steps = 0; c !== run.baseCommit; steps++) {
    if (steps >= MAX_HISTORY) return [`the integration branch has more than ${MAX_HISTORY} commits after the base`];
    const commit = await readCommit(repoDir, c);
    const [p1, p2] = commit.parents;
    if (commit.parents.length !== 2 || !p1 || !p2) {
      return [`commit ${c} on the integration branch is not a longrun merge commit (${commit.parents.length} parent(s)): something committed on the branch directly`];
    }
    const trailers = parseTrailers(commit.message);
    const workerId = single(trailers, "Longrun-Worker");
    const worker = workerId !== null ? workers.get(workerId) : undefined;
    if (commit.committer !== LONGRUN_COMMITTER || !trailersMatch(trailers, run) || !worker) {
      return [`merge commit ${c} was not made by this run's harness for a worker in the approved contract (its committer, Longrun-Run, Longrun-Worker or Longrun-Contract-Sha256 trailer does not match)`];
    }
    merges.push({ sha: c, tree: commit.tree, p1, p2, worker });
    c = p1;
  }
  merges.reverse();

  const problems: string[] = [];
  // Commits on the first-parent chain so far, oldest first: the only possible pinned merge bases.
  const chain = new Set([run.baseCommit]);
  for (const m of merges) {
    const pinned = await pinnedBase(repoDir, run, m.worker, m.sha, m.p2, chain);
    if ("problem" in pinned) return [...problems, pinned.problem];
    const recomputed = await mergeTree(repoDir, m.p1, m.p2, pinned.base);
    if (!recomputed.ok) problems.push(`merge commit ${m.sha} merges parents that conflict with merge base ${pinned.base} (${recomputed.conflicts.join(", ")})`);
    else if (recomputed.tree !== m.tree) problems.push(`merge commit ${m.sha} has tree ${m.tree}, but merging its parents with merge base ${pinned.base} gives ${recomputed.tree}`);
    problems.push(...(await mergeProblems(repoDir, m.worker, { base: pinned.base, ours: m.p1, theirs: m.p2, merged: m.sha })));
    chain.add(m.sha);
  }
  if (problems.length === 0 && run.recordedMerges !== undefined && merges.map((m) => m.sha).join(",") !== run.recordedMerges.join(",")) {
    problems.push(`the integration branch's merges (${merges.length}) are not the ones summary.json recorded (${run.recordedMerges.length})`);
  }
  if (problems.length === 0 && run.recordedWorkerCommits !== undefined && merges.map((m) => m.p2).join(",") !== run.recordedWorkerCommits.join(",")) {
    problems.push("the integration branch merges worker commits other than the ones summary.json recorded");
  }
  return problems;
}

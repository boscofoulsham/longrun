// A small git wrapper. Every call is execFile("git", args) with no shell, so no argument is ever
// interpreted by a shell, and every call carries config overrides and an environment that stop
// repository-controlled code from running inside the harness's own git commands with the user's secrets.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";

export class GitError extends Error {
  readonly args: string[];
  readonly code: number | null;
  readonly stderr: string;
  constructor(args: string[], code: number | null, stderr: string, message?: string) {
    super(message ?? `git ${args.join(" ")} failed (exit ${code ?? "none"}): ${stderr.trim() || "no output"}`);
    this.name = "GitError";
    this.args = args;
    this.code = code;
    this.stderr = stderr;
  }
}

/** An object in the store does not hold what its id names (its bytes hash to something else), is missing, or is malformed. */
export class ObjectIntegrityError extends GitError {
  constructor(message: string) {
    super(["cat-file"], null, "", message);
    this.name = "ObjectIntegrityError";
  }
}

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface GitOptions {
  cwd: string;
  timeoutMs?: number;
  /** Written to stdin. A Buffer carries file names byte for byte. */
  input?: string | Buffer;
  /** A private index file (GIT_INDEX_FILE) for this one command, so the worktree's own index is never read or written. */
  indexFile?: string;
  /**
   * The worktree's admin directory, recorded when the harness created it. When set, git runs with
   * --git-dir=<gitDir> --work-tree=<cwd>, so a `.git` file that something in the worktree replaced
   * (pointing git at a directory with its own config, filters and hooks) is never read.
   */
  gitDir?: string;
}

export const LONGRUN_NAME = "longrun";
export const LONGRUN_EMAIL = "longrun@localhost";

/** -c flags for commits and merges made by the harness: fixed identity, never signed. */
const IDENTITY_CONFIG = ["-c", `user.name=${LONGRUN_NAME}`, "-c", `user.email=${LONGRUN_EMAIL}`, "-c", "commit.gpgsign=false"];

// Applied to every invocation. Hooks are shared by every worktree of the repo, so never run them.
// fsmonitor is a configured command, so switch it off too. The global attributes file is outside the
// repo, where a worker's code could write `* filter=x`; ignore it (the repo's own config and
// info/attributes are hashed and verified instead, see integrity.ts). quotePath=false keeps non-ASCII
// names as they are. The commit-graph and multi-pack-index are caches git trusts without checking
// them against the objects: a forged commit-graph made `git diff` see one root tree for a commit while
// merge-tree read the real one, so the harness reads every commit from its object instead. Automatic
// gc and maintenance are off so the harness's own commands never write such files. submodule.recurse
// is off so a reset or checkout never runs git inside a nested repository, with that repository's config.
const BASE_CONFIG = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "core.quotePath=false",
  "-c",
  "core.commitGraph=false",
  "-c",
  "core.multiPackIndex=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "submodule.recurse=false",
];

// The only variables a harness git command gets: what git needs to find itself, the user's config and
// a proxy, and the locale. An allowlist, because a denylist forgets names: a filter or hook that ran in a
// harness git command once saw DATABASE_URL, SSH_AUTH_SOCK and cloud keys. Variables that would point
// git at another repository, index, object store or diff program (GIT_DIR, GIT_INDEX_FILE,
// GIT_OBJECT_DIRECTORY, GIT_EXTERNAL_DIFF, GIT_REPLACE_REF_BASE and the like, set for example when the
// harness itself runs inside a git hook) are never on it.
const GIT_ENV_ALLOWLIST = new Set([
  "PATH",
  "HOME",
  "LANG",
  "TZ",
  "TMPDIR",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "ALL_PROXY",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "CURL_CA_BUNDLE",
  "NODE_EXTRA_CA_CERTS",
]);

/**
 * The environment of every harness git command: the allowlist above and LC_* from `base`, plus
 * GIT_NO_REPLACE_OBJECTS=1, GIT_TERMINAL_PROMPT=0 and LC_ALL=C. No credentials, no SSH agent, nothing
 * that points git at another repository, index or object store.
 */
export function gitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (GIT_ENV_ALLOWLIST.has(name) || name.startsWith("LC_")) env[name] = value;
  }
  // refs/replace/* can make a sha the harness verified resolve to different content.
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  return env;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const MAX_BUFFER = 256 * 1024 * 1024;

function gitArgs(args: string[], opts: GitOptions): string[] {
  return [...BASE_CONFIG, ...(opts.gitDir !== undefined ? [`--git-dir=${opts.gitDir}`, `--work-tree=${opts.cwd}`] : []), ...args];
}

function execGit<T extends string | Buffer>(args: string[], opts: GitOptions, encoding: "utf8" | "buffer"): Promise<{ stdout: T; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      gitArgs(args, opts),
      {
        cwd: opts.cwd,
        env: opts.indexFile !== undefined ? { ...gitEnv(), GIT_INDEX_FILE: opts.indexFile } : gitEnv(),
        timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: MAX_BUFFER,
        encoding,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const out = stdout as T;
        const errText = stderr.toString();
        if (!err) return resolve({ stdout: out, stderr: errText, code: 0 });
        const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: NodeJS.Signals | null };
        if (typeof e.code === "number") return resolve({ stdout: out, stderr: errText, code: e.code });
        if (e.killed || e.signal) {
          return resolve({ stdout: out, stderr: `${errText}\ngit was killed (${e.signal ?? "timeout"})`, code: null });
        }
        // Spawn failures (git missing, cwd missing) and an exceeded output buffer.
        reject(new GitError(args, null, errText, `git ${args.join(" ")} could not run: ${e.message}`));
      },
    );
    // Without input, close stdin at once so git never waits on it.
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.input ?? "");
  });
}

/** execFile("git", args) with no shell. Never throws on non-zero exit. */
export function git(args: string[], opts: GitOptions): Promise<GitResult> {
  return execGit<string>(args, opts, "utf8");
}

/** Like git() but throws GitError on non-zero exit. Returns trimmed stdout. */
export async function gitOk(args: string[], opts: GitOptions): Promise<string> {
  const r = await git(args, opts);
  if (r.code !== 0) throw new GitError(args, r.code, r.stderr);
  return r.stdout.trim();
}

/** Refuses values git could read as an option. */
export function assertNotOption(kind: string, value: string): void {
  if (value.length === 0 || value.startsWith("-")) {
    throw new GitError([], null, "", `invalid ${kind} ${JSON.stringify(value)}: it must not be empty or start with "-"`);
  }
}

export function headCommit(cwd: string, gitDir?: string): Promise<string> {
  return gitOk(["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], at(cwd, gitDir));
}

function at(cwd: string, gitDir: string | undefined): GitOptions {
  return gitDir !== undefined ? { cwd, gitDir } : { cwd };
}

/** Resolves a branch, tag or commit to a full commit sha. */
export async function resolveRef(cwd: string, ref: string): Promise<string> {
  assertNotOption("ref", ref);
  return gitOk(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { cwd });
}

/** Stages everything (git add -A) and commits as "longrun <longrun@localhost>" with signing off. Returns the sha, or null if there was nothing to commit. */
export async function commitAll(cwd: string, message: string, gitDir?: string): Promise<string | null> {
  const where = at(cwd, gitDir);
  await gitOk(["add", "-A"], where);
  // Exit 0: nothing staged. Exit 1: something staged. Anything else is an error.
  const staged = await git(["diff", "--cached", "--quiet", "--ignore-submodules=none"], where);
  if (staged.code === 0) return null;
  if (staged.code !== 1) throw new GitError(["diff", "--cached", "--quiet"], staged.code, staged.stderr);
  // The message goes on stdin so nothing in it can be read as an option.
  await gitOk([...IDENTITY_CONFIG, "commit", "--no-verify", "--quiet", "--allow-empty-message", "--file=-"], { ...where, input: message });
  return headCommit(cwd, gitDir);
}

/**
 * Moves refs/heads/<branch> from `expected` to `to` atomically: git refuses if the ref no longer
 * points at `expected` (compare-and-swap), so a ref something else moved is never silently overwritten.
 * Pass null as `expected` to create the ref, which then must not exist.
 */
export async function moveBranch(repoDir: string, branch: string, to: string, expected: string | null): Promise<void> {
  assertNotOption("branch", branch);
  assertSha(to);
  if (expected !== null) assertSha(expected);
  const old = expected ?? "0".repeat(to.length);
  await gitOk(["update-ref", "--no-deref", "-m", "longrun", `refs/heads/${branch}`, to, old], { cwd: repoDir });
}

/** The commit a branch points at, or null if it does not exist. Never peels tags or follows HEAD. */
export async function branchCommit(repoDir: string, branch: string): Promise<string | null> {
  assertNotOption("branch", branch);
  const r = await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${branch}`], { cwd: repoDir });
  return r.code === 0 ? r.stdout.trim() : null;
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Throws unless `value` is a full commit or object id. */
export function assertSha(value: string): void {
  if (!SHA.test(value)) throw new GitError([], null, "", `expected a full object id, got ${JSON.stringify(value)}`);
}

export interface ChangedPath {
  path: string;
  status: "A" | "M" | "D" | "T";
  newMode: string;
  oldMode: string;
}

/** A commit as its object says, read with `git cat-file` and checked against its own id. */
export interface CommitObject {
  sha: string;
  tree: string;
  parents: string[];
  /** The committer line without the date: "name <email>". */
  committer: string;
  message: string;
}

/**
 * Reads a commit from its object and checks that the bytes hash to its id, so no cache (the
 * commit-graph), replaced loose file or replace ref can make the harness see another tree or other
 * parents than the ones git will merge. Throws GitError if it is not a commit or the hash differs.
 */
export async function readCommit(cwd: string, rev: string): Promise<CommitObject> {
  assertNotOption("commit", rev);
  const sha = await gitOk(["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`], { cwd });
  const r = await execGit<Buffer>(["cat-file", "commit", sha], { cwd }, "buffer");
  if (r.code !== 0) throw new GitError(["cat-file", "commit", sha], r.code, r.stderr);
  const body = r.stdout;
  const algorithm = sha.length === 64 ? "sha256" : "sha1";
  const actual = createHash(algorithm).update(`commit ${body.length}\0`).update(body).digest("hex");
  if (actual !== sha) throw new ObjectIntegrityError(`commit ${sha} does not match its own object id (it hashes to ${actual}): the object store was tampered with`);
  const text = body.toString("utf8");
  const split = text.indexOf("\n\n");
  const headers = (split === -1 ? text : text.slice(0, split)).split("\n");
  const message = split === -1 ? "" : text.slice(split + 2);
  let tree = "";
  const parents: string[] = [];
  let committer = "";
  for (const line of headers) {
    if (line.startsWith("tree ")) tree = line.slice(5);
    else if (line.startsWith("parent ")) parents.push(line.slice(7));
    else if (line.startsWith("committer ")) committer = line.slice(10).replace(/ \d+ [+-]\d{4}$/, "");
  }
  assertSha(tree);
  for (const p of parents) assertSha(p);
  // rev-parse must agree with the object: with the caches off it reads the same bytes.
  const peeled = await gitOk(["rev-parse", "--verify", "--end-of-options", `${sha}^{tree}`], { cwd });
  if (peeled !== tree) throw new GitError(["rev-parse", `${sha}^{tree}`], null, "", `git reads commit ${sha}'s tree as ${peeled}, its object says ${tree}`);
  return { sha, tree, parents, committer, message };
}

/** The root tree of a commit, from its hash-checked object (readCommit). */
export async function verifiedTree(cwd: string, rev: string): Promise<string> {
  return (await readCommit(cwd, rev)).tree;
}

// ---------------------------------------------------------------------------------------------
// Reading trees with every object checked against its id.
//
// git trusts its object store: `git diff-tree`, `merge-tree` and `cat-file` read a tree from whatever
// bytes are filed under its id, loose or packed, without hashing them. A worker that overwrote the
// base's lib/ subtree object with a backdoored lib/ made the base and its worktree read the same, so the
// ownership diff never saw the unowned change. The harness therefore walks trees itself, through one
// `git cat-file --batch` process per walk, and re-hashes every object it reads.

/** One entry of a tree object, its mode canonical as git reports it ("100644", "100755", "120000", "160000", "040000"). */
export interface TreeEntry {
  name: Buffer;
  mode: string;
  oid: string;
  isTree: boolean;
}

type ObjectFormat = "sha1" | "sha256";

/** The repository's object format, from extensions.objectFormat (sha1 when it is not set). */
async function objectFormat(cwd: string): Promise<ObjectFormat> {
  const r = await git(["config", "--get", "extensions.objectFormat"], { cwd });
  const value = r.stdout.trim().toLowerCase();
  // Exit 1: the key is not set.
  if (r.code === 1 || (r.code === 0 && (value === "" || value === "sha1"))) return "sha1";
  if (r.code === 0 && value === "sha256") return "sha256";
  throw new GitError(["config", "--get", "extensions.objectFormat"], r.code, r.stderr, `unsupported object format ${JSON.stringify(value)}`);
}

/** git's canon_mode: what diff-tree and every other reader make of a tree entry's mode. */
function canonMode(raw: string): string {
  const mode = parseInt(raw, 8);
  switch (mode & 0o170000) {
    case 0o100000:
      return mode & 0o100 ? "100755" : "100644";
    case 0o120000:
      return "120000";
    case 0o040000:
      return "040000";
    default:
      return "160000";
  }
}

const SLASH = Buffer.from("/");

/** The order git sorts tree entries in: by name, a tree's name compared as if it ended in "/". */
function entryKey(e: TreeEntry): Buffer {
  return e.isTree ? Buffer.concat([e.name, SLASH]) : e.name;
}

/** Parses a tree object's body. Throws ObjectIntegrityError on anything malformed, duplicate names included. */
function parseTree(oid: string, body: Buffer, idBytes: number): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const bad = (why: string) => new ObjectIntegrityError(`tree ${oid} is malformed (${why}): the object store was tampered with`);
  let i = 0;
  while (i < body.length) {
    const space = body.indexOf(0x20, i);
    const nul = space === -1 ? -1 : body.indexOf(0, space + 1);
    if (space === -1 || nul === -1 || nul + 1 + idBytes > body.length) throw bad("truncated entry");
    const rawMode = body.toString("latin1", i, space);
    if (!/^[0-7]{5,6}$/.test(rawMode)) throw bad(`mode ${JSON.stringify(rawMode)}`);
    const name = body.subarray(space + 1, nul);
    const text = name.toString("latin1");
    if (text === "" || text === "." || text === ".." || text.includes("/")) throw bad(`entry name ${JSON.stringify(text)}`);
    const mode = canonMode(rawMode);
    entries.push({ name, mode, oid: body.toString("hex", nul + 1, nul + 1 + idBytes), isTree: mode === "040000" });
    i = nul + 1 + idBytes;
  }
  entries.sort((a, b) => Buffer.compare(entryKey(a), entryKey(b)));
  for (let k = 1; k < entries.length; k++) {
    const prev = entries[k - 1] as TreeEntry;
    const cur = entries[k] as TreeEntry;
    if (prev.name.equals(cur.name)) throw bad(`duplicate entry ${JSON.stringify(cur.name.toString("latin1"))}`);
  }
  return entries;
}

/**
 * One long-lived `git cat-file --batch` process. Every object read through it is re-hashed ("<type>
 * <size>\0<content>" with the repository's hash function) and refused (ObjectIntegrityError) unless the
 * hash is its id. Reads are queued, so callers may issue them concurrently. Always close() it.
 */
export class ObjectReader {
  readonly algorithm: ObjectFormat;
  readonly #child: ReturnType<typeof spawn>;
  readonly #timer: NodeJS.Timeout;
  #chunks: Buffer[] = [];
  #length = 0;
  #ended = false;
  #stderr = "";
  #wake: (() => void) | null = null;
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(child: ReturnType<typeof spawn>, algorithm: ObjectFormat) {
    this.#child = child;
    this.algorithm = algorithm;
    const wake = () => {
      const w = this.#wake;
      this.#wake = null;
      w?.();
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      this.#chunks.push(chunk);
      this.#length += chunk.length;
      wake();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (this.#stderr.length < 4000) this.#stderr += chunk.toString("utf8");
    });
    const end = (err?: Error) => {
      if (err) this.#stderr += `\n${err.message}`;
      this.#ended = true;
      wake();
    };
    child.on("error", end);
    child.on("close", () => end());
    child.stdin?.on("error", () => {});
    // A stuck git must not hang the harness.
    this.#timer = setTimeout(() => child.kill("SIGKILL"), DEFAULT_TIMEOUT_MS);
    this.#timer.unref();
  }

  static async open(cwd: string): Promise<ObjectReader> {
    const algorithm = await objectFormat(cwd);
    const child = spawn("git", gitArgs(["cat-file", "--batch"], { cwd }), { cwd, env: gitEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    return new ObjectReader(child, algorithm);
  }

  close(): void {
    clearTimeout(this.#timer);
    this.#child.stdin?.end();
    this.#child.kill("SIGKILL");
  }

  /** The object's type and content, after checking that they hash to oid. */
  read(oid: string): Promise<{ type: string; body: Buffer }> {
    const next = this.#queue.then(() => this.#readNow(oid));
    this.#queue = next.catch(() => undefined);
    return next;
  }

  /** A tree's entries, sorted in git's order. Throws ObjectIntegrityError if oid is not a well-formed tree. */
  async tree(oid: string): Promise<TreeEntry[]> {
    const { type, body } = await this.read(oid);
    if (type !== "tree") throw new ObjectIntegrityError(`object ${oid} is a ${type} where a tree was expected`);
    return parseTree(oid, body, this.algorithm === "sha256" ? 32 : 20);
  }

  async #readNow(oid: string): Promise<{ type: string; body: Buffer }> {
    assertSha(oid);
    if (oid.length !== (this.algorithm === "sha256" ? 64 : 40)) throw new ObjectIntegrityError(`object id ${oid} does not fit the repository's ${this.algorithm} object format`);
    this.#child.stdin?.write(`${oid}\n`);
    const header = (await this.#line()).toString("utf8");
    const m = /^([0-9a-f]+) (blob|tree|commit|tag) (\d+)$/.exec(header);
    if (!m || m[1] !== oid) {
      throw new ObjectIntegrityError(header === `${oid} missing` ? `object ${oid} is missing from the object store` : `git cat-file answered ${JSON.stringify(header.slice(0, 200))} for ${oid}`);
    }
    const type = m[2] as string;
    const size = Number(m[3]);
    // The content, then the LF git writes after it.
    const content = (await this.#take(size + 1)).subarray(0, size);
    const actual = createHash(this.algorithm).update(`${type} ${size}\0`).update(content).digest("hex");
    if (actual !== oid) {
      throw new ObjectIntegrityError(`object ${oid} does not match its own id (its ${type} content hashes to ${actual}): the object store was tampered with`);
    }
    return { type, body: content };
  }

  #merged(): Buffer {
    if (this.#chunks.length !== 1) this.#chunks = [Buffer.concat(this.#chunks, this.#length)];
    return this.#chunks[0] as Buffer;
  }

  #consume(n: number): Buffer {
    const all = this.#merged();
    const rest = all.subarray(n);
    this.#chunks = [rest];
    this.#length = rest.length;
    return all.subarray(0, n);
  }

  async #waitFor(ready: () => boolean): Promise<void> {
    while (!ready()) {
      if (this.#ended) throw new GitError(["cat-file", "--batch"], this.#child.exitCode, this.#stderr, `git cat-file --batch ended early: ${this.#stderr.trim() || "no output"}`);
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }
  }

  async #line(): Promise<Buffer> {
    let at = -1;
    await this.#waitFor(() => (at = this.#merged().indexOf(10)) !== -1);
    return this.#consume(at + 1).subarray(0, at);
  }

  async #take(n: number): Promise<Buffer> {
    await this.#waitFor(() => this.#length >= n);
    return this.#consume(n);
  }
}

/** Runs fn with an ObjectReader on cwd's repository and closes it afterwards. */
export async function withObjectReader<T>(cwd: string, fn: (reader: ObjectReader) => Promise<T>): Promise<T> {
  const reader = await ObjectReader.open(cwd);
  try {
    return await fn(reader);
  } finally {
    reader.close();
  }
}

function typeBits(mode: string): number {
  return parseInt(mode, 8) & 0o170000;
}

/** A path built from raw bytes (held one byte per character) as git would print it, decoded as UTF-8. */
export function bytesToPath(latin1: string): string {
  return Buffer.from(latin1, "latin1").toString("utf8");
}

/**
 * The diff of two trees, recursively, as `git diff-tree -r --no-renames` reports it, but reading every
 * tree through the reader and descending only where the ids differ. prefix is the directory so far as
 * raw bytes, one per character.
 */
async function diffTrees(reader: ObjectReader, prefix: string, from: string | null, to: string | null, out: ChangedPath[]): Promise<void> {
  const a = from === null ? [] : await reader.tree(from);
  const b = to === null ? [] : await reader.tree(to);
  const path = (e: TreeEntry) => bytesToPath(prefix + e.name.toString("latin1"));
  const sub = (e: TreeEntry) => `${prefix}${e.name.toString("latin1")}/`;
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const x = a[i];
    const y = b[j];
    const cmp = x === undefined ? 1 : y === undefined ? -1 : Buffer.compare(entryKey(x), entryKey(y));
    if (cmp < 0 && x !== undefined) {
      if (x.isTree) await diffTrees(reader, sub(x), x.oid, null, out);
      else out.push({ path: path(x), status: "D", oldMode: x.mode, newMode: "000000" });
      i++;
    } else if (cmp > 0 && y !== undefined) {
      if (y.isTree) await diffTrees(reader, sub(y), null, y.oid, out);
      else out.push({ path: path(y), status: "A", oldMode: "000000", newMode: y.mode });
      j++;
    } else if (x !== undefined && y !== undefined) {
      // Equal keys: both trees or both not.
      if (x.isTree) {
        if (x.oid !== y.oid) await diffTrees(reader, sub(x), x.oid, y.oid, out);
      } else if (x.oid !== y.oid || x.mode !== y.mode) {
        out.push({ path: path(y), status: typeBits(x.mode) === typeBits(y.mode) ? "M" : "T", oldMode: x.mode, newMode: y.mode });
      }
      i++;
      j++;
    }
  }
}

/**
 * Changes between two trees (full ids), renames split into delete + add, as `git diff-tree -r
 * --no-renames` reports them, but computed in-process from trees read through ObjectReader: every tree
 * object read is re-hashed, and the walk descends only where the two sides' ids differ, so a subtree
 * that reads the same on both sides because its object was overwritten is caught rather than skipped.
 * Throws ObjectIntegrityError when an object does not match its id. Names that are not valid UTF-8
 * decode with replacement characters, but "/" is ASCII so the directory structure the ownership check
 * relies on is never altered.
 */
export async function changedTreePaths(cwd: string, fromTree: string, toTree: string): Promise<ChangedPath[]> {
  assertSha(fromTree);
  assertSha(toTree);
  if (fromTree === toTree) return [];
  return withObjectReader(cwd, async (reader) => {
    const out: ChangedPath[] = [];
    await diffTrees(reader, "", fromTree, toTree, out);
    return out;
  });
}

/** Changes between two commits: the diff of their hash-checked root trees (changedTreePaths). */
export async function changedPaths(cwd: string, from: string, to: string): Promise<ChangedPath[]> {
  return changedTreePaths(cwd, await verifiedTree(cwd, from), await verifiedTree(cwd, to));
}

/** A file in a tree: its mode and blob (or gitlink) id. */
export interface TreeFile {
  mode: string;
  oid: string;
}

/** Every non-tree entry under a tree, by path as raw bytes (one per character), every tree on the way read through the reader. */
export async function treeFiles(reader: ObjectReader, tree: string): Promise<Map<string, TreeFile>> {
  assertSha(tree);
  const out = new Map<string, TreeFile>();
  const walk = async (prefix: string, oid: string): Promise<void> => {
    for (const e of await reader.tree(oid)) {
      const p = prefix + e.name.toString("latin1");
      if (e.isTree) await walk(`${p}/`, e.oid);
      else out.set(p, { mode: e.mode, oid: e.oid });
    }
  };
  await walk("", tree);
  return out;
}

/** Every file path in a tree, decoded as git prints them, read with every tree object checked (see changedTreePaths). */
export async function treePaths(cwd: string, tree: string): Promise<string[]> {
  return withObjectReader(cwd, async (reader) => [...(await treeFiles(reader, tree)).keys()].map(bytesToPath));
}

// ---------------------------------------------------------------------------------------------
// The whole object store, and filters.

/**
 * `git fsck --no-dangling --no-progress` over the whole object store (loose objects, every pack, every
 * ref, reflog and index): every object is re-hashed and every link followed. Returns the problems,
 * empty when fsck exits 0. Severity settings in the config (fsck.<msg-id>) cannot hide a hash mismatch,
 * and the run guard watches the config anyway.
 */
export async function verifyObjectStore(repoDir: string): Promise<string[]> {
  const r = await git(["fsck", "--no-dangling", "--no-progress"], { cwd: repoDir });
  if (r.code === 0) return [];
  const lines = `${r.stdout}\n${r.stderr}`
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const shown = lines.slice(0, 10).join("; ");
  return [
    `git fsck found problems in the object store (exit ${r.code ?? "none"}): ${shown || "no output"}${lines.length > 10 ? `; and ${lines.length - 10} more line(s)` : ""}: an object does not hold what its id names, so nothing read from this repository can be trusted; run git fsck yourself before using it`,
  ];
}

/**
 * -c flags that switch off every clean, smudge and process filter the repository's config defines
 * (an empty command is no filter), for the harness's commands that write files into a worktree (reset
 * --hard, checkout, worktree add). The repository's attributes can select a filter; its config defines
 * the command. Reading config runs nothing.
 */
export async function filterOverrides(opts: GitOptions): Promise<string[]> {
  const where: GitOptions = opts.gitDir !== undefined ? { cwd: opts.cwd, gitDir: opts.gitDir } : { cwd: opts.cwd };
  const r = await git(["config", "-z", "--name-only", "--get-regexp", "^filter\\."], where);
  // Exit 1: no filter is configured.
  if (r.code !== 0 && r.code !== 1) throw new GitError(["config", "--get-regexp", "^filter\\."], r.code, r.stderr);
  const names = new Set<string>();
  for (const key of r.stdout.split("\0")) {
    const m = /^filter\.(.+)\.(?:clean|smudge|process|required)$/is.exec(key);
    if (m?.[1] !== undefined) names.add(m[1]);
  }
  const flags: string[] = [];
  for (const name of names) {
    // -c splits at the first "=", so such a name cannot be switched off: refuse to run.
    if (name.includes("=")) throw new GitError([], null, "", `the git config defines a filter named ${JSON.stringify(name)}, which longrun cannot switch off; remove it from the config`);
    for (const key of ["clean", "smudge", "process"]) flags.push("-c", `filter.${name}.${key}=`);
    flags.push("-c", `filter.${name}.required=false`);
  }
  return flags;
}

/** gitOk with every configured filter switched off (filterOverrides): for commands that write files into a worktree. */
export async function gitOkNoFilters(args: string[], opts: GitOptions): Promise<string> {
  return gitOk([...(await filterOverrides(opts)), ...args], opts);
}

/** git commit-tree as longrun, message on stdin. Returns the new commit's id. */
export async function commitTree(cwd: string, tree: string, parents: string[], message: string): Promise<string> {
  assertSha(tree);
  for (const p of parents) assertSha(p);
  const sha = await gitOk([...IDENTITY_CONFIG, "commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], { cwd, input: message });
  assertSha(sha);
  return sha;
}

/** Unified diff between the hash-checked root trees of two commits, truncated to maxChars with a marker line. */
export async function diffText(cwd: string, from: string, to: string, maxChars: number): Promise<string> {
  const fromTree = await verifiedTree(cwd, from);
  const toTree = await verifiedTree(cwd, to);
  const r = await git(
    [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-relative",
      "--ignore-submodules=none",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--end-of-options",
      fromTree,
      toTree,
      "--",
    ],
    { cwd },
  );
  if (r.code !== 0) throw new GitError(["diff", fromTree, toTree], r.code, r.stderr);
  const text = r.stdout;
  const limit = Math.max(0, Math.floor(maxChars));
  if (text.length <= limit) return text;
  const cut = text.length - limit;
  return `${text.slice(0, limit)}\n[longrun] diff truncated: ${cut} more characters not shown\n`;
}

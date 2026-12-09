// A small git wrapper. Every call is execFile("git", args) with no shell, so no argument is ever
// interpreted by a shell, and every call carries config overrides and an environment that stop
// repository-controlled code from running inside the harness's own git commands with the user's secrets.
import { execFile } from "node:child_process";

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

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface GitOptions {
  cwd: string;
  timeoutMs?: number;
  input?: string;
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
export const IDENTITY_CONFIG = ["-c", `user.name=${LONGRUN_NAME}`, "-c", `user.email=${LONGRUN_EMAIL}`, "-c", "commit.gpgsign=false"];

// Applied to every invocation. Hooks are shared by every worktree of the repo, so never run them.
// fsmonitor is a configured command, so switch it off too. The global attributes file is outside the
// repo, where a worker's code could write `* filter=x`; ignore it (the repo's own config and
// info/attributes are hashed and verified instead, see integrity.ts). quotePath=false keeps non-ASCII
// names as they are.
const BASE_CONFIG = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "core.quotePath=false",
];

// Variables that would point git at a different repository, index, object store or diff program than
// the cwd implies (they are set, for example, when the harness itself runs inside a git hook), or that
// would swap objects for others.
const STRIPPED_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_EXTERNAL_DIFF",
  "GIT_REPLACE_REF_BASE",
  "GIT_GRAFT_FILE",
  "GIT_SHALLOW_FILE",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
];

const SECRET_NAMES = new Set(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GH_TOKEN", "GITHUB_TOKEN"]);
const SECRET_SUFFIXES = ["_TOKEN", "_KEY", "_SECRET", "_PASSWORD"];

/** True for environment variable names that must not reach a check or a harness git command. Case-insensitive. */
export function isSecretEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return SECRET_NAMES.has(upper) || SECRET_SUFFIXES.some((s) => upper.endsWith(s));
}

/** A copy of `base` without secrets (see isSecretEnvName) and without unset values. */
export function withoutSecrets(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !isSecretEnvName(name)) env[name] = value;
  }
  return env;
}

/** The environment of every harness git command: no secrets, no repository redirects, no replace refs. */
export function gitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = withoutSecrets(base);
  for (const name of STRIPPED_ENV) delete env[name];
  // refs/replace/* can make a sha the harness verified resolve to different content.
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  return env;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const MAX_BUFFER = 256 * 1024 * 1024;

/** execFile("git", args) with no shell. Never throws on non-zero exit. */
export function git(args: string[], opts: GitOptions): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      [...BASE_CONFIG, ...(opts.gitDir !== undefined ? [`--git-dir=${opts.gitDir}`, `--work-tree=${opts.cwd}`] : []), ...args],
      {
        cwd: opts.cwd,
        env: gitEnv(),
        timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: MAX_BUFFER,
        encoding: "utf8",
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr, code: 0 });
        const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: NodeJS.Signals | null };
        if (typeof e.code === "number") return resolve({ stdout, stderr, code: e.code });
        if (e.killed || e.signal) {
          return resolve({ stdout, stderr: `${stderr}\ngit was killed (${e.signal ?? "timeout"})`, code: null });
        }
        // Spawn failures (git missing, cwd missing) and an exceeded output buffer.
        reject(new GitError(args, null, stderr ?? "", `git ${args.join(" ")} could not run: ${e.message}`));
      },
    );
    // Without input, close stdin at once so git never waits on it.
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.input ?? "");
  });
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

const RAW_META = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([AMDT])$/;

/** Parses `git diff --raw -z --no-renames` output. Throws on anything unexpected (fail closed). */
export function parseRawDiff(stdout: string): ChangedPath[] {
  const fields = stdout.split("\0");
  // -z output ends with a NUL, which leaves one empty field at the end.
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % 2 !== 0) throw new GitError(["diff", "--raw"], null, "", "unexpected git diff --raw output: odd number of fields");
  const out: ChangedPath[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const meta = fields[i] as string;
    const path = fields[i + 1] as string;
    const m = RAW_META.exec(meta);
    if (!m || path.length === 0) {
      throw new GitError(["diff", "--raw"], null, "", `unexpected git diff --raw record: ${JSON.stringify(meta)}`);
    }
    out.push({ path, status: m[3] as ChangedPath["status"], oldMode: m[1] as string, newMode: m[2] as string });
  }
  return out;
}

/** Changes between two commits, renames split into delete + add (--no-renames), NUL-separated parsing so any file name is safe. */
export async function changedPaths(cwd: string, from: string, to: string): Promise<ChangedPath[]> {
  assertNotOption("commit", from);
  assertNotOption("commit", to);
  // --no-relative and --ignore-submodules=none override config or .gitmodules settings that could
  // otherwise hide changes. Names that are not valid UTF-8 decode with replacement characters, but
  // "/" is ASCII so the directory structure the ownership check relies on is never altered.
  const stdout = await gitOk(
    ["diff", "--raw", "-z", "--no-renames", "--no-relative", "--ignore-submodules=none", "--no-ext-diff", "--end-of-options", from, to, "--"],
    { cwd },
  );
  return parseRawDiff(stdout);
}

/** Unified diff between two commits, truncated to maxChars with a marker line. */
export async function diffText(cwd: string, from: string, to: string, maxChars: number): Promise<string> {
  assertNotOption("commit", from);
  assertNotOption("commit", to);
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
      from,
      to,
      "--",
    ],
    { cwd },
  );
  if (r.code !== 0) throw new GitError(["diff", from, to], r.code, r.stderr);
  const text = r.stdout;
  const limit = Math.max(0, Math.floor(maxChars));
  if (text.length <= limit) return text;
  const cut = text.length - limit;
  return `${text.slice(0, limit)}\n[longrun] diff truncated: ${cut} more characters not shown\n`;
}

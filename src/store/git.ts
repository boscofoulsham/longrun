// git for the harness: no shell, hooks off, a small environment, and no dependence on anything a
// builder may have left in a worktree (its .git file, its index, commits it made itself).
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { atomicWrite } from "./log.ts";

export interface GitRun {
  cwd?: string;
  env?: Record<string, string>;
  input?: string | Buffer;
  /** Talking to origin: cloud sessions sign in through GIT_CONFIG_* and reach it through a proxy. */
  remote?: boolean;
  timeoutMs?: number;
}
export interface GitOutput {
  code: number;
  stdout: Buffer;
  stderr: string;
}

const CONFIG = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "core.quotePath=false", "commit.gpgSign=false", "tag.gpgSign=false", "gc.auto=0", "rerere.enabled=false"];
const LOCAL_ENV = /^(PATH|HOME|USER|TMPDIR|XDG_CONFIG_HOME|GIT_CONFIG_GLOBAL)$/;
const REMOTE_ENV = /^(GIT_CONFIG_\w+|GIT_SSH\w*|GIT_SSL_\w+|SSH_AUTH_SOCK|GH_\w+|GITHUB_TOKEN|GITHUB_ENTERPRISE_TOKEN|SSL_CERT_\w+|CURL_CA_BUNDLE|(https?|all|no)_proxy)$/i;

function gitEnv(remote: boolean, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && (LOCAL_ENV.test(k) || (remote && REMOTE_ENV.test(k)))) env[k] = v;
  return { ...env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", ...extra };
}

export async function gitRun(cwd: string, args: string[], opts: GitRun = {}): Promise<GitOutput> {
  const argv = [...CONFIG.flatMap((c) => ["-c", c]), ...args];
  return new Promise((done, fail) => {
    const child = execFile(
      "git",
      argv,
      { cwd: opts.cwd ?? cwd, env: gitEnv(opts.remote ?? false, opts.env), encoding: "buffer", maxBuffer: 256 * 1024 * 1024, timeout: opts.timeoutMs ?? 120_000 },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== "number") fail(new Error(`git ${args[0]} did not finish: ${err.message}`));
        else done({ code: err ? (err.code as number) : 0, stdout, stderr: stderr.toString("utf8") });
      },
    );
    child.stdin?.on("error", () => undefined); // git may exit before reading it all
    child.stdin?.end(opts.input ?? "");
  });
}

const split0 = (b: Buffer): string[] => b.toString("utf8").split("\0").filter(Boolean);
const within = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** `*` and `?` stay in one segment, `**` spans any, and a folder covers all that is in it. Dotfiles are not special. */
function globRegExp(glob: string): RegExp {
  const body = glob.trim().replace(/^(\.?\/)+/, "").replace(/\/+$/, "").replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (t) => (t === "**/" ? "(?:.*/)?" : t === "**" ? ".*" : t === "*" ? "[^/]*" : t === "?" ? "[^/]" : `\\${t}`));
  return new RegExp(`^${body}(?:/.*)?$`, "s");
}

// git cannot run two `worktree` commands at once in one repository, and parallel builders would.
const queues = new Map<string, Promise<unknown>>();
function serialised<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(fn);
  queues.set(key, next.catch(() => undefined));
  return next;
}

interface Scan {
  admin: string;
  base: string; // the commit the worktree was cut at, or last committed by longrun
  theirs: string | null; // a merge still to be recorded
  files: string[]; // changed paths; a nested repository is "dir/"
  dropped: string[]; // of those, what must never be committed
}

interface Tree { admin: string; at: (env?: Record<string, string>) => GitRun; args: string[] }

const PACKAGES = /^(?:.*\/)?(?:node_modules|\.venv|venv|__pycache__)\//;

/** Changes whenever a file is written to. */
async function stamp(path: string): Promise<string> {
  const s = await lstat(path).catch(() => null);
  return s ? `${s.size}:${s.mtimeMs}:${s.ino}` : "gone";
}

export class Git {
  readonly repo: string;
  constructor(repo: string) {
    this.repo = resolve(repo);
  }

  run(args: string[], opts: GitRun = {}): Promise<GitOutput> {
    return gitRun(this.repo, args, opts);
  }

  /** Output of a command that has to succeed, without the final newline. */
  async text(args: string[], opts: GitRun = {}): Promise<string> {
    const r = await this.run(args, opts);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.toString().trim()}`);
    return r.stdout.toString("utf8").replace(/\n$/, "");
  }

  /** The repository `dir` is in, from its top folder. Null when there is none. Changes nothing. */
  static async find(dir: string): Promise<Git | null> {
    if (!existsSync(dir)) return null;
    const top = await gitRun(dir, ["rev-parse", "--show-toplevel"], {});
    return top.code === 0 ? new Git(top.stdout.toString("utf8").replace(/\n$/, "")) : null;
  }

  static async ensureRepo(dir: string): Promise<Git> {
    const version = (await gitRun(tmpdir(), ["--version"], {})).stdout.toString("utf8");
    const [, major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(version) ?? []).map(Number);
    if (major < 2 || (major === 2 && minor < 38)) throw new Error(`longrun needs git 2.38 or later, to merge the work of its steps. This is: ${version.trim() || "no git at all"}`);
    await mkdir(dir, { recursive: true });
    const git = (await Git.find(dir)) ?? new Git(dir);
    if ((await git.run(["rev-parse", "--git-dir"])).code !== 0) await git.text(["init", "-q", "-b", "main"]);
    if ((await git.run(["rev-parse", "-q", "--verify", "HEAD"])).code === 0) return git;
    await git.excludeLongrun();
    await git.withIndex(async (env) => {
      // The person did not choose what goes into this commit, so leave out what usually holds keys.
      await git.text(["add", "-A", "--", ".", ":(exclude,glob)**/.env*", ":(exclude,glob)**/*.pem", ":(exclude,glob)**/*.key", ":(exclude,glob)**/*credentials*", ":(exclude,glob)**/id_*"], { env });
      const tree = await git.text(["write-tree"], { env });
      await git.text(["update-ref", "HEAD", await git.commitTree(tree, [], "longrun: first commit")]);
    });
    await git.text(["read-tree", "HEAD"]);
    return git;
  }

  /** A private index, so the user's own is never read or written. */
  async withIndex<T>(fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "longrun-index-"));
    try {
      return await fn({ GIT_INDEX_FILE: join(dir, "index") });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async identity(): Promise<Record<string, string>> {
    const has = async (key: string) => (await this.run(["config", "--get", key])).code === 0;
    if ((await has("user.name")) && (await has("user.email"))) return {};
    const name = "longrun";
    const email = "longrun@localhost";
    return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  }

  async commitTree(tree: string, parents: string[], message: string): Promise<string> {
    return this.text(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], { input: message, env: await this.identity() });
  }

  head(ref = "HEAD"): Promise<string> {
    return this.text(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  }

  async branchExists(name: string): Promise<boolean> {
    return (await this.run(["show-ref", "--verify", "--quiet", `refs/heads/${name}`])).code === 0;
  }

  /** Move a ref only if it still holds `old` ("" = must not exist yet). False when it does not. */
  async updateRef(ref: string, next: string, old: string): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      const r = await this.run(["update-ref", ref, next, old]);
      if (r.code === 0) return true;
      const lock = /Unable to create '(.+\.lock)': File exists/.exec(r.stderr)?.[1];
      if (!lock || attempt > 0 || !ref.startsWith("refs/heads/longrun")) return false;
      // A ref lock is held for milliseconds. An old one on our own branch is what kill -9 leaves.
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      await sleep(Math.max(0, 2000 - age));
      await rm(lock, { force: true });
    }
  }

  async createBranch(name: string, at: string): Promise<void> {
    await this.text(["check-ref-format", "--branch", name]);
    if (!(await this.updateRef(`refs/heads/${name}`, await this.head(at), ""))) throw new Error(`cannot create branch ${name}: does it exist already, or is there a branch called longrun?`);
  }

  private async commonDir(): Promise<string> {
    return resolve(this.repo, await this.text(["rev-parse", "--git-common-dir"]));
  }

  async excludeLongrun(): Promise<void> {
    const file = join(await this.commonDir(), "info", "exclude");
    await mkdir(dirname(file), { recursive: true });
    const now = await readFile(file, "utf8").catch(() => "");
    // Job types are part of the project, so those can be committed.
    if (!now.split("\n").includes("/.longrun/*")) await appendFile(file, `${now && !now.endsWith("\n") ? "\n" : ""}/.longrun/*\n!/.longrun/jobs/\n`);
  }

  async files(ref: string, max: number): Promise<string[]> {
    return split0((await this.run(["ls-tree", "-r", "-z", "--name-only", await this.head(ref)])).stdout).slice(0, max);
  }

  // ---------- worktrees ----------

  /** git's own record of the worktree at `dir`, found without reading anything inside it. */
  private async adminDir(dir: string): Promise<string | null> {
    const root = join(await this.commonDir(), "worktrees");
    const real = async (p: string) => join(await realpath(dirname(p)).catch(() => dirname(p)), p.slice(dirname(p).length + 1));
    const want = await real(resolve(dir));
    for (const name of await readdir(root).catch(() => [])) {
      const gitfile = (await readFile(join(root, name, "gitdir"), "utf8").catch(() => "")).trim();
      if (gitfile && (await real(dirname(resolve(root, name, gitfile)))) === want) return join(root, name);
    }
    return null;
  }

  /** Delete what is at `dir`, if it is one of our worktrees or nothing much. */
  private async clear(dir: string, admin: string | null): Promise<void> {
    if (!admin && existsSync(dir) && (await readdir(dir)).length > 0) {
      const pointer = await readFile(join(dir, ".git"), "utf8").catch(() => "");
      if (!pointer.startsWith("gitdir:") || !within(join(await this.commonDir(), "worktrees"), pointer.slice(7).trim())) {
        throw new Error(`${dir} is not a worktree of this repository, so it is left alone`);
      }
    }
    await rm(dir, { recursive: true, force: true });
    if (admin) await rm(admin, { recursive: true, force: true });
    await this.text(["worktree", "prune"]);
  }

  /** True when set-up has already run here, so whatever is new since then is a builder's work. */
  async isSetUp(dir: string): Promise<boolean> {
    const admin = await this.adminDir(resolve(dir));
    return admin !== null && existsSync(join(admin, "longrun-setup"));
  }

  /** What set-up made (installed packages, generated files) is not a builder's work until a builder changes it. */
  async markSetUp(dir: string): Promise<void> {
    const wt = await this.tree(dir);
    const base = (await readFile(join(wt.admin, "longrun-base"), "utf8")).split(" ")[0]!;
    const made = await this.withIndex(async (env) => {
      await this.text([...wt.args, "read-tree", base], wt.at(env));
      const list = async (...args: string[]) => split0((await this.run([...wt.args, ...args], wt.at(env))).stdout);
      return [...(await list("ls-files", "-z", "--others", "--exclude-standard")), ...(await list("diff", "--name-only", "-z", "--no-renames", "--no-ext-diff"))];
    });
    const stamps = await Promise.all(made.map(async (p) => [p, await stamp(join(resolve(dir), p))] as const));
    await atomicWrite(join(wt.admin, "longrun-setup"), JSON.stringify(Object.fromEntries(stamps)));
  }

  /** Stage everything in a private index, except what set-up made and nobody has touched since. */
  private async stage(dir: string, wt: Tree, base: string, env: Record<string, string>, pathspec: string[]): Promise<void> {
    await this.text([...wt.args, "add", "-A", "--", ".", ...pathspec], wt.at(env));
    const made = JSON.parse(await readFile(join(wt.admin, "longrun-setup"), "utf8").catch(() => "{}")) as Record<string, string>;
    const paths = Object.keys(made);
    if (paths.length === 0) return;
    // Installed packages are never the work, even when a builder installs one more.
    const packages = new Set(paths.map((p) => PACKAGES.exec(p)?.[0]).filter((p) => p !== undefined));
    const list = async (filter: string) => split0((await this.run([...wt.args, "diff", "--cached", "--name-only", "-z", "--no-renames", `--diff-filter=${filter}`, base], wt.at(env))).stdout);
    const edited: string[] = []; // files of the project that set-up rewrote, such as a lock file
    for (const p of await list("a")) if (made[p] !== undefined && made[p] === (await stamp(join(resolve(dir), p)))) edited.push(p);
    if (edited.length > 0) await this.text(["--literal-pathspecs", ...wt.args, "reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul", base], { ...wt.at(env), input: `${edited.join("\0")}\0` });
    const added = await list("A");
    const same = await Promise.all(added.map(async (p) => packages.has(PACKAGES.exec(p)?.[0] ?? "") || (made[p] !== undefined && made[p] === (await stamp(join(resolve(dir), p))))));
    const leave = added.filter((_, i) => same[i]);
    if (leave.length > 0) await this.text([...wt.args, "update-index", "--force-remove", "-z", "--stdin"], { ...wt.at(env), input: `${leave.join("\0")}\0` });
  }

  /** Files git leaves out because of .gitignore: folders are not opened, installed packages and caches are not listed. */
  async ignored(dir: string): Promise<string[]> {
    const wt = await this.tree(dir);
    const all = split0((await this.run([...wt.args, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], wt.at())).stdout);
    return all.filter((p) => !PACKAGES.test(p) && !/(^|\/)(__pycache__|\.[^/]*cache|\.longrun)\/|\.pyc$/.test(p));
  }

  async addWorktree(dir: string, at: string): Promise<void> {
    const path = resolve(dir);
    await serialised(this.repo, async () => {
      const admin = await this.adminDir(path);
      // longrun-base is written last, so without it the checkout was killed part way.
      if (admin && existsSync(path) && existsSync(join(admin, "longrun-base"))) {
        await rm(join(admin, "index.lock"), { force: true });
        return;
      }
      const commit = await this.head(at);
      await this.clear(path, admin);
      await this.text(["worktree", "add", "-q", "--detach", path, commit]);
      const made = await this.adminDir(path);
      if (!made) throw new Error(`git made no worktree record for ${path}`);
      await atomicWrite(join(made, "longrun-base"), commit);
    });
  }

  async removeWorktree(dir: string): Promise<void> {
    const path = resolve(dir);
    if (path === this.repo) throw new Error("refusing to remove the main checkout");
    await serialised(this.repo, async () => this.clear(path, await this.adminDir(path)));
  }

  /** git arguments and environment that work on a worktree whatever has happened to its .git file. */
  private async tree(dir: string): Promise<Tree> {
    const path = resolve(dir);
    const admin = await this.adminDir(path);
    if (!admin) throw new Error(`${path} is not a worktree of this repository`);
    return { admin, args: [`--git-dir=${admin}`, `--work-tree=${path}`], at: (env) => ({ cwd: path, ...(env && { env }) }) };
  }

  /** What differs from the base, seen through a fresh index. */
  private async scan(dir: string): Promise<Scan> {
    const wt = await this.tree(dir);
    const [base = "", theirs = ""] = (await readFile(join(wt.admin, "longrun-base"), "utf8").catch(() => "HEAD")).split(" ");
    // A merge counts while it is open, or when the builder committed it itself. Not when aborted.
    let merging: string | null = null;
    if (theirs) {
      const open = (await readFile(join(wt.admin, "MERGE_HEAD"), "utf8").catch(() => "")).trim() === theirs;
      const made = async () => (await this.run([...wt.args, "merge-base", "--is-ancestor", theirs, "HEAD"], wt.at())).code === 0;
      if (open || (await made())) merging = theirs;
    }
    return this.withIndex(async (env) => {
      const run = (args: string[]) => this.text([...wt.args, ...args], wt.at(env));
      const list = async (args: string[]) => (await run(args)).split("\0").filter(Boolean);
      await run(["read-tree", base]);
      const nested = (await list(["ls-files", "-z", "--others", "--exclude-standard"])).filter((p) => p.endsWith("/"));
      await this.stage(dir, wt, base, env, nested.map((p) => `:(exclude,literal)${p.slice(0, -1)}`));
      const raw = await list(["diff", "--cached", "--raw", "-z", "--no-renames", base]);
      let files: string[] = [];
      const dropped = [...nested];
      const root = await realpath(resolve(dir));
      for (let i = 0; i < raw.length; i += 2) {
        const mode = raw[i]?.split(" ")[1];
        const path = raw[i + 1] ?? "";
        files.push(path);
        if (mode === "160000") dropped.push(path);
        if (mode === "120000") {
          const target = await readlink(join(root, path));
          const lexical = resolve(root, dirname(path), target);
          const real = await realpath(lexical).catch(() => lexical);
          // Absolute links break on any other machine, even when they point inside.
          if (isAbsolute(target) || ![lexical, real].every((p) => within(root, p) && !within(join(root, ".git"), p))) dropped.push(path);
        }
      }
      if (merging) {
        // What arrived unchanged from the other side is not this builder's work.
        const own = new Set(await list(["diff", "--cached", "--name-only", "-z", "--no-renames", merging]));
        files = files.filter((p) => own.has(p));
      }
      return { admin: wt.admin, base, theirs: merging, files: [...new Set([...files, ...dropped])].sort(), dropped };
    });
  }

  async changed(dir: string): Promise<string[]> {
    return (await this.scan(dir)).files;
  }

  /** Undo changes to matching paths. Outward symlinks and nested repositories are always undone too. */
  async restore(dir: string, globs: string[]): Promise<string[]> {
    const s = await this.scan(dir);
    const wt = await this.tree(dir);
    const patterns = globs.map(globRegExp);
    const matches = (p: string) => patterns.some((re) => re.test(p.replace(/\/$/, "")));
    // Dropped ones go first: a bad symlink must be gone before anything is written beneath it.
    const undo = [...s.dropped, ...s.files.filter((p) => !s.dropped.includes(p) && matches(p))];
    await this.withIndex(async (env) => {
      for (const path of undo) {
        const parts = path.replace(/\/$/, "").split("/");
        let target = resolve(dir);
        for (const part of parts) {
          target = join(target, part);
          if ((await lstat(target).catch(() => null))?.isSymbolicLink()) break; // remove the link, never follow it
        }
        await rm(target, { recursive: true, force: true });
      }
      await this.text([...wt.args, "read-tree", s.base], wt.at(env));
      for (const path of undo) {
        const spec = `:(literal)${path.replace(/\/$/, "")}`;
        const inBase = await this.text([...wt.args, "ls-files", "-z", "--", spec], wt.at(env));
        if (inBase) await this.text([...wt.args, "checkout", s.base, "--", spec], wt.at(env));
      }
    });
    return undo.sort();
  }

  async commitAll(dir: string, message: string): Promise<string | null> {
    await this.restore(dir, []);
    const s = await this.scan(dir);
    if (s.files.length === 0 && !s.theirs) return null;
    const wt = await this.tree(dir);
    const commit = await this.withIndex(async (env) => {
      const run = (args: string[]) => this.text([...wt.args, ...args], wt.at(env));
      await run(["read-tree", s.base]);
      await this.stage(dir, wt, s.base, env, []);
      if (s.theirs) {
        const markers = await this.run([...wt.args, "diff", "--cached", "--check", s.base], wt.at(env));
        const left = markers.stdout.toString().split("\n").filter((l) => l.includes("leftover conflict marker"));
        if (left.length) throw new Error(`conflict markers are still there, so nothing was committed:\n${left.join("\n")}`);
      }
      return this.commitTree(await run(["write-tree"]), [s.base, ...(s.theirs ? [s.theirs] : [])], message);
    });
    await this.settle(dir, commit);
    return commit;
  }

  /** Point the worktree at a commit longrun trusts and forget any merge in progress. Files stay. */
  private async settle(dir: string, commit: string): Promise<void> {
    const wt = await this.tree(dir);
    await rm(join(wt.admin, "index.lock"), { force: true });
    await this.text([...wt.args, "update-ref", "--no-deref", "HEAD", commit], wt.at());
    await this.text([...wt.args, "read-tree", commit], wt.at());
    for (const f of ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE"]) await rm(join(wt.admin, f), { force: true });
    await atomicWrite(join(wt.admin, "longrun-base"), commit);
  }

  /** The commit this worktree stands on, when `branch` does not have it yet: work that was committed but never merged. */
  async unmerged(dir: string, branch: string): Promise<string | null> {
    const wt = await this.tree(dir);
    const [base = ""] = (await readFile(join(wt.admin, "longrun-base"), "utf8").catch(() => "")).split(" ");
    if (!base) return null;
    return (await this.run(["merge-base", "--is-ancestor", base, `refs/heads/${branch}`])).code === 0 ? null : base;
  }

  /** Moving a checked-out branch would leave that checkout looking as if it had undone the work. */
  async isCheckedOut(branch: string): Promise<boolean> {
    return (await this.text(["worktree", "list", "--porcelain"])).split("\n").includes(`branch refs/heads/${branch}`);
  }

  async mergeInto(branch: string, commit: string, message: string): Promise<{ ok: true; head: string } | { ok: false; conflicts: string[] }> {
    const ref = `refs/heads/${branch}`;
    const theirs = await this.head(commit);
    if (await this.isCheckedOut(branch)) throw new Error(`${branch} is checked out`);
    for (let attempt = 0; attempt < 2; attempt++) {
      const ours = await this.head(ref);
      // Already there: a resumed run may merge the same step twice.
      if ((await this.run(["merge-base", "--is-ancestor", theirs, ours])).code === 0) return { ok: true, head: ours };
      const r = await this.run(["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", ours, theirs]);
      const [tree = "", ...conflicts] = split0(r.stdout);
      if (r.code === 1 && conflicts.length) return { ok: false, conflicts: [...new Set(conflicts)] };
      if (r.code !== 0) throw new Error(`git merge-tree failed (exit ${r.code}): ${r.stderr.trim()}`);
      const merged = await this.commitTree(tree, [ours, theirs], message);
      if (await this.updateRef(ref, merged, ours)) return { ok: true, head: merged };
    }
    throw new Error(`${branch} kept changing underneath the merge (or is locked), so it was not moved`);
  }

  /** A merge that was stopped before anybody settled it: the files that clash, and the step's own commit. */
  async openMerge(dir: string): Promise<{ paths: string[]; own: string } | null> {
    const wt = await this.tree(dir);
    const [own = "", theirs = ""] = (await readFile(join(wt.admin, "longrun-base"), "utf8").catch(() => "")).split(" ");
    if (!theirs || !existsSync(join(wt.admin, "MERGE_HEAD"))) return null;
    const paths = split0((await this.run([...wt.args, "diff", "--name-only", "-z", "--diff-filter=U"], wt.at())).stdout);
    return paths.length > 0 ? { paths, own } : null;
  }

  async mergeInWorktree(dir: string, ref: string): Promise<string[]> {
    const theirs = await this.head(ref);
    await this.commitAll(dir, "longrun: work so far");
    // Also drops any commits the builder made that had nothing left in them.
    await this.settle(dir, await this.head((await this.scan(dir)).base));
    const wt = await this.tree(dir);
    const head = await this.text([...wt.args, "rev-parse", "HEAD"], wt.at());
    // Recorded before merging, so a kill in between cannot lose the second parent.
    await atomicWrite(join(wt.admin, "longrun-base"), `${head} ${theirs}`);
    const r = await this.run([...wt.args, "merge", "--no-commit", "--no-ff", theirs], wt.at(await this.identity()));
    const conflicts = split0((await this.run([...wt.args, "diff", "--name-only", "-z", "--diff-filter=U"], wt.at())).stdout);
    if (r.code !== 0 && conflicts.length === 0) throw new Error(`git merge failed: ${r.stderr.trim() || r.stdout.toString().trim()}`);
    return conflicts;
  }

  async findCommitByTrailer(branch: string, base: string, key: string, value: string): Promise<string | null> {
    if (!(await this.branchExists(branch))) return null;
    const format = `--format=%H%x1f%(trailers:key=${key},valueonly,separator=%x1f)%x00`;
    const log = await this.text(["log", format, `${await this.head(base)}..refs/heads/${branch}`]);
    for (const entry of log.split("\0")) {
      const [sha = "", ...values] = entry.trim().split("\x1f");
      if (values.map((v) => v.trim()).includes(value)) return sha;
    }
    return null;
  }

  async changedFiles(from: string, to: string): Promise<string[]> {
    return split0((await this.run(["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", await this.head(from), await this.head(to)])).stdout);
  }

  async diffStat(from: string, to: string): Promise<string> {
    return this.text(["diff", "--no-ext-diff", "--stat", await this.head(from), await this.head(to)]);
  }
}

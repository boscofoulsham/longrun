import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitError } from "../../src/core/git.ts";
import { addDetachedWorktree, createBranch, createWorktree, ensureExcluded, mergeCommits, removeWorktree, restoreGitfile } from "../../src/core/worktree.ts";

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commitFile(cwd: string, rel: string, content: string, message: string): string {
  writeFileSync(join(cwd, rel), content);
  sh(cwd, "add", "--", rel);
  sh(cwd, "commit", "-q", "-m", message);
  return sh(cwd, "rev-parse", "HEAD");
}

let root: string;
let repo: string;
let base: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "longrun-wt-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "user.name", "Test");
  sh(repo, "config", "user.email", "test@example.com");
  sh(repo, "config", "commit.gpgsign", "false");
  base = commitFile(repo, "shared.txt", "one\ntwo\nthree\n", "base");
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe("ensureExcluded", () => {
  const excludeFile = () => join(repo, ".git", "info", "exclude");

  it("creates info/exclude when it is missing, once", async () => {
    rmSync(join(repo, ".git", "info"), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await ensureExcluded(repo);
    await ensureExcluded(repo);
    expect(readFileSync(excludeFile(), "utf8")).toBe(".longrun/\n.traces/\n");
  });

  it("appends after existing content without a trailing newline", async () => {
    writeFileSync(excludeFile(), "*.tmp");
    await ensureExcluded(repo);
    await ensureExcluded(repo);
    expect(readFileSync(excludeFile(), "utf8")).toBe("*.tmp\n.longrun/\n.traces/\n");
  });

  it("hides run files from git status", async () => {
    await ensureExcluded(repo);
    mkdirSync(join(repo, ".longrun", "runs"), { recursive: true });
    writeFileSync(join(repo, ".longrun", "runs", "x.json"), "{}");
    mkdirSync(join(repo, ".traces"));
    writeFileSync(join(repo, ".traces", "plan-1.jsonl"), "{}\n");
    expect(sh(repo, "status", "--porcelain")).toBe("");
  });

  it("writes to the common git dir when called from a linked worktree", async () => {
    const wt = join(root, "wt");
    sh(repo, "worktree", "add", "-q", "-b", "side", wt);
    await ensureExcluded(wt);
    expect(readFileSync(excludeFile(), "utf8")).toContain(".longrun/\n");
    mkdirSync(join(wt, ".longrun"));
    writeFileSync(join(wt, ".longrun", "f"), "x");
    expect(sh(wt, "status", "--porcelain")).toBe("");
  });
});

describe("createWorktree and removeWorktree", () => {
  it("creates a worktree on a new branch at the given commit", async () => {
    commitFile(repo, "later.txt", "later\n", "later");
    const wt = join(root, "w1");
    await createWorktree(repo, { path: wt, branch: "longrun/r1/parser-r1", from: base });
    expect(sh(wt, "rev-parse", "HEAD")).toBe(base);
    expect(sh(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe("longrun/r1/parser-r1");
    expect(existsSync(join(wt, "later.txt"))).toBe(false);
  });

  it("fails clearly if the branch already exists", async () => {
    sh(repo, "branch", "taken");
    await expect(createWorktree(repo, { path: join(root, "w2"), branch: "taken", from: "HEAD" })).rejects.toThrow(/branch already exists: taken/);
    expect(existsSync(join(root, "w2"))).toBe(false);
  });

  it("fails clearly if the path already exists", async () => {
    const wt = join(root, "occupied");
    mkdirSync(wt);
    await expect(createWorktree(repo, { path: wt, branch: "fresh", from: "HEAD" })).rejects.toThrow(/path already exists/);
    expect(sh(repo, "branch", "--list", "fresh")).toBe("");
  });

  it("refuses branch names that are options or invalid", async () => {
    await expect(createWorktree(repo, { path: join(root, "w3"), branch: "-D", from: "HEAD" })).rejects.toBeInstanceOf(GitError);
    await expect(createWorktree(repo, { path: join(root, "w3"), branch: "a..b", from: "HEAD" })).rejects.toBeInstanceOf(GitError);
  });

  it("does not run the post-checkout hook", async () => {
    const marker = join(root, "hook-ran");
    const hook = join(repo, ".git", "hooks", "post-checkout");
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(hook, 0o755);
    await createWorktree(repo, { path: join(root, "w4"), branch: "hooked", from: "HEAD" });
    expect(existsSync(marker)).toBe(false);
  });

  it("removes a worktree with uncommitted changes, keeps its branch, and is quiet when it is already gone", async () => {
    const wt = join(root, "w5");
    await createWorktree(repo, { path: wt, branch: "keep-me", from: "HEAD" });
    writeFileSync(join(wt, "dirty.txt"), "dirty\n");
    await removeWorktree(repo, wt);
    expect(existsSync(wt)).toBe(false);
    expect(sh(repo, "worktree", "list", "--porcelain")).not.toContain(wt);
    expect(sh(repo, "branch", "--list", "keep-me")).toContain("keep-me");
    await expect(removeWorktree(repo, wt)).resolves.toBeUndefined();
    await expect(removeWorktree(repo, join(root, "never-existed"))).resolves.toBeUndefined();
  });

  it("removes a locked worktree", async () => {
    const wt = join(root, "w6");
    await createWorktree(repo, { path: wt, branch: "locked", from: "HEAD" });
    sh(repo, "worktree", "lock", wt);
    await removeWorktree(repo, wt);
    expect(existsSync(wt)).toBe(false);
  });

  it("prunes a worktree whose directory was deleted by hand", async () => {
    const wt = join(root, "w7");
    await createWorktree(repo, { path: wt, branch: "gone", from: "HEAD" });
    rmSync(wt, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await removeWorktree(repo, wt);
    expect(sh(repo, "worktree", "list", "--porcelain")).not.toContain(wt);
  });

  it("throws when the path exists but is not a worktree", async () => {
    const dir = join(root, "plain-dir");
    mkdirSync(dir);
    await expect(removeWorktree(repo, dir)).rejects.toBeInstanceOf(GitError);
    expect(existsSync(dir)).toBe(true);
  });

  it("refuses to remove the main worktree", async () => {
    await expect(removeWorktree(repo, repo)).rejects.toThrow(/main worktree/);
    expect(existsSync(join(repo, "shared.txt"))).toBe(true);
  });

  it("returns the admin dir under <common>/worktrees, read once at creation", async () => {
    const wt = await createWorktree(repo, { path: join(root, "w8"), branch: "admin", from: base });
    expect(wt).toEqual({ path: join(root, "w8"), gitDir: join(repo, ".git", "worktrees", "w8") });
    expect(readFileSync(join(wt.gitDir, "gitdir"), "utf8").trim()).toBe(join(root, "w8", ".git"));
  });

  it("removes a worktree whose .git file was pointed elsewhere, without reading it", async () => {
    const wt = await createWorktree(repo, { path: join(root, "w9"), branch: "redirected", from: base });
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(wt.path, ".git"), `gitdir: ${elsewhere}\n`);
    await removeWorktree(repo, wt.path, { gitDir: wt.gitDir });
    expect(existsSync(wt.path)).toBe(false);
    expect(existsSync(wt.gitDir)).toBe(false);
    expect(existsSync(elsewhere)).toBe(true);
    expect(sh(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });

  it("refuses an admin dir outside <common>/worktrees", async () => {
    const wt = await createWorktree(repo, { path: join(root, "w10"), branch: "bad-admin", from: base });
    await expect(removeWorktree(repo, wt.path, { gitDir: join(repo, ".git") })).rejects.toThrow(/not a worktree admin dir/);
    expect(existsSync(join(repo, ".git", "HEAD"))).toBe(true);
  });
});

describe("addDetachedWorktree", () => {
  it("checks out a commit on no branch, so a commit there moves no branch", async () => {
    const wt = await addDetachedWorktree(repo, { path: join(root, "d1"), commit: base });
    expect(sh(wt.path, "rev-parse", "HEAD")).toBe(base);
    expect(() => sh(wt.path, "symbolic-ref", "-q", "HEAD")).toThrow();
    commitFile(wt.path, "new.txt", "n\n", "detached work");
    expect(sh(repo, "rev-parse", "main")).toBe(base);
  });

  it("takes only a full sha, never a branch name", async () => {
    await expect(addDetachedWorktree(repo, { path: join(root, "d2"), commit: "main" })).rejects.toBeInstanceOf(GitError);
  });
});

describe("restoreGitfile", () => {
  it("leaves an intact .git file alone and puts back a replaced file, directory or symlink", async () => {
    const wt = await createWorktree(repo, { path: join(root, "g1"), branch: "gitfile", from: base });
    const want = `gitdir: ${wt.gitDir}\n`;
    expect(await restoreGitfile(wt)).toBe(false);
    writeFileSync(join(wt.path, ".git"), "gitdir: g\n");
    expect(await restoreGitfile(wt)).toBe(true);
    expect(readFileSync(join(wt.path, ".git"), "utf8")).toBe(want);
    rmSync(join(wt.path, ".git"));
    mkdirSync(join(wt.path, ".git", "hooks"), { recursive: true });
    expect(await restoreGitfile(wt)).toBe(true);
    expect(readFileSync(join(wt.path, ".git"), "utf8")).toBe(want);
    rmSync(join(wt.path, ".git"));
    symlinkSync(join(repo, ".git"), join(wt.path, ".git"));
    expect(await restoreGitfile(wt)).toBe(true);
    expect(readFileSync(join(wt.path, ".git"), "utf8")).toBe(want);
    expect(existsSync(join(repo, ".git", "HEAD"))).toBe(true);
    expect(sh(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("gitfile");
  });
});

describe("createBranch", () => {
  it("creates a branch at a commit and refuses to overwrite one", async () => {
    commitFile(repo, "x.txt", "x\n", "x");
    await createBranch(repo, "longrun/r1/integration", base);
    expect(sh(repo, "rev-parse", "longrun/r1/integration")).toBe(base);
    await expect(createBranch(repo, "longrun/r1/integration", "HEAD")).rejects.toThrow(/already exists/);
    expect(sh(repo, "rev-parse", "longrun/r1/integration")).toBe(base);
  });

  it("refuses bad names and unknown commits", async () => {
    await expect(createBranch(repo, "--force", "HEAD")).rejects.toBeInstanceOf(GitError);
    await expect(createBranch(repo, "has space", "HEAD")).rejects.toBeInstanceOf(GitError);
    await expect(createBranch(repo, "ok", "no-such-commit")).rejects.toBeInstanceOf(GitError);
  });
});

describe("mergeCommits", () => {
  async function workerCommit(name: string, file: string, content: string, from = base): Promise<string> {
    const wt = await createWorktree(repo, { path: join(root, `wt-${name}`), branch: name, from });
    const sha = commitFile(wt.path, file, content, `${name} work`);
    await removeWorktree(repo, wt.path);
    return sha;
  }

  it("makes a two-parent merge commit as longrun and moves no ref", async () => {
    const parser = await workerCommit("parser", "parser.txt", "p\n");
    const cli = await workerCommit("cli", "cli.txt", "c\n");
    const first = await mergeCommits(repo, base, parser, "merge parser", base);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await mergeCommits(repo, first.commit, cli, "merge cli\n\nLongrun-Worker: cli\n", base);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(sh(repo, "rev-list", "--parents", "-n", "1", second.commit)).toBe(`${second.commit} ${first.commit} ${cli}`);
    expect(sh(repo, "log", "-1", "--format=%an <%ae>|%B", second.commit)).toBe("longrun <longrun@localhost>|merge cli\n\nLongrun-Worker: cli");
    expect(sh(repo, "show", `${second.commit}:parser.txt`)).toBe("p");
    expect(sh(repo, "show", `${second.commit}:cli.txt`)).toBe("c");
    expect(sh(repo, "rev-parse", "main")).toBe(base);
    expect(sh(repo, "rev-parse", "parser")).toBe(parser);
  });

  it("makes a merge commit even when a fast-forward was possible", async () => {
    const solo = await workerCommit("solo", "solo.txt", "s\n");
    const r = await mergeCommits(repo, base, solo, "merge solo", base);
    expect(r.ok && sh(repo, "rev-list", "--parents", "-n", "1", r.commit).split(" ")).toHaveLength(3);
  });

  it("returns the conflicting paths and creates nothing on a conflict", async () => {
    const a = await workerCommit("a", "shared.txt", "one\nA\nthree\n");
    const b = await workerCommit("b", "shared.txt", "one\nB\nthree\n");
    const merged = await mergeCommits(repo, base, a, "merge a", base);
    if (!merged.ok) throw new Error("expected a clean merge");
    expect(await mergeCommits(repo, merged.commit, b, "merge b", base)).toEqual({ ok: false, conflicts: ["shared.txt"] });
    expect(sh(repo, "status", "--porcelain")).toBe("");
  });

  it("reports a conflicting name with spaces and a newline exactly", async () => {
    const name = "odd name\nhere.txt";
    const x = await workerCommit("x", name, "x\n");
    const y = await workerCommit("y", name, "y\n");
    const merged = await mergeCommits(repo, base, x, "merge x", base);
    if (!merged.ok) throw new Error("expected a clean merge");
    expect(await mergeCommits(repo, merged.commit, y, "merge y", base)).toEqual({ ok: false, conflicts: [name] });
  });

  it("merges with the pinned base, whatever extra parents the worker commit has", async () => {
    // main moves on past base and drops shared.txt; a worker commit made from base lists main's tip as an
    // extra parent. Unpinned, the merge base would be main's tip and the merge would undo the deletion.
    sh(repo, "rm", "-q", "shared.txt");
    sh(repo, "commit", "-q", "-m", "release drops shared.txt");
    const release = sh(repo, "rev-parse", "HEAD");
    const wt = await createWorktree(repo, { path: join(root, "wt-extra"), branch: "extra", from: base });
    writeFileSync(join(wt.path, "owned.txt"), "o\n");
    sh(wt.path, "add", "-A");
    const extra = sh(wt.path, "commit-tree", sh(wt.path, "write-tree"), "-p", base, "-p", release, "-m", "extra parent");
    await removeWorktree(repo, wt.path);
    const unpinned = sh(repo, "merge-tree", "--write-tree", release, extra);
    expect(sh(repo, "ls-tree", "--name-only", unpinned)).toContain("shared.txt");
    const pinned = await mergeCommits(repo, release, extra, "merge extra", base);
    if (!pinned.ok) throw new Error("expected a clean merge");
    expect(sh(repo, "ls-tree", "--name-only", pinned.commit)).toBe("owned.txt");
    expect(pinned.tree).toBe(sh(repo, "rev-parse", `${pinned.commit}^{tree}`));
  });

  it("never moves a file the merged side did not touch: directory rename detection is off", async () => {
    // theirs moves lib/ to lib2/; ours (another worker) added lib/new. With rename detection on directories,
    // git would move lib/new too, a change to a path the merged worker never touched.
    mkdirSync(join(repo, "lib"));
    commitFile(repo, "lib/a", "a\n", "lib");
    const start = sh(repo, "rev-parse", "HEAD");
    const wt = await createWorktree(repo, { path: join(root, "wt-mv"), branch: "mv", from: start });
    sh(wt.path, "mv", "lib", "lib2");
    sh(wt.path, "commit", "-q", "-m", "move");
    const theirs = sh(wt.path, "rev-parse", "HEAD");
    await removeWorktree(repo, wt.path);
    const ours = commitFile(repo, "lib/new", "n\n", "add lib/new");
    const merged = await mergeCommits(repo, ours, theirs, "merge mv", start);
    if (!merged.ok) throw new Error("expected a clean merge");
    expect(sh(repo, "ls-tree", "-r", "--name-only", merged.commit).split("\n")).toEqual(["lib/new", "lib2/a", "shared.txt"]);
  });

  it("takes only full shas and throws on failures that are not conflicts", async () => {
    await expect(mergeCommits(repo, base, "no-such-branch", "m", base)).rejects.toBeInstanceOf(GitError);
    await expect(mergeCommits(repo, base, "--abort", "m", base)).rejects.toBeInstanceOf(GitError);
    await expect(mergeCommits(repo, base, "f".repeat(40), "m", base)).rejects.toBeInstanceOf(GitError);
    await expect(mergeCommits(repo, base, base, "m", "HEAD")).rejects.toBeInstanceOf(GitError);
  });
});

describe("concurrent worktree changes", () => {
  it("creates and removes many worktrees at once without git tripping over itself", async () => {
    // Without the per-repo queue this failed 3 times in 5 here ("failed to read .git/worktrees/<x>/commondir").
    const names = Array.from({ length: 32 }, (_, i) => `w${i}`);
    await Promise.all(names.map((n) => createWorktree(repo, { path: join(root, n), branch: `longrun/r1/${n}`, from: base })));
    for (const n of names) expect(sh(join(root, n), "rev-parse", "HEAD")).toBe(base);
    await Promise.all(names.map((n) => removeWorktree(repo, join(root, n))));
    expect(sh(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });

  it("keeps the queue moving after a failed change", async () => {
    await createWorktree(repo, { path: join(root, "a"), branch: "dup", from: base });
    const results = await Promise.allSettled([
      createWorktree(repo, { path: join(root, "b"), branch: "dup", from: base }),
      createWorktree(repo, { path: join(root, "c"), branch: "fresh", from: base }),
    ]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
  });
});

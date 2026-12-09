import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitError } from "../../src/core/git.ts";
import { createBranch, createWorktree, ensureExcluded, mergeBranch, removeWorktree } from "../../src/core/worktree.ts";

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
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("ensureExcluded", () => {
  const excludeFile = () => join(repo, ".git", "info", "exclude");

  it("creates info/exclude when it is missing, once", async () => {
    rmSync(join(repo, ".git", "info"), { recursive: true, force: true });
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
    rmSync(wt, { recursive: true, force: true });
    await removeWorktree(repo, wt);
    expect(sh(repo, "worktree", "list", "--porcelain")).not.toContain(wt);
  });

  it("throws when the path exists but is not a worktree", async () => {
    const dir = join(root, "plain-dir");
    mkdirSync(dir);
    await expect(removeWorktree(repo, dir)).rejects.toBeInstanceOf(GitError);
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

describe("mergeBranch", () => {
  let integration: string;

  beforeEach(async () => {
    await createBranch(repo, "integration", base);
    integration = join(root, "integration");
    sh(repo, "worktree", "add", "-q", integration, "integration");
  });

  async function workerBranch(name: string, file: string, content: string): Promise<void> {
    const wt = join(root, `wt-${name}`);
    await createWorktree(repo, { path: wt, branch: name, from: base });
    commitFile(wt, file, content, `${name} work`);
    await removeWorktree(repo, wt);
  }

  it("merges cleanly with a --no-ff merge commit made by longrun", async () => {
    await workerBranch("parser", "parser.txt", "p\n");
    await workerBranch("cli", "cli.txt", "c\n");
    const first = await mergeBranch(integration, "parser", "merge parser");
    const second = await mergeBranch(integration, "cli", "merge cli");
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.commit).toBe(sh(integration, "rev-parse", "HEAD"));
    expect(sh(integration, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
    expect(sh(integration, "log", "-1", "--format=%an <%ae>|%s")).toBe("longrun <longrun@localhost>|merge cli");
    expect(readFileSync(join(integration, "parser.txt"), "utf8")).toBe("p\n");
    expect(readFileSync(join(integration, "cli.txt"), "utf8")).toBe("c\n");
  });

  it("makes a merge commit even when a fast-forward was possible", async () => {
    await workerBranch("solo", "solo.txt", "s\n");
    const r = await mergeBranch(integration, "solo", "merge solo");
    expect(r.ok).toBe(true);
    expect(sh(integration, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
  });

  it("aborts a conflicting merge and returns the conflicting paths", async () => {
    await workerBranch("a", "shared.txt", "one\nA\nthree\n");
    await workerBranch("b", "shared.txt", "one\nB\nthree\n");
    expect((await mergeBranch(integration, "a", "merge a")).ok).toBe(true);
    const before = sh(integration, "rev-parse", "HEAD");
    const r = await mergeBranch(integration, "b", "merge b");
    expect(r).toEqual({ ok: false, conflicts: ["shared.txt"] });
    expect(sh(integration, "rev-parse", "HEAD")).toBe(before);
    expect(sh(integration, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(integration, "shared.txt"), "utf8")).toBe("one\nA\nthree\n");
  });

  it("reports a conflicting name with spaces and a newline exactly", async () => {
    const name = "odd name\nhere.txt";
    await workerBranch("x", name, "x\n");
    await workerBranch("y", name, "y\n");
    await mergeBranch(integration, "x", "merge x");
    expect(await mergeBranch(integration, "y", "merge y")).toEqual({ ok: false, conflicts: [name] });
  });

  it("throws on failures that are not conflicts", async () => {
    await expect(mergeBranch(integration, "no-such-branch", "m")).rejects.toBeInstanceOf(GitError);
    await expect(mergeBranch(integration, "--abort", "m")).rejects.toBeInstanceOf(GitError);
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

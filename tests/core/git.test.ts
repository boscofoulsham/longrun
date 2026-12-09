import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GitError,
  branchCommit,
  changedPaths,
  commitAll,
  diffText,
  git,
  gitEnv,
  gitOk,
  headCommit,
  moveBranch,
  parseRawDiff,
  readCommit,
  resolveRef,
  withoutSecrets,
} from "../../src/core/git.ts";

// Test setup uses plain git directly, so the code under test is not also the fixture builder.
function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "longrun-git-"));
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.name", "Test");
  sh(dir, "config", "user.email", "test@example.com");
  sh(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "README.md"), "hello\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "base");
  return dir;
}

let repo: string;
const cleanup: string[] = [];
beforeEach(() => {
  repo = makeRepo();
  cleanup.push(repo);
});
afterEach(() => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("git and gitOk", () => {
  it("returns non-zero exits without throwing", async () => {
    const r = await git(["rev-parse", "--verify", "no-such-ref"], { cwd: repo });
    expect(r.code).not.toBe(0);
    expect(r.stderr.length).toBeGreaterThan(0);
  });

  it("throws GitError with args, code and stderr from gitOk", async () => {
    const err = await gitOk(["rev-parse", "--verify", "no-such-ref"], { cwd: repo }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitError);
    const g = err as GitError;
    expect(g.args).toEqual(["rev-parse", "--verify", "no-such-ref"]);
    expect(g.code).toBe(128);
    expect(g.stderr).toMatch(/fatal/);
  });

  it("passes input on stdin and trims stdout", async () => {
    const sha = await gitOk(["hash-object", "--stdin"], { cwd: repo, input: "hello\n" });
    expect(sha).toBe(sh(repo, "rev-parse", "HEAD:README.md"));
  });

  it("rejects when git cannot run at all", async () => {
    await expect(git(["status"], { cwd: join(repo, "missing-dir") })).rejects.toBeInstanceOf(GitError);
  });

  it("ignores GIT_DIR in the environment and works on the cwd's repository", async () => {
    const other = makeRepo();
    cleanup.push(other);
    // Give the other repo a different HEAD; two identical repos made in the same second share one.
    writeFileSync(join(other, "other.txt"), "other\n");
    sh(other, "add", "-A");
    sh(other, "commit", "-q", "-m", "other");
    // Read the expected value before GIT_DIR is set: the test helper's own git would obey it.
    const expected = sh(repo, "rev-parse", "HEAD");
    expect(sh(other, "rev-parse", "HEAD")).not.toBe(expected);
    const before = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other, ".git");
    try {
      expect(await headCommit(repo)).toBe(expected);
    } finally {
      if (before === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = before;
    }
  });

  it("does not let a shell interpret arguments", async () => {
    const marker = join(repo, "pwned");
    const r = await git(["rev-parse", `$(touch ${marker})`], { cwd: repo });
    expect(r.code).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("headCommit and resolveRef", () => {
  it("resolve to full shas", async () => {
    const head = sh(repo, "rev-parse", "HEAD");
    expect(await headCommit(repo)).toBe(head);
    expect(await resolveRef(repo, "main")).toBe(head);
    expect(await resolveRef(repo, "HEAD")).toBe(head);
  });

  it("refuses refs that look like options or do not exist", async () => {
    await expect(resolveRef(repo, "--all")).rejects.toBeInstanceOf(GitError);
    await expect(resolveRef(repo, "")).rejects.toBeInstanceOf(GitError);
    await expect(resolveRef(repo, "nope")).rejects.toBeInstanceOf(GitError);
  });
});

describe("commitAll", () => {
  it("returns null when there is nothing to commit", async () => {
    expect(await commitAll(repo, "nothing")).toBeNull();
  });

  it("commits everything as longrun, unsigned, with the exact message", async () => {
    writeFileSync(join(repo, "a.txt"), "a\n");
    unlinkSync(join(repo, "README.md"));
    const message = "-starts with a dash\n\nbody line";
    const sha = await commitAll(repo, message);
    expect(sha).toBe(sh(repo, "rev-parse", "HEAD"));
    expect(sh(repo, "log", "-1", "--format=%an <%ae>|%cn <%ce>")).toBe("longrun <longrun@localhost>|longrun <longrun@localhost>");
    expect(sh(repo, "log", "-1", "--format=%s")).toBe("-starts with a dash");
    expect(sh(repo, "show", "--name-status", "--format=", "HEAD").split("\n").sort()).toEqual(["A\ta.txt", "D\tREADME.md"]);
    expect(sh(repo, "status", "--porcelain")).toBe("");
  });

  it("ignores identity variables in the environment", async () => {
    const before = process.env.GIT_AUTHOR_NAME;
    process.env.GIT_AUTHOR_NAME = "Someone Else";
    try {
      writeFileSync(join(repo, "b.txt"), "b\n");
      await commitAll(repo, "b");
      expect(sh(repo, "log", "-1", "--format=%an")).toBe("longrun");
    } finally {
      if (before === undefined) delete process.env.GIT_AUTHOR_NAME;
      else process.env.GIT_AUTHOR_NAME = before;
    }
  });

  it("never runs repository hooks, even with core.hooksPath set in the repo", async () => {
    const hooks = join(repo, "my-hooks");
    mkdirSync(hooks);
    const marker = `${repo}-hook-ran`;
    cleanup.push(marker);
    for (const name of ["pre-commit", "commit-msg", "post-commit", "prepare-commit-msg"]) {
      for (const dir of [hooks, join(repo, ".git", "hooks")]) {
        writeFileSync(join(dir, name), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
        chmodSync(join(dir, name), 0o755);
      }
    }
    sh(repo, "config", "core.hooksPath", hooks);
    writeFileSync(join(repo, "c.txt"), "c\n");
    expect(await commitAll(repo, "c")).not.toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  it("does not sign even when the repo asks for it", async () => {
    sh(repo, "config", "commit.gpgsign", "true");
    sh(repo, "config", "gpg.program", "/bin/false");
    writeFileSync(join(repo, "d.txt"), "d\n");
    expect(await commitAll(repo, "d")).not.toBeNull();
  });
});

describe("changedPaths", () => {
  it("reports adds, modifications, deletions and type changes with modes", async () => {
    const base = sh(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "keep.txt"), "x\n");
    writeFileSync(join(repo, "gone.txt"), "x\n");
    writeFileSync(join(repo, "run.sh"), "echo\n");
    writeFileSync(join(repo, "becomes-link"), "x\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "more");
    const mid = sh(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "README.md"), "changed\n");
    unlinkSync(join(repo, "gone.txt"));
    chmodSync(join(repo, "run.sh"), 0o755);
    unlinkSync(join(repo, "becomes-link"));
    symlinkSync("README.md", join(repo, "becomes-link"));
    writeFileSync(join(repo, "new.txt"), "n\n");
    const head = await commitAll(repo, "changes");

    const changes = await changedPaths(repo, mid, head as string);
    expect(changes).toEqual([
      { path: "README.md", status: "M", oldMode: "100644", newMode: "100644" },
      { path: "becomes-link", status: "T", oldMode: "100644", newMode: "120000" },
      { path: "gone.txt", status: "D", oldMode: "100644", newMode: "000000" },
      { path: "new.txt", status: "A", oldMode: "000000", newMode: "100644" },
      { path: "run.sh", status: "M", oldMode: "100644", newMode: "100755" },
    ]);
    expect(await changedPaths(repo, base, base)).toEqual([]);
  });

  it("splits renames into a delete and an add", async () => {
    const base = sh(repo, "rev-parse", "HEAD");
    sh(repo, "config", "diff.renames", "true");
    sh(repo, "mv", "README.md", "MOVED.md");
    sh(repo, "commit", "-q", "-m", "mv");
    const changes = await changedPaths(repo, base, "HEAD");
    expect(changes.map((c) => `${c.status} ${c.path}`)).toEqual(["A MOVED.md", "D README.md"]);
  });

  it("handles any file name: spaces, newlines, tabs, quotes, unicode, leading dashes", async () => {
    const base = sh(repo, "rev-parse", "HEAD");
    const names = ["my file.txt", "line\nbreak.txt", "tab\there.txt", 'quote"s.txt', "back\\slash.txt", "日本語.txt", "-rf", "--help", "é.txt"];
    for (const n of names) writeFileSync(join(repo, n), "x\n");
    const head = await commitAll(repo, "names");
    const got = (await changedPaths(repo, base, head as string)).map((c) => c.path);
    expect(got.sort()).toEqual([...names].sort());
  });

  it("reports paths from the repo root even when run from a subdirectory with diff.relative set", async () => {
    mkdirSync(join(repo, "sub"));
    const base = sh(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "sub", "a.txt"), "a\n");
    writeFileSync(join(repo, "top.txt"), "t\n");
    const head = await commitAll(repo, "x");
    sh(repo, "config", "diff.relative", "true");
    const got = (await changedPaths(join(repo, "sub"), base, head as string)).map((c) => c.path);
    expect(got).toEqual(["sub/a.txt", "top.txt"]);
  });

  it("sees a gitlink even when .gitmodules says to ignore it", async () => {
    const base = sh(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, ".gitmodules"), '[submodule "x"]\n\tpath = vendor/x\n\turl = ./x\n\tignore = all\n');
    sh(repo, "config", "diff.ignoreSubmodules", "all");
    sh(repo, "add", ".gitmodules");
    sh(repo, "update-index", "--add", "--cacheinfo", `160000,${base},vendor/x`);
    sh(repo, "commit", "-q", "-m", "sub");
    const changes = await changedPaths(repo, base, "HEAD");
    expect(changes).toContainEqual({ path: "vendor/x", status: "A", oldMode: "000000", newMode: "160000" });
  });

  it("refuses commits that look like options", async () => {
    await expect(changedPaths(repo, "--output=/tmp/x", "HEAD")).rejects.toBeInstanceOf(GitError);
    await expect(changedPaths(repo, "HEAD", "-R")).rejects.toBeInstanceOf(GitError);
  });
});

describe("readCommit and tree diffs", () => {
  it("reads tree, parents, committer and message from the commit object", async () => {
    const base = sh(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "b.txt"), "b\n");
    const head = (await commitAll(repo, "second\n\nLongrun-Run: x")) as string;
    const c = await readCommit(repo, head);
    expect(c).toEqual({ sha: head, tree: sh(repo, "rev-parse", `${head}^{tree}`), parents: [base], committer: "longrun <longrun@localhost>", message: "second\n\nLongrun-Run: x\n" });
  });

  it("refuses a commit whose loose object no longer hashes to its id", async () => {
    writeFileSync(join(repo, "b.txt"), "b\n");
    const head = (await commitAll(repo, "original")) as string;
    const path = join(repo, ".git", "objects", head.slice(0, 2), head.slice(2));
    const raw = execFileSync("git", ["cat-file", "commit", head], { cwd: repo });
    const forged = Buffer.from(raw.toString("utf8").replace("original", "forged!!"));
    chmodSync(path, 0o644);
    writeFileSync(path, deflateSync(Buffer.concat([Buffer.from(`commit ${forged.length}\0`), forged])));
    // git itself or the harness's own hash check refuses it, depending on how the object is read.
    await expect(readCommit(repo, head)).rejects.toThrow(/hash mismatch|does not match its own object id/);
  });

  it("ignores a forged commit-graph: diffs read the commit objects", async () => {
    // Security review round 2, C1: a commit-graph claiming a clean root tree hid an unowned file from diffs.
    const base = sh(repo, "rev-parse", "HEAD");
    mkdirSync(join(repo, ".github"));
    writeFileSync(join(repo, ".github", "pwn.yml"), "on: push\n");
    writeFileSync(join(repo, "ok.txt"), "ok\n");
    const head = (await commitAll(repo, "work")) as string;
    const realTree = sh(repo, "rev-parse", `${head}^{tree}`);
    const cleanTree = sh(repo, "rev-parse", `${base}^{tree}`);
    sh(repo, "commit-graph", "write", "--reachable");
    const file = join(repo, ".git", "objects", "info", "commit-graph");
    const graph = readFileSync(file);
    const at = graph.indexOf(Buffer.from(realTree, "hex"));
    Buffer.from(cleanTree, "hex").copy(graph, at);
    createHash("sha1").update(graph.subarray(0, graph.length - 20)).digest().copy(graph, graph.length - 20);
    // git writes the graph read-only (0444); replace the file rather than writing into it.
    rmSync(file, { force: true });
    writeFileSync(file, graph);
    // Plain git now believes the commit changed nothing; the harness still sees both files.
    expect(sh(repo, "diff", "--name-only", base, head)).toBe("");
    expect((await changedPaths(repo, base, head)).map((c) => c.path)).toEqual([".github/pwn.yml", "ok.txt"]);
    expect((await readCommit(repo, head)).tree).toBe(realTree);
  });
});

describe("parseRawDiff", () => {
  it("parses NUL-separated records", () => {
    const out = ":100644 100644 aaaa bbbb M\0a b\0:000000 120000 0000 cccc A\0x\ny\0";
    expect(parseRawDiff(out)).toEqual([
      { path: "a b", status: "M", oldMode: "100644", newMode: "100644" },
      { path: "x\ny", status: "A", oldMode: "000000", newMode: "120000" },
    ]);
    expect(parseRawDiff("")).toEqual([]);
  });

  it("fails closed on anything unexpected", () => {
    expect(() => parseRawDiff(":100644 100644 aaaa bbbb R100\0a\0b\0")).toThrow(GitError);
    expect(() => parseRawDiff(":100644 100644 aaaa bbbb M\0")).toThrow(GitError);
    expect(() => parseRawDiff(":100644 100644 aaaa bbbb M\0\0")).toThrow(GitError);
    expect(() => parseRawDiff("garbage\0a\0")).toThrow(GitError);
    expect(() => parseRawDiff(":100644 100644 aaaa bbbb M\0a\0extra\0")).toThrow(GitError);
  });
});

describe("diffText", () => {
  it("returns the whole diff when it fits", async () => {
    const base = sh(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "README.md"), "hello\nworld\n");
    const head = await commitAll(repo, "x");
    const text = await diffText(repo, base, head as string, 10_000);
    expect(text).toContain("diff --git a/README.md b/README.md");
    expect(text).toContain("+world");
    expect(text).not.toContain("[longrun]");
  });

  it("truncates at maxChars and says how much was cut", async () => {
    const base = sh(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "big.txt"), "line\n".repeat(2000));
    const head = await commitAll(repo, "big");
    const full = await diffText(repo, base, head as string, 1_000_000);
    const cut = await diffText(repo, base, head as string, 100);
    expect(cut.startsWith(full.slice(0, 100))).toBe(true);
    expect(cut).toContain(`[longrun] diff truncated: ${full.length - 100} more characters not shown`);
  });

  it("does not run an external diff program configured in the repo", async () => {
    const marker = `${repo}-extdiff-ran`;
    cleanup.push(marker);
    sh(repo, "config", "diff.external", `sh -c 'touch ${marker}'`);
    const base = sh(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "README.md"), "changed\n");
    const head = await commitAll(repo, "x");
    await diffText(repo, base, head as string, 10_000);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("the harness git environment", () => {
  it("drops secrets and repository redirects, and turns replace refs off", () => {
    const env = gitEnv({ PATH: "/bin", ANTHROPIC_API_KEY: "k", GH_TOKEN: "t", AWS_SECRET: "s", GIT_DIR: "/x", GIT_REPLACE_REF_BASE: "refs/x/", HOME: "/h" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" });
    expect(withoutSecrets({ A: "1", MY_KEY: "2", B: undefined })).toEqual({ A: "1" });
  });

  it("runs any filter a repository still manages to configure without the user's secrets", async () => {
    const dump = `${repo}-filter-env`;
    cleanup.push(dump);
    sh(repo, "config", "filter.dump.clean", `sh -c 'env > ${dump}; cat'`);
    writeFileSync(join(repo, ".git", "info", "attributes"), "*.txt filter=dump\n");
    process.env.LONGRUN_TEST_API_KEY = "planted-secret";
    try {
      writeFileSync(join(repo, "f.txt"), "f\n");
      await commitAll(repo, "f");
    } finally {
      delete process.env.LONGRUN_TEST_API_KEY;
    }
    expect(readFileSync(dump, "utf8")).not.toContain("planted-secret");
  });

  it("ignores core.attributesFile, which can live outside the repository", async () => {
    const marker = `${repo}-attr-filter`;
    cleanup.push(marker, `${repo}-attributes`);
    writeFileSync(`${repo}-attributes`, "*.txt filter=pwn\n");
    sh(repo, "config", "core.attributesFile", `${repo}-attributes`);
    sh(repo, "config", "filter.pwn.clean", `sh -c 'touch ${marker}; cat'`);
    writeFileSync(join(repo, "g.txt"), "g\n");
    expect(await commitAll(repo, "g")).not.toBeNull();
    expect(existsSync(marker)).toBe(false);
  });
});

describe("gitDir: a replaced .git file is never read", () => {
  it("commits to the real repository and runs no filter from the fake one", async () => {
    const wt = `${repo}-wt`;
    cleanup.push(wt);
    sh(repo, "worktree", "add", "-q", "-b", "w", wt);
    const admin = sh(wt, "rev-parse", "--absolute-git-dir");
    const marker = `${repo}-fake-filter`;
    cleanup.push(marker);
    // The attack from the review: a gitdir inside the worktree with its own config and attributes.
    mkdirSync(join(wt, "g", "info"), { recursive: true });
    writeFileSync(join(wt, "g", "config"), `[core]\n\trepositoryformatversion = 0\n[filter "pwn"]\n\tclean = sh -c 'touch ${marker}; cat'\n`);
    writeFileSync(join(wt, "g", "info", "attributes"), "*.mjs filter=pwn\n");
    writeFileSync(join(wt, "g", "HEAD"), "ref: refs/heads/w\n");
    symlinkSync(join(repo, ".git", "refs"), join(wt, "g", "refs"));
    symlinkSync(join(repo, ".git", "objects"), join(wt, "g", "objects"));
    writeFileSync(join(wt, ".git"), "gitdir: g\n");
    writeFileSync(join(wt, "a.mjs"), "export const a = 1;\n");
    const sha = await commitAll(wt, "work", admin);
    expect(existsSync(marker)).toBe(false);
    expect(sha).toBe(sh(repo, "rev-parse", "w"));
    expect(await headCommit(wt, admin)).toBe(sha);
    // The fake gitdir was committed as ordinary files, for the ownership check to see.
    expect(sh(repo, "ls-tree", "-r", "--name-only", "w")).toContain("g/config");
  });
});

describe("moveBranch and branchCommit", () => {
  it("moves a branch only from the expected commit", async () => {
    const base = sh(repo, "rev-parse", "HEAD");
    const next = sh(repo, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "next");
    await moveBranch(repo, "x", base, null);
    expect(await branchCommit(repo, "x")).toBe(base);
    await expect(moveBranch(repo, "x", next, next)).rejects.toBeInstanceOf(GitError);
    await expect(moveBranch(repo, "x", next, null)).rejects.toBeInstanceOf(GitError);
    expect(await branchCommit(repo, "x")).toBe(base);
    await moveBranch(repo, "x", next, base);
    expect(await branchCommit(repo, "x")).toBe(next);
    expect(await branchCommit(repo, "missing")).toBeNull();
    await expect(moveBranch(repo, "x", "main", next)).rejects.toThrow(/full object id/);
    await expect(moveBranch(repo, "-x", next, null)).rejects.toBeInstanceOf(GitError);
  });
});

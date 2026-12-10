// The verified tree walk, git fsck, filter switching and the filter-free worktree capture.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { worktreeTree } from "../../src/core/capture.ts";
import { ObjectIntegrityError, ObjectReader, changedTreePaths, filterOverrides, gitOkNoFilters, treePaths, verifyObjectStore } from "../../src/core/git.ts";
import type { ChangedPath } from "../../src/core/git.ts";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const shIn = (cwd: string, input: string, ...args: string[]) => execFileSync("git", args, { cwd, input, encoding: "utf8" }).trim();

let repo: string;
const cleanup: string[] = [];

function init(dir: string, ...extra: string[]): void {
  sh(dir, "init", "-q", "-b", "main", ...extra);
  sh(dir, "config", "user.name", "Test");
  sh(dir, "config", "user.email", "test@example.com");
  sh(dir, "config", "commit.gpgsign", "false");
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "longrun-objects-"));
  init(repo);
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  for (const p of cleanup.splice(0)) rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function write(path: string, content: string, mode?: number): void {
  mkdirSync(join(repo, path, ".."), { recursive: true });
  writeFileSync(join(repo, path), content);
  if (mode !== undefined) chmodSync(join(repo, path), mode);
}

function snapshot(): string {
  sh(repo, "add", "-A");
  return sh(repo, "write-tree");
}

/** git diff-tree -r --raw -z --no-renames, parsed: the reference the in-process walk must match. */
function diffTree(a: string, b: string): ChangedPath[] {
  const fields = sh(repo, "diff-tree", "-r", "--raw", "-z", "--no-renames", a, b).split("\0").filter((f, i, all) => !(f === "" && i === all.length - 1));
  const out: ChangedPath[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) \S+ \S+ ([AMDT])$/.exec(fields[i] as string);
    if (!m) throw new Error(`unexpected ${fields[i]}`);
    out.push({ path: fields[i + 1] as string, status: m[3] as ChangedPath["status"], oldMode: m[1] as string, newMode: m[2] as string });
  }
  return out;
}

function objectFile(oid: string): string {
  return join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2));
}

function replaceObject(oid: string, bytes: Buffer): void {
  rmSync(objectFile(oid), { force: true });
  writeFileSync(objectFile(oid), bytes);
}

describe("changedTreePaths: the verified walk", () => {
  it("reports exactly what git diff-tree -r --no-renames reports", async () => {
    write("a.txt", "a\n");
    write("x", "file that becomes a directory\n");
    write("dir/keep.txt", "keep\n");
    write("dir/sub/deep.txt", "deep\n");
    write("exec.sh", "#!/bin/sh\n", 0o644);
    write("link-target.txt", "t\n");
    write("gone/one.txt", "1\n");
    write("x.c", "c\n");
    write("ünï cödé.txt", "unicode\n");
    write("name with\nnewline", "n\n");
    symlinkSync("link-target.txt", join(repo, "will-be-file"));
    const before = snapshot();
    rmSync(join(repo, "x"));
    write("x/inside.txt", "now a directory\n");
    write("dir/sub/deep.txt", "changed\n");
    write("dir/new.txt", "new\n");
    chmodSync(join(repo, "exec.sh"), 0o755);
    rmSync(join(repo, "gone"), { recursive: true });
    rmSync(join(repo, "will-be-file"));
    write("will-be-file", "now a regular file\n");
    symlinkSync("a.txt", join(repo, "new-link"));
    write("ünï cödé.txt", "unicode changed\n");
    const after = snapshot();
    const ours = await changedTreePaths(repo, before, after);
    expect(ours).toEqual(diffTree(before, after));
    expect(await changedTreePaths(repo, after, before)).toEqual(diffTree(after, before));
    expect(new Set(ours.map((c) => c.status))).toEqual(new Set(["A", "D", "M", "T"]));
    expect(await changedTreePaths(repo, before, before)).toEqual([]);
  });

  it("refuses a subtree whose object was overwritten, even though both sides then read the same", async () => {
    write("app/main.js", "ok\n");
    write("lib/util.js", "honest\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "base");
    const base = sh(repo, "rev-parse", "HEAD^{tree}");
    const lib = sh(repo, "rev-parse", "HEAD:lib");
    write("lib/util.js", "BACKDOOR\n");
    write("app/main.js", "changed\n");
    const work = snapshot();
    const backdooredLib = sh(repo, "rev-parse", `${work}:lib`);
    replaceObject(lib, readFileSync(objectFile(backdooredLib)));
    // git itself is fooled: its diff sees only the owned change.
    expect(diffTree(base, work).map((c) => c.path)).toEqual(["app/main.js"]);
    await expect(changedTreePaths(repo, base, work)).rejects.toThrow(ObjectIntegrityError);
    await expect(changedTreePaths(repo, base, work)).rejects.toThrow(new RegExp(`object ${lib} does not match its own id \\(its tree content hashes to ${backdooredLib}\\)`));
    await expect(treePaths(repo, base)).rejects.toThrow(ObjectIntegrityError);
  });

  it("refuses malformed trees: duplicate names, a slash in a name, a blob where a tree should be", async () => {
    const blob = shIn(repo, "x\n", "hash-object", "-w", "--stdin");
    const raw = (entries: [string, string][]) =>
      Buffer.concat(entries.map(([mode, name]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(blob, "hex")])));
    const literally = (body: Buffer) => execFileSync("git", ["hash-object", "-t", "tree", "-w", "--literally", "--stdin"], { cwd: repo, input: body, encoding: "utf8" }).trim();
    const empty = sh(repo, "hash-object", "-t", "tree", "-w", "/dev/null");
    const dup = literally(raw([["100644", "a"], ["100644", "a"]]));
    const slash = literally(raw([["100644", "a/b"]]));
    await expect(changedTreePaths(repo, empty, dup)).rejects.toThrow(/duplicate entry "a"/);
    await expect(changedTreePaths(repo, empty, slash)).rejects.toThrow(/entry name "a\/b"/);
    await expect(changedTreePaths(repo, empty, blob)).rejects.toThrow(/is a blob where a tree was expected/);
    await expect(changedTreePaths(repo, empty, "1".repeat(40))).rejects.toThrow(/is missing from the object store/);
  });

  it("works in a sha256 repository", async () => {
    const dir = mkdtempSync(join(tmpdir(), "longrun-sha256-"));
    cleanup.push(dir);
    init(dir, "--object-format=sha256");
    writeFileSync(join(dir, "a.txt"), "a\n");
    sh(dir, "add", "-A");
    const before = sh(dir, "write-tree");
    writeFileSync(join(dir, "b.txt"), "b\n");
    sh(dir, "add", "-A");
    const after = sh(dir, "write-tree");
    expect(after).toHaveLength(64);
    expect(await changedTreePaths(dir, before, after)).toEqual([{ path: "b.txt", status: "A", oldMode: "000000", newMode: "100644" }]);
    const reader = await ObjectReader.open(dir);
    try {
      expect(reader.algorithm).toBe("sha256");
    } finally {
      reader.close();
    }
  });
});

describe("verifyObjectStore", () => {
  it("is clean on an ordinary repository and reports a forged loose object", async () => {
    write("lib/util.js", "honest\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "base");
    expect(await verifyObjectStore(repo)).toEqual([]);
    const lib = sh(repo, "rev-parse", "HEAD:lib");
    const other = shIn(repo, `100644 blob ${shIn(repo, "bad\n", "hash-object", "-w", "--stdin")}\tutil.js\n`, "mktree");
    replaceObject(lib, readFileSync(objectFile(other)));
    const problems = await verifyObjectStore(repo);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/git fsck found problems in the object store .*mismatch/);
    // fsck severity settings cannot hide it.
    sh(repo, "config", "fsck.badObjectSha1", "ignore");
    expect(await verifyObjectStore(repo)).toHaveLength(1);
  });
});

describe("filters", () => {
  it("lists every configured filter and switches them off for worktree writes", async () => {
    const marker = `${repo}-smudge-ran`;
    cleanup.push(marker);
    write(".gitattributes", "*.txt filter=x\n");
    write("a.txt", "a\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "base");
    sh(repo, "config", "filter.x.smudge", `sh -c 'touch ${marker}; cat'`);
    sh(repo, "config", "filter.x.clean", `sh -c 'touch ${marker}; cat'`);
    sh(repo, "config", "filter.y.process", "never-run");
    expect(await filterOverrides({ cwd: repo })).toEqual(expect.arrayContaining(["-c", "filter.x.smudge=", "-c", "filter.x.clean=", "-c", "filter.y.process=", "-c", "filter.x.required=false"]));
    rmSync(join(repo, "a.txt"));
    await gitOkNoFilters(["checkout", "--quiet", "--", "a.txt"], { cwd: repo });
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a\n");
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a filter name -c cannot address", async () => {
    sh(repo, "config", "filter.a=b.clean", "x");
    await expect(filterOverrides({ cwd: repo })).rejects.toThrow(/cannot switch off/);
  });
});

describe("worktreeTree: the filter-free capture", () => {
  let wt: string;
  let admin: string;
  let base: string;

  function setUpWorktree(): void {
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "base");
    base = sh(repo, "rev-parse", "HEAD^{tree}");
    wt = `${repo}-wt`;
    cleanup.push(wt);
    sh(repo, "worktree", "add", "-q", "-b", "w", wt);
    admin = sh(wt, "rev-parse", "--absolute-git-dir");
  }

  /** What `git add -A` makes of the worktree, in a throwaway index so the worktree's own is untouched. */
  function addAll(): string {
    const index = join(admin, "reference-index");
    const env = { ...process.env, GIT_INDEX_FILE: index };
    execFileSync("git", ["read-tree", "HEAD"], { cwd: wt, env });
    execFileSync("git", ["add", "-A"], { cwd: wt, env });
    const tree = execFileSync("git", ["write-tree"], { cwd: wt, env, encoding: "utf8" }).trim();
    rmSync(index, { force: true });
    return tree;
  }

  it("gives the same tree as git add -A for an ordinary worktree", async () => {
    write(".gitignore", "node_modules/\n*.log\nbuild\ndist/\n");
    write("src/a.ts", "a\n");
    write("dist/bundle.js", "tracked although ignored\n");
    sh(repo, "add", "-f", "dist/bundle.js");
    write("bin/run.sh", "#!/bin/sh\n", 0o755);
    setUpWorktree();
    const at = (p: string) => join(wt, p);
    mkdirSync(at("node_modules/pkg"), { recursive: true });
    writeFileSync(at("node_modules/pkg/index.js"), "ignored\n");
    writeFileSync(at("debug.log"), "ignored\n");
    mkdirSync(at("build"));
    writeFileSync(at("build/out"), "ignored\n");
    writeFileSync(at("dist/bundle.js"), "tracked, changed\n");
    writeFileSync(at("dist/new.js"), "untracked in an ignored dir\n");
    writeFileSync(at("src/a.ts"), "changed\n");
    mkdirSync(at("src/deep/er"), { recursive: true });
    writeFileSync(at("src/deep/er/b.ts"), "new\n");
    writeFileSync(at("src/script.sh"), "#!/bin/sh\n");
    chmodSync(at("src/script.sh"), 0o755);
    chmodSync(at("bin/run.sh"), 0o644);
    symlinkSync("../src/a.ts", at("bin/link"));
    writeFileSync(at("with space and ünïcode.txt"), "u\n");
    rmSync(at(".gitignore"));
    writeFileSync(at(".gitignore"), "node_modules/\n*.log\nbuild\ndist/\n");
    const capture = await worktreeTree(wt, admin, base);
    expect(capture.refused).toEqual([]);
    expect(capture.tree).toBe(addAll());
  });

  it("never runs a clean filter, whatever the config and attributes say", async () => {
    const marker = `${repo}-clean-ran`;
    cleanup.push(marker);
    write("a.txt", "a\n");
    setUpWorktree();
    sh(repo, "config", "filter.x.clean", `sh -c 'env > ${marker}; cat'`);
    writeFileSync(join(admin, "..", "..", "info", "attributes"), "* filter=x\n");
    writeFileSync(join(wt, ".gitattributes"), "* filter=x\n");
    writeFileSync(join(wt, "a.txt"), "changed\n");
    const { tree } = await worktreeTree(wt, admin, base);
    expect(existsSync(marker)).toBe(false);
    expect(sh(repo, "cat-file", "-p", `${tree}:a.txt`)).toBe("changed");
  });

  it("records a nested repository as a gitlink and keeps an unpopulated submodule's gitlink", async () => {
    write("a.txt", "a\n");
    const sub = "1".repeat(40);
    shIn(repo, `160000 ${sub}\tvendor/lib\n`, "update-index", "--add", "--index-info");
    setUpWorktree();
    // git worktree add leaves the submodule's directory empty: the gitlink must stay.
    expect((await changedTreePaths(repo, base, (await worktreeTree(wt, admin, base)).tree))).toEqual([]);
    mkdirSync(join(wt, "nested"));
    init(join(wt, "nested"));
    writeFileSync(join(wt, "nested", "x"), "x\n");
    const changes = await changedTreePaths(repo, base, (await worktreeTree(wt, admin, base)).tree);
    expect(changes).toEqual([{ path: "nested", status: "A", oldMode: "000000", newMode: "160000" }]);
  });

  it("reports paths git refuses to store instead of losing them, and skips FIFOs without blocking", async () => {
    write("a.txt", "a\n");
    setUpWorktree();
    mkdirSync(join(wt, ".GIT"));
    writeFileSync(join(wt, ".GIT", "config"), "x\n");
    mkdirSync(join(wt, "sub"));
    writeFileSync(join(wt, "sub", "git~1"), "x\n");
    execFileSync("mkfifo", [join(wt, "pipe")]);
    const { tree, refused } = await worktreeTree(wt, admin, base);
    expect(refused).toEqual([".GIT/config", "sub/git~1"]);
    expect(tree).toBe(base);
  });

  it("stores a symlink as its target, never what it points at", async () => {
    write("a.txt", "a\n");
    setUpWorktree();
    const secret = `${repo}-secret`;
    cleanup.push(secret);
    writeFileSync(secret, "TOP SECRET\n");
    symlinkSync(secret, join(wt, "leak"));
    const { tree } = await worktreeTree(wt, admin, base);
    expect(sh(repo, "cat-file", "-p", `${tree}:leak`)).toBe(secret);
    expect(sh(repo, "ls-tree", tree, "leak")).toMatch(/^120000 blob/);
  });

  it("keeps the base's mode when core.fileMode is false", async () => {
    write("run.sh", "#!/bin/sh\n", 0o755);
    setUpWorktree();
    sh(repo, "config", "core.fileMode", "false");
    chmodSync(join(wt, "run.sh"), 0o644);
    writeFileSync(join(wt, "new.sh"), "x\n");
    chmodSync(join(wt, "new.sh"), 0o755);
    const { tree } = await worktreeTree(wt, admin, base);
    expect(sh(repo, "ls-tree", tree, "run.sh")).toMatch(/^100755/);
    expect(sh(repo, "ls-tree", tree, "new.sh")).toMatch(/^100644/);
  });
});

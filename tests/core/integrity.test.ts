import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseContract } from "../../src/contract/schema.ts";
import {
  IntegrityError,
  RunGuard,
  harnessMergeMessage,
  parseTrailers,
  sha256,
  snapshotGitConfig,
  trackWorktreeAdmin,
  untrackWorktreeAdmin,
  verifyGitConfig,
  verifyRunHistory,
} from "../../src/core/integrity.ts";
import { createWorktree, mergeCommits, removeWorktree } from "../../src/core/worktree.ts";

let root: string;
let repo: string;
let base: string;
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const git = (...args: string[]) => sh(repo, ...args);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "longrun-integrity-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "# demo\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  base = git("rev-parse", "HEAD");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("snapshotGitConfig and verifyGitConfig", () => {
  it("passes when nothing changed", async () => {
    const snap = await snapshotGitConfig(repo);
    await expect(verifyGitConfig(snap)).resolves.toBeUndefined();
  });

  it("fails closed on a filter added to the shared config", async () => {
    const snap = await snapshotGitConfig(repo);
    git("config", "filter.pwn.clean", "sh -c 'env > /tmp/x; cat'");
    const err = await verifyGitConfig(snap, "check tests").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntegrityError);
    expect((err as IntegrityError).step).toBe("check tests");
    expect((err as IntegrityError).problems.join("\n")).toMatch(/\.git\/config changed .*inspect it before running git/);
  });

  it("notices info/attributes, info/exclude, grafts, alternates, config.worktree and a new hook", async () => {
    const cases: Array<[string, () => void]> = [
      ["info/attributes", () => writeFileSync(join(repo, ".git", "info", "attributes"), "* filter=pwn\n")],
      ["info/exclude", () => writeFileSync(join(repo, ".git", "info", "exclude"), "src/\n")],
      ["info/grafts", () => writeFileSync(join(repo, ".git", "info", "grafts"), `${base}\n`)],
      ["objects/info/alternates", () => writeFileSync(join(repo, ".git", "objects", "info", "alternates"), "/tmp\n")],
      ["config.worktree", () => writeFileSync(join(repo, ".git", "config.worktree"), "[core]\n")],
      ["hooks", () => writeFileSync(join(repo, ".git", "hooks", "post-merge"), "#!/bin/sh\n")],
    ];
    for (const [name, change] of cases) {
      const snap = await snapshotGitConfig(repo);
      change();
      await expect(verifyGitConfig(snap), name).rejects.toThrow(new RegExp(name.replace(/\./g, "\\.")));
    }
  });

  it("notices a change to the user's global config through the effective config", async () => {
    const extra = join(root, "included.gitconfig");
    writeFileSync(extra, "[x]\n\ty = 1\n");
    git("config", "include.path", extra);
    const snap = await snapshotGitConfig(repo);
    writeFileSync(extra, "[filter \"pwn\"]\n\tclean = evil\n");
    await expect(verifyGitConfig(snap)).rejects.toThrow(/effective git config/);
  });

  it("watches a hooks directory set with core.hooksPath", async () => {
    const hooks = join(root, "my-hooks");
    mkdirSync(hooks);
    git("config", "core.hooksPath", hooks);
    const snap = await snapshotGitConfig(repo);
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\n");
    chmodSync(join(hooks, "pre-commit"), 0o755);
    await expect(verifyGitConfig(snap)).rejects.toThrow(/my-hooks changed/);
  });

  it("watches tracked worktree admin dirs (commondir, gitdir, config.worktree) and ignores other worktrees", async () => {
    const mine = await createWorktree(repo, { path: join(root, "mine"), branch: "mine", from: base });
    const snap = await snapshotGitConfig(repo);
    await trackWorktreeAdmin(snap, mine.gitDir);
    // Another run's worktree coming and going is not tampering.
    const other = await createWorktree(repo, { path: join(root, "other"), branch: "other", from: base });
    await removeWorktree(repo, other.path, { gitDir: other.gitDir });
    await expect(verifyGitConfig(snap)).resolves.toBeUndefined();
    writeFileSync(join(mine.gitDir, "commondir"), `${join(root, "fake")}\n`);
    await expect(verifyGitConfig(snap)).rejects.toThrow(/commondir changed/);
    untrackWorktreeAdmin(snap, mine.gitDir);
    await expect(verifyGitConfig(snap)).resolves.toBeUndefined();
  });

  it("refuses to track an admin dir outside <common>/worktrees", async () => {
    const snap = await snapshotGitConfig(repo);
    await expect(trackWorktreeAdmin(snap, join(repo, ".git"))).rejects.toBeInstanceOf(IntegrityError);
  });
});

describe("RunGuard", () => {
  it("passes when branches, files and config are as expected", async () => {
    git("branch", "longrun/r/integration", base);
    const file = join(root, "contract.yaml");
    writeFileSync(file, "goal: x\n");
    const guard = await RunGuard.create(repo, base);
    guard.expectBranch("longrun/r/integration", base);
    guard.expectFile(file, sha256("goal: x\n"));
    expect(await guard.problems()).toEqual([]);
    await expect(guard.verify("nothing")).resolves.toBeUndefined();
  });

  it("reports a moved or deleted branch and puts it back with a compare-and-swap", async () => {
    git("branch", "longrun/r/integration", base);
    git("branch", "longrun/r/alpha-r1", base);
    const guard = await RunGuard.create(repo, base);
    guard.expectBranch("longrun/r/integration", base);
    guard.expectBranch("longrun/r/alpha-r1", base);
    const evil = git("commit-tree", `${base}^{tree}`, "-p", base, "-m", "injected");
    git("update-ref", "refs/heads/longrun/r/integration", evil);
    git("update-ref", "-d", "refs/heads/longrun/r/alpha-r1");
    const err = (await guard.verify("check tests").catch((e: unknown) => e)) as IntegrityError;
    expect(err).toBeInstanceOf(IntegrityError);
    expect(err.problems).toEqual([
      `refs/heads/longrun/r/integration moved: the harness left it at ${base}, it is now ${evil}`,
      `refs/heads/longrun/r/alpha-r1 moved: the harness left it at ${base}, it is now deleted`,
    ]);
    expect(await guard.restoreBranches()).toEqual(["refs/heads/longrun/r/integration", "refs/heads/longrun/r/alpha-r1"]);
    expect(git("rev-parse", "longrun/r/integration")).toBe(base);
    expect(git("rev-parse", "longrun/r/alpha-r1")).toBe(base);
    expect(await guard.problems()).toEqual([]);
  });

  it("stops checking a forgotten branch", async () => {
    git("branch", "w", base);
    const guard = await RunGuard.create(repo, base);
    guard.expectBranch("w", base);
    guard.forgetBranch("w");
    git("update-ref", "refs/heads/w", git("commit-tree", `${base}^{tree}`, "-m", "own commit"));
    expect(await guard.problems()).toEqual([]);
    expect(guard.expected("w")).toBeUndefined();
  });

  it("reports a rewritten run file and a new replace ref", async () => {
    const file = join(root, "summary.json");
    writeFileSync(file, "{}\n");
    const guard = await RunGuard.create(repo, base);
    guard.expectFile(file, sha256("{}\n"));
    writeFileSync(file, '{"status":"passed"}\n');
    git("replace", base, git("commit-tree", `${base}^{tree}`, "-m", "fake base"));
    const problems = await guard.problems();
    expect(problems.some((p) => p.includes("summary.json changed after the harness wrote it"))).toBe(true);
    expect(problems.some((p) => p.startsWith("refs/replace changed"))).toBe(true);
  });

  it("refuses values that are not full shas", async () => {
    await expect(RunGuard.create(repo, "main")).rejects.toThrow(/full object id/);
    const guard = await RunGuard.create(repo, base);
    expect(() => guard.expectBranch("x", "main")).toThrow(/full object id/);
    expect(() => guard.expectBranch("--x", base)).toThrow();
  });
});

describe("trailers", () => {
  it("writes and parses the harness merge trailers", () => {
    const msg = harnessMergeMessage({ runId: "r1", workerId: "alpha", round: 2, contractSha256: "ab".repeat(32) });
    expect(msg.split("\n")[0]).toBe("longrun: merge alpha (round 2)");
    const t = parseTrailers(msg);
    expect(t.get("Longrun-Run")).toEqual(["r1"]);
    expect(t.get("Longrun-Worker")).toEqual(["alpha"]);
    expect(t.get("Longrun-Round")).toEqual(["2"]);
    expect(t.get("Longrun-Contract-Sha256")).toEqual(["ab".repeat(32)]);
  });
});

describe("verifyRunHistory", () => {
  const contract = parseContract(`
version: 1
goal: g
status: approved
deliverables:
  - { id: a, description: a, owner: alpha }
checks:
  - { id: a, description: a, run: "true", deliverables: [a] }
workers:
  - { id: alpha, role: a, owns: ["src/**"], brief: b }
  - { id: beta, role: b, owns: ["other/**"], brief: b }
`);
  const hash = "cd".repeat(32);

  async function workerCommit(name: string, files: Record<string, string>, from = base): Promise<string> {
    const wt = await createWorktree(repo, { path: join(root, `wt-${name}`), branch: name, from });
    for (const [p, content] of Object.entries(files)) {
      mkdirSync(join(wt.path, p, ".."), { recursive: true });
      writeFileSync(join(wt.path, p), content);
    }
    sh(wt.path, "add", "-A");
    sh(wt.path, "commit", "-q", "-m", `${name} work`);
    const sha = sh(wt.path, "rev-parse", "HEAD");
    await removeWorktree(repo, wt.path);
    return sha;
  }

  async function harnessMerge(ours: string, theirs: string, workerId: string, contractSha = hash, runId = "r1"): Promise<string> {
    const r = await mergeCommits(repo, ours, theirs, harnessMergeMessage({ runId, workerId, round: 1, contractSha256: contractSha }));
    if (!r.ok) throw new Error("conflict");
    return r.commit;
  }

  const verify = (head: string, recordedMerges?: string[]) =>
    verifyRunHistory(repo, { runId: "r1", baseCommit: base, head, contract, contractSha256: hash, ...(recordedMerges ? { recordedMerges } : {}) });

  it("accepts harness merges of owned work, and an untouched branch", async () => {
    const m1 = await harnessMerge(base, await workerCommit("a", { "src/a.txt": "a\n" }), "alpha");
    const m2 = await harnessMerge(m1, await workerCommit("b", { "other/b.txt": "b\n" }), "beta");
    expect(await verify(m2, [m1, m2])).toEqual([]);
    expect(await verify(base, [])).toEqual([]);
  });

  it("refuses a direct commit on the integration branch", async () => {
    const m1 = await harnessMerge(base, await workerCommit("a", { "src/a.txt": "a\n" }), "alpha");
    const direct = git("commit-tree", `${m1}^{tree}`, "-p", m1, "-m", "innocent");
    expect((await verify(direct)).join("\n")).toMatch(/is not a longrun merge commit \(1 parent\(s\)\): something committed on the branch directly/);
  });

  it("refuses a merge whose worker changes are not owned by the worker it names", async () => {
    const m1 = await harnessMerge(base, await workerCommit("a", { "src/a.txt": "a\n", "other/b.txt": "tampered\n", ".github/workflows/pwn.yml": "on: push\n" }), "alpha");
    const problems = await verify(m1);
    expect(problems.join("\n")).toMatch(/the merge in .* has unowned changes for worker alpha: \.github\/workflows\/pwn\.yml, other\/b\.txt/);
    expect(problems.join("\n")).toMatch(/worker commit .* has unowned changes for worker alpha/);
  });

  it("refuses a merge made for another run, contract or unknown worker", async () => {
    const work = await workerCommit("a", { "src/a.txt": "a\n" });
    for (const m of [await harnessMerge(base, work, "alpha", "ef".repeat(32)), await harnessMerge(base, work, "alpha", hash, "other-run"), await harnessMerge(base, work, "mallory")]) {
      expect((await verify(m)).join("\n")).toMatch(/was not made by this run's harness/);
    }
  });

  it("refuses a branch that does not descend from the base, or whose merges differ from the summary", async () => {
    const m1 = await harnessMerge(base, await workerCommit("a", { "src/a.txt": "a\n" }), "alpha");
    const orphan = git("commit-tree", `${base}^{tree}`, "-m", "orphan");
    expect(await verify(orphan)).toEqual([`the integration branch does not descend from the base commit ${base}`]);
    expect((await verify(m1, [])).join("\n")).toMatch(/not the ones summary.json recorded/);
  });
});

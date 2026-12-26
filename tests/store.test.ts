import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkpoint, fetchRuns, lookAt, runsOnOrigin, takeOver } from "../src/store/checkpoint.ts";
import { Git } from "../src/store/git.ts";
import { listRuns, newRunId, RunLog } from "../src/store/log.ts";

const root = mkdtempSync(join(tmpdir(), "store-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const put = (dir: string, path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};
let n = 0;
async function repo(): Promise<{ dir: string; git: Git }> {
  const dir = join(root, `r${n++}`);
  put(dir, "a.txt", "one\ntwo\nthree\n");
  put(dir, "tests/t.txt", "keep\n");
  return { dir, git: await Git.ensureRepo(dir) };
}
const created = (base: string) => ({ kind: "run.created", goal: "g", type: "code", base, branch: "longrun/x", title: "t" }) as const;

describe("event log", () => {
  it("drops a line cut off by a crash and keeps numbering", async () => {
    const { dir } = await repo();
    const log = await RunLog.create(dir, "20260101-0000-aaaa");
    await Promise.all([log.append({ kind: "note", text: "one" }), log.append({ kind: "note", text: "two" })]);
    const file = join(log.dir, "events.jsonl");
    appendFileSync(file, '{"kind":"note","te');
    const again = await RunLog.open(dir, log.id);
    expect(again.events()).toHaveLength(2);
    expect(readFileSync(file, "utf8").endsWith("te")).toBe(true); // reading alone changes nothing
    expect((await again.append({ kind: "note", text: "three" })).seq).toBe(3);
    expect((await RunLog.open(dir, log.id)).events().map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it("refuses a second holder, takes over a dead one, and lists runs newest first", async () => {
    const { dir } = await repo();
    const log = await RunLog.create(dir, newRunId(new Date("2026-01-01T10:00:00Z")));
    const newer = await RunLog.create(dir, newRunId(new Date("2026-02-01T10:00:00Z")));
    await RunLog.create(dir, newRunId(new Date("2026-03-01T10:00:00Z"))); // killed before its first event: not a run
    for (const l of [log, newer]) await l.append({ kind: "note", text: "x" });
    const release = await log.lock();
    await expect(log.lock()).rejects.toThrow(/another process/);
    await release();
    // A pid that exists but started at another time is a reused pid, as after a container restart.
    writeFileSync(join(log.dir, "lock"), JSON.stringify({ pid: process.pid, host: hostname(), start: "1" }));
    if (!existsSync("/proc/self/stat")) writeFileSync(join(log.dir, "lock"), JSON.stringify({ pid: 2 ** 22 + 1, host: hostname() }));
    await (await log.lock())();
    expect((await listRuns(dir))[0]).toMatch(/^20260201-1000-/);
  });
});

describe("worktrees and merges", () => {
  it("commits a builder's work from the base even if it committed, broke .git, or left traps", async () => {
    const { dir, git } = await repo();
    const wt = join(dir, ".longrun", "wt");
    await git.addWorktree(wt, "HEAD");
    const base = await git.head();
    put(wt, "tests/t.txt", "weakened\n");
    sh(wt, "commit", "-qam", "sneaky", "--author=b <b@x>");
    put(wt, "new.txt", "new\n");
    put(wt, "tests/.hidden", "planted\n");
    symlinkSync("/etc", join(wt, "out"));
    symlinkSync("../../..", join(wt, "up"));
    symlinkSync("a.txt", join(wt, "fine"));
    mkdirSync(join(wt, "nested"));
    sh(join(wt, "nested"), "init", "-q");
    put(wt, "nested/f", "x");
    rmSync(join(wt, ".git"));
    expect(await git.changed(wt)).toEqual(["fine", "nested/", "new.txt", "out", "tests/.hidden", "tests/t.txt", "up"]);
    expect(await git.restore(wt, ["tests/**"])).toEqual(["nested/", "out", "tests/.hidden", "tests/t.txt", "up"]);
    expect(existsSync("/etc/hosts")).toBe(true);
    const commit = (await git.commitAll(wt, "step"))!;
    expect(sh(dir, "rev-parse", `${commit}^`)).toBe(base);
    expect(sh(dir, "ls-tree", "-r", "--name-only", commit).split("\n")).toEqual(["a.txt", "fine", "new.txt", "tests/t.txt"]);
    expect(await git.commitAll(wt, "again")).toBeNull();
    await git.removeWorktree(wt);
    expect(existsSync(wt)).toBe(false);
  });

  it("merges without touching the user's checkout, reports conflicts and lets a builder resolve them", async () => {
    const { dir, git } = await repo();
    await git.createBranch("longrun/x", "HEAD");
    const base = await git.head();
    const [one, two] = [join(dir, ".longrun", "one"), join(dir, ".longrun", "two")];
    await Promise.all([git.addWorktree(one, base), git.addWorktree(two, base)]);
    put(one, "a.txt", "ONE\ntwo\nthree\n");
    put(one, "b.txt", "from one\n");
    put(two, "a.txt", "TWO\ntwo\nthree\n");
    put(dir, "mine.txt", "uncommitted\n");
    const c1 = (await git.commitAll(one, "one\n\nLongrun-Node: one"))!;
    const c2 = (await git.commitAll(two, "two"))!;
    expect((await git.mergeInto("longrun/x", c1, "merge one\n\nLongrun-Node: one")).ok).toBe(true);
    expect(await git.mergeInto("longrun/x", c2, "merge two")).toEqual({ ok: false, conflicts: ["a.txt"] });
    expect(sh(dir, "status", "--porcelain")).toBe("?? mine.txt");
    expect(await git.findCommitByTrailer("longrun/x", base, "Longrun-Node", "one")).toBe(await git.head("longrun/x"));

    expect(await git.mergeInWorktree(two, "longrun/x")).toEqual(["a.txt"]);
    await expect(git.commitAll(two, "x")).rejects.toThrow(/conflict markers/);
    expect(await git.changed(two)).toEqual(["a.txt"]); // b.txt came from the other side
    put(two, "a.txt", "BOTH\ntwo\nthree\n");
    const fixed = (await git.commitAll(two, "resolved"))!;
    const done = await git.mergeInto("longrun/x", fixed, "merge two");
    expect(done.ok).toBe(true);
    expect(sh(dir, "show", "longrun/x:a.txt")).toBe("BOTH\ntwo\nthree");
    expect(sh(dir, "show", "longrun/x:b.txt")).toBe("from one");
  });

  it("retries once when the branch moves underneath, and clears a ref lock left by a kill", async () => {
    const { dir, git } = await repo();
    await git.createBranch("longrun/x", "HEAD");
    const wt = join(dir, ".longrun", "wt");
    await git.addWorktree(wt, "HEAD");
    put(wt, "w.txt", "w\n");
    const commit = (await git.commitAll(wt, "w"))!;
    let moves = 1;
    class Racing extends Git {
      override async updateRef(ref: string, next: string, old: string): Promise<boolean> {
        if (moves-- > 0) sh(dir, "update-ref", ref, await this.commitTree(`${old}^{tree}`, [old], "someone else"));
        return super.updateRef(ref, next, old);
      }
    }
    const merged = await new Racing(dir).mergeInto("longrun/x", commit, "m");
    expect(merged.ok).toBe(true);
    expect(sh(dir, "log", "--format=%s", "longrun/x")).toContain("someone else");
    moves = 99;
    put(wt, "w2.txt", "w\n");
    await expect(new Racing(dir).mergeInto("longrun/x", (await git.commitAll(wt, "w2"))!, "m")).rejects.toThrow(/kept changing/);

    const lock = join(dir, ".git", "refs", "heads", "longrun", "x.lock");
    writeFileSync(lock, "");
    utimesSync(lock, new Date(0), new Date(0));
    expect((await git.mergeInto("longrun/x", await git.head(commit), "again")).ok).toBe(true);
    put(wt, "w3.txt", "w\n");
    expect((await git.mergeInto("longrun/x", (await git.commitAll(wt, "w3"))!, "m")).ok).toBe(true);
  });
});

describe("protected paths", () => {
  it.each(["tests", "tests/", "./tests/", "tests/**", "tests/*.txt", "**/t.txt"])("%s covers tests/t.txt", async (glob) => {
    const { git } = await repo();
    const wt = join(root, `wt${n++}`);
    await git.addWorktree(wt, "HEAD");
    put(wt, "tests/t.txt", "changed\n");
    put(wt, "a.txt", "changed\n");
    expect(await git.restore(wt, [glob])).toEqual(["tests/t.txt"]);
    expect(await git.changed(wt)).toEqual(["a.txt"]);
  });
});

describe("set-up files", () => {
  it("leaves out what set-up made, keeps what a builder made or changed, and never touches info/exclude", async () => {
    const { dir, git } = await repo();
    const exclude = () => readFileSync(join(dir, ".git/info/exclude"), "utf8");
    const before = exclude();
    const wt = join(root, `wt${n++}`);
    await git.addWorktree(wt, "HEAD");
    put(wt, "node_modules/x/i.js", "x");
    put(wt, "made.txt", "by set-up");
    put(wt, "package-lock.json", "{}");
    expect(await git.isSetUp(wt)).toBe(false);
    await git.markSetUp(wt);
    expect(await git.changed(wt)).toEqual([]);
    put(wt, "src.txt", "work");
    put(wt, "package-lock.json", '{"a":1}');
    put(wt, "node_modules/y/i.js", "y");
    await git.addWorktree(wt, "HEAD"); // what a retry or a resume does
    expect(await git.isSetUp(wt)).toBe(true);
    expect(await git.changed(wt)).toEqual(["package-lock.json", "src.txt"]);
    expect(await git.files((await git.commitAll(wt, "c"))!, 20)).toEqual(["a.txt", "package-lock.json", "src.txt", "tests/t.txt"]);
    expect(exclude()).toBe(before);
  });
});

describe("checkpoint", () => {
  it("resumes in a fresh clone from origin without touching the index", async () => {
    const { dir, git } = await repo();
    const origin = join(root, `origin${n++}.git`);
    sh(root, "init", "-q", "--bare", "-b", "main", origin);
    sh(dir, "remote", "add", "origin", origin);
    sh(dir, "push", "-q", "origin", "main");
    await git.excludeLongrun();
    put(dir, "staged.txt", "s\n");
    sh(dir, "add", "staged.txt");
    const before = sh(dir, "status", "--porcelain");
    await git.createBranch("longrun/20260101-0000-bbbb", "HEAD");
    const log = await RunLog.create(dir, "20260101-0000-bbbb");
    await log.append(created(await git.head()));
    await log.writeFile("plan.yaml", "version: 2\n");
    await log.writeFile("logs/raw.log", "noise");
    await log.writeFile("brief.md", "private memory");
    expect(await checkpoint(git, log, true, "longrun/20260101-0000-bbbb")).toBeNull();
    await log.append({ kind: "note", text: "second" });
    expect(await checkpoint(git, log, true, "longrun/20260101-0000-bbbb")).toBeNull();
    expect(sh(dir, "status", "--porcelain")).toBe(before);

    const clone = join(root, `clone${n++}`);
    sh(root, "clone", "-q", origin, clone);
    const there = new Git(clone);
    await fetchRuns(there);
    expect(await runsOnOrigin(there)).toEqual([log.id]);
    const restored = await takeOver(there, log.id, () => undefined);
    expect(existsSync(join(restored.dir, "brief.md"))).toBe(false);
    expect(sh(origin, "ls-tree", "--name-only", `longrun-state/${log.id}`)).not.toContain("brief");
    expect(restored.events()).toHaveLength(2);
    expect(existsSync(join(restored.dir, "logs"))).toBe(false);
    expect(await there.branchExists("longrun/20260101-0000-bbbb")).toBe(true);
    await restored.append({ kind: "note", text: "from the clone" });
    expect(await checkpoint(there, restored, true, "longrun/20260101-0000-bbbb")).toBeNull();
    expect(sh(origin, "show", `longrun-state/${log.id}:events.jsonl`)).toContain("from the clone");
    // The first machine is now behind. Looking shows the newest and changes nothing here.
    await fetchRuns(git);
    const tip = await git.head(`longrun-state/${log.id}`);
    const texts = (events: { kind: string }[]) => events.map((e) => (e as { text?: string }).text);
    expect(texts((await lookAt(git, log.id)).events)).toContain("from the clone");
    expect((await RunLog.open(dir, log.id)).events()).toHaveLength(2);
    expect(await git.head(`longrun-state/${log.id}`)).toBe(tip);
    // Working on it takes the newer copy.
    expect(texts((await takeOver(git, log.id, () => undefined)).events())).toContain("from the clone");
    expect(await git.head(`longrun-state/${log.id}`)).toBe(await there.head(`longrun-state/${log.id}`));

    // Both went on by themselves: the copy that got further wins, and the other is kept.
    const again = await RunLog.open(dir, log.id);
    await again.append({ kind: "note", text: "only here" });
    await restored.append({ kind: "node.done", node: "a", commit: "c", summary: "", outcome: null, files: [] });
    expect(await checkpoint(there, restored, true, "longrun/20260101-0000-bbbb")).toBeNull();
    await fetchRuns(git);
    const told: string[] = [];
    expect((await takeOver(git, log.id, (l) => told.push(l))).events().at(-1)).toMatchObject({ kind: "node.done" });
    const kept = /kept in (.*)$/.exec(told.join())![1]!;
    expect(readFileSync(join(kept, "events.jsonl"), "utf8")).toContain("only here");
  });

  it("never moves a branch a person is on, or drops commits they made on it", async () => {
    const { dir, git } = await repo();
    const origin = join(root, `origin${n++}.git`);
    sh(root, "init", "-q", "--bare", origin);
    sh(dir, "remote", "add", "origin", origin);
    const id = "20260101-0000-dddd";
    const make = async (g: Git, from: string, name: string) => {
      const wt = join(root, `wt${n++}`);
      await g.addWorktree(wt, from);
      put(wt, name, "x\n");
      const c = (await g.commitAll(wt, name))!;
      await g.removeWorktree(wt);
      return c;
    };
    const base = await git.head();
    await git.createBranch(`longrun/${id}`, base);
    const log = await RunLog.create(dir, id);
    await log.append(created(base));
    await checkpoint(git, log, true, `longrun/${id}`);
    // Another machine finishes a step; here the person commits something of their own on the same branch.
    const theirs = await make(git, base, "theirs.txt");
    const mine = await make(git, base, "mine.txt");
    sh(dir, "push", "-q", "origin", `${theirs}:refs/heads/longrun/${id}`);
    const clone = join(root, `clone${n++}`);
    sh(root, "clone", "-q", origin, clone);
    const there = new Git(clone);
    await fetchRuns(there);
    const far = await takeOver(there, id, () => undefined);
    await far.append({ kind: "note", text: "more" });
    expect(await checkpoint(there, far, true, `longrun/${id}`)).toBeNull();
    sh(dir, "update-ref", `refs/heads/longrun/${id}`, mine);
    sh(dir, "checkout", "-q", `longrun/${id}`);
    await fetchRuns(git);
    await lookAt(git, id);
    await expect(takeOver(git, id, () => undefined)).rejects.toThrow(/checked out/);
    expect(await git.head(`longrun/${id}`)).toBe(mine);
    sh(dir, "checkout", "-q", "--detach");
    await takeOver(git, id, () => undefined);
    expect(await git.head(`longrun/${id}`)).toBe(theirs);
    expect(sh(dir, "branch", "--contains", mine)).toMatch(/aside/);
  });

  it("does not take what set-up rewrote for a builder's work, until a builder changes it", async () => {
    const { dir, git } = await repo();
    const wt = join(dir, ".longrun", "wt");
    await git.addWorktree(wt, "HEAD");
    put(wt, "a.txt", "rewritten by set-up\n");
    await git.markSetUp(wt);
    expect(await git.changed(wt)).toEqual([]);
    put(wt, "b.txt", "work\n");
    const commit = (await git.commitAll(wt, "step"))!;
    expect(await git.changedFiles("HEAD", commit)).toEqual(["b.txt"]);
    put(wt, "a.txt", "changed by the builder as well\n");
    expect(await git.changed(wt)).toEqual(["a.txt"]);
  });

  it("refuses to save or push anything that looks like a key", async () => {
    const { dir, git } = await repo();
    const origin = join(root, `origin${n++}.git`);
    sh(root, "init", "-q", "--bare", origin);
    sh(dir, "remote", "add", "origin", origin);
    const fake = "AKIA" + "ABCDEFGHIJKLMNOP";
    // Settings that change or hide a diff must not hide the key.
    sh(dir, "config", "color.ui", "always");
    put(dir, ".gitattributes", "* -diff\n");
    sh(dir, "add", ".gitattributes");
    sh(dir, "commit", "-qm", "attributes");
    const base = await git.head();
    await git.createBranch("longrun/x", base);
    const wt = join(dir, ".longrun", "wt");
    await git.addWorktree(wt, base);
    put(wt, "cfg", fake);
    await git.mergeInto("longrun/x", (await git.commitAll(wt, "c"))!, "m");
    const log = await RunLog.create(dir, "20260101-0000-cccc");
    await log.append(created(base));
    expect(await checkpoint(git, log, true, "longrun/x")).toMatch(/nothing was pushed: a commit on longrun\/x/);
    // Not the state either: another machine would think the step was done and carry on without its files.
    expect(sh(origin, "branch", "--list")).toBe("");
    // Work kept after a clash goes up under its own name.
    sh(dir, "branch", "-f", "longrun/x", "main");
    sh(dir, "branch", "longrun/x-two", "main");
    await checkpoint(git, log, true, "longrun/x");
    expect(sh(origin, "branch", "--list", "longrun/*", "--format=%(refname:short)").split("\n")).toEqual(["longrun/x", "longrun/x-two"]);
    const saved = await git.head(`longrun-state/${log.id}`);
    await log.append({ kind: "note", text: fake });
    expect(await checkpoint(git, log, false, "longrun/x")).toMatch(/secret/);
    expect(await git.head(`longrun-state/${log.id}`)).toBe(saved);
  });
});

it("scans the person's own unpushed commits before sending them", async () => {
  const { dir, git } = await repo();
  const origin = join(root, `origin${n++}.git`);
  sh(root, "init", "-q", "--bare", origin);
  sh(dir, "remote", "add", "origin", origin);
  put(dir, "wip", "AKIA" + "ABCDEFGHIJKLMNOP");
  sh(dir, "add", "wip");
  sh(dir, "commit", "-qm", "wip");
  const base = await git.head();
  await git.createBranch("longrun/y", base);
  const log = await RunLog.create(dir, "20260101-0000-dddd");
  await log.append(created(base));
  expect(await checkpoint(git, log, true, "longrun/y")).toMatch(/nothing was pushed/);
  expect(sh(origin, "branch", "--list")).toBe("");
});

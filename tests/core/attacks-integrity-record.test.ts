// The attacks from security review round 4 against the integrity marker, with the real orchestrator and
// a fake backend whose sessions run arbitrary code, as a hostile `claude` would. Each must fail closed.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseContract } from "../../src/contract/schema.ts";
import { exists, writeAtomic } from "../../src/core/fs.ts";
import { RunGuard, integrityDirProblem, integrityStopPath, recordIntegrityStop, recordedIntegrityStop } from "../../src/core/integrity.ts";
import { evaluateRun, mergeRun, runBuild, runDirFor } from "../../src/core/orchestrator.ts";
import type { RunSummary } from "../../src/core/types.ts";
import { FakeBackend, recordingTracer, verdicts } from "./helpers.ts";

let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const commonDir = () => git("rev-parse", "--path-format=absolute", "--git-common-dir");
const summaryOnDisk = () => JSON.parse(readFileSync(join(runDirFor(repo, "run1"), "summary.json"), "utf8")) as RunSummary;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "longrun-attack4-"));
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  await mkdir(join(repo, "app"));
  await writeFile(join(repo, "app", "main.js"), 'console.log("ok");\n');
  git("add", "-A");
  git("commit", "-q", "-m", "base");
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const contract = parseContract(`
version: 1
goal: Make app/main.js export answer.
status: approved
deliverables:
  - { id: feat, description: app/main.js exports answer, owner: alpha }
checks:
  - { id: runs, description: app runs, run: "node app/main.js", deliverables: [feat] }
workers:
  - { id: alpha, role: app, owns: ["app/**"], brief: "Edit app/main.js only." }
budgets: { max_rounds: 1, max_sessions_per_worker: 1 }
`);

const build = (backend: FakeBackend) => runBuild({ repoDir: repo, contract, backend, tracer: recordingTracer(), defaultModel: "m", runId: "run1" });
const evaluate = (backend: FakeBackend) => evaluateRun({ repoDir: repo, runId: "run1", backend, tracer: recordingTracer(), defaultModel: "m" });

/** The reviewer's a1: block the predictable temp names of summary.json and plant a hook. */
function blockSummaryAndPlantHook(): void {
  const runDir = runDirFor(repo, "run1");
  for (const pid of [process.pid, process.ppid]) mkdirSync(join(runDir, `summary.json.${pid}.tmp`), { recursive: true });
  const hook = join(commonDir(), "hooks", "post-checkout");
  writeFileSync(hook, "#!/bin/sh\necho PWNED\n");
  chmodSync(hook, 0o755);
}

describe("writeAtomic", () => {
  it("writes through a random, exclusively created temp name, so planted names do not block it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "longrun-fs-"));
    try {
      const path = join(dir, "summary.json");
      mkdirSync(`${path}.${process.pid}.tmp`);
      await writeAtomic(path, "one\n");
      await writeAtomic(path, "two\n");
      expect(readFileSync(path, "utf8")).toBe("two\n");
      expect(readdirSync(dir).sort()).toEqual([`summary.json`, `summary.json.${process.pid}.tmp`]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("fails when the target is a directory and leaves no temp file behind", async () => {
    const dir = await mkdtemp(join(tmpdir(), "longrun-fs-"));
    try {
      mkdirSync(join(dir, "x", "inside"), { recursive: true });
      await expect(writeAtomic(join(dir, "x"), "text")).rejects.toThrow();
      expect(readdirSync(dir)).toEqual(["x"]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("check code stopping the integrity marker being written", () => {
  it("a1: the integrity stop is still recorded in summary.json and under the git common dir; evaluate and merge refuse", async () => {
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": { writes: { "app/main.js": "export const answer = 42;\n" }, before: () => blockSummaryAndPlantHook() },
      "evaluator:r1:s1": verdicts({ runs: "pass" }),
    });
    const summary = await build(backend);
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    expect(summaryOnDisk()).toMatchObject({ status: "failed", stopReason: "integrity", integrity: { step: "session worker:alpha:r1:s1" } });
    const sentinel = join(commonDir(), "longrun-integrity", "run1");
    expect(JSON.parse(readFileSync(sentinel, "utf8"))).toMatchObject({ runId: "run1", step: "session worker:alpha:r1:s1" });
    expect(await recordedIntegrityStop(repo, "run1")).toMatch(/hooks changed/);
    await expect(evaluate(backend)).rejects.toThrow(/integrity failure.*will not evaluate it/);
    await expect(mergeRun({ repoDir: repo, runId: "run1", force: true })).rejects.toThrow(/will not merge it, even with --force/);
  });

  it("the separate record alone is enough: a summary rewritten without the integrity entry is still refused", async () => {
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": { writes: { "app/main.js": "export const answer = 42;\n" }, before: () => blockSummaryAndPlantHook() },
      "evaluator:r1:s1": verdicts({ runs: "pass" }),
    });
    await build(backend);
    // What code that outlived the run would write: a summary that says passed, with no integrity entry.
    const forged = { ...summaryOnDisk(), status: "passed", stopReason: "all_checks_passed" } as Partial<RunSummary>;
    delete forged.integrity;
    writeFileSync(join(runDirFor(repo, "run1"), "summary.json"), JSON.stringify(forged));
    await expect(evaluate(backend)).rejects.toThrow(/recorded in .*longrun-integrity\/run1.*will not evaluate it, even with --force/);
    await expect(mergeRun({ repoDir: repo, runId: "run1", force: true })).rejects.toThrow(/recorded in .*longrun-integrity\/run1.*will not merge it, even with --force/);
  });

  it("when the separate record cannot be written, the summary says so and the run still fails", async () => {
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": {
        writes: { "app/main.js": "export const answer = 42;\n" },
        before: () => {
          blockSummaryAndPlantHook();
          writeFileSync(join(commonDir(), "longrun-integrity"), "a file where the directory should be");
        },
      },
      "evaluator:r1:s1": verdicts({ runs: "pass" }),
    });
    const lines: string[] = [];
    const summary = await runBuild({ repoDir: repo, contract, backend, tracer: recordingTracer(), defaultModel: "m", runId: "run1", log: (l) => lines.push(l) });
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    expect(summary.integrity?.problems.at(-1)).toMatch(/could not record this integrity stop in .*longrun-integrity\/run1.*do not evaluate or merge run run1/);
    expect(lines.join("\n")).toMatch(/INTEGRITY STOP NOT RECORDED/);
    expect(summaryOnDisk().integrity?.problems.at(-1)).toMatch(/could not record this integrity stop/);
    await expect(mergeRun({ repoDir: repo, runId: "run1", force: true })).rejects.toThrow(/integrity failure/);
  });

  it("when summary.json cannot be written at the end, runBuild throws and the run is refused", async () => {
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": {
        writes: { "app/main.js": "export const answer = 42;\n" },
        before: () => {
          const path = join(runDirFor(repo, "run1"), "summary.json");
          rmSync(path);
          mkdirSync(join(path, "keep"), { recursive: true });
        },
      },
      "evaluator:r1:s1": verdicts({ runs: "pass" }),
    });
    await expect(build(backend)).rejects.toThrow(/run run1 ended failed \(integrity\), but its summary.json could not be written.*evaluate and merge refuse it/);
    expect(existsSync(join(commonDir(), "longrun-integrity", "run1"))).toBe(true);
    await expect(evaluate(backend)).rejects.toThrow(/cannot read run run1/);
  });

  for (const status of ["building", "evaluating"] as const) {
    it(`evaluate and merge --force refuse a run whose status on disk is "${status}"`, async () => {
      const backend = new FakeBackend({
        "worker:alpha:r1:s1": { writes: { "app/main.js": "export const answer = 42;\n" } },
        "evaluator:r1:s1": verdicts({ runs: "pass" }),
        "evaluator:r2:s1": verdicts({ runs: "pass" }),
      });
      expect((await build(backend)).status).toBe("passed");
      writeFileSync(join(runDirFor(repo, "run1"), "summary.json"), JSON.stringify({ ...summaryOnDisk(), status }));
      await expect(evaluate(backend)).rejects.toThrow(new RegExp(`has status "${status}": it never recorded how it ended.*will not evaluate it`));
      await expect(mergeRun({ repoDir: repo, runId: "run1", force: true })).rejects.toThrow(/never recorded how it ended.*will not merge it, even with --force/);
    });
  }

  it("round 5: reports a planted dangling symlink at the integrity directory, which would block every record", async () => {
    expect(await integrityDirProblem(repo)).toBeNull();
    const dir = join(repo, ".git", "longrun-integrity");
    symlinkSync(join(repo, "nowhere"), dir);
    expect(await integrityDirProblem(repo)).toMatch(/longrun-integrity is a symlink: an integrity stop could not be recorded there/);
    expect(await recordIntegrityStop(repo, "run1", "session x", ["p"])).toMatch(/could not record this integrity stop/);
    rmSync(dir);
    writeFileSync(dir, "x");
    expect(await integrityDirProblem(repo)).toMatch(/is not a directory/);
    rmSync(dir);
  });

  it("the run guard does not count its own integrity records as tampering", async () => {
    const guard = await RunGuard.create(repo, git("rev-parse", "HEAD"), { runId: "run2" });
    expect(await recordIntegrityStop(repo, "run1", "session x", ["something changed"])).toBeNull();
    expect(await exists(await integrityStopPath(repo, "run1"))).toBe(true);
    expect(await guard.problems()).toEqual([]);
    expect(await recordedIntegrityStop(repo, "run2")).toBeNull();
    await expect(integrityStopPath(repo, "../x")).rejects.toThrow(/invalid run id/);
  });
});

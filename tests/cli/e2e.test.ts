import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.ts";
import { loadContract } from "../../src/contract/schema.ts";
import { cleanupTempDirs, makeIo, tempDir, tempRepo, writeContract } from "./helpers.ts";

afterEach(cleanupTempDirs);

const SCRIPT = resolve(import.meta.dirname, "../fixtures/cli/script.yaml");
const SCRIPT_FAIL = resolve(import.meta.dirname, "../fixtures/cli/script-fail.yaml");

function runIdOf(repo: string): string {
  const [id] = readdirSync(join(repo, ".longrun", "runs"));
  if (!id) throw new Error("no run directory");
  return id;
}

describe("plan then build with the scripted backend", () => {
  it("plan --yes writes an approved contract, build passes and writes traces and reports, merge lands a branch", async () => {
    const repo = tempRepo();
    const plan = makeIo({ cwd: repo });
    expect(await main(["plan", "--goal", "Create hello.txt", "--yes", "--backend", "scripted", "--script", SCRIPT], plan.io)).toBe(0);
    expect(plan.stdout()).toContain("Workers (1)");
    expect(plan.stdout()).toContain("owns: hello.txt");
    expect(plan.stdout()).toContain("grep -q hello hello.txt");
    expect(plan.stdout()).toContain("Approved");
    const contract = await loadContract(join(repo, "contract.yaml"));
    expect(contract.status).toBe("approved");
    expect(contract.approved_at).toBeDefined();

    const build = makeIo({ cwd: repo });
    expect(await main(["build", "--backend", "scripted", "--script", SCRIPT], build.io)).toBe(0);
    expect(build.stdout()).toMatch(/^\[\d\d:\d\d\] /m);
    expect(build.stdout()).toContain("passed");
    expect(build.stdout()).toContain("report.html");
    const runId = runIdOf(repo);
    const runDir = join(repo, ".longrun", "runs", runId);
    expect(existsSync(join(runDir, "report.html"))).toBe(true);
    expect(existsSync(join(runDir, "report.md"))).toBe(true);
    const trace = readFileSync(join(repo, ".traces", `${runId}.jsonl`), "utf8").trim().split("\n");
    expect(trace.length).toBeGreaterThan(3);

    const runs = makeIo({ cwd: repo });
    expect(await main(["runs"], runs.io)).toBe(0);
    expect(runs.stdout()).toContain(runId);
    expect(runs.stdout()).toContain("passed");

    const merge = makeIo({ cwd: repo });
    expect(await main(["merge", "--run", runId], merge.io)).toBe(0);
    expect(merge.stdout()).toContain(`longrun/${runId}/result`);
    expect(merge.stdout()).toContain("never pushes");
    const file = execFileSync("git", ["-C", repo, "show", `longrun/${runId}/result:hello.txt`], { encoding: "utf8" });
    expect(file).toContain("hello");

    const report = makeIo({ cwd: repo });
    const html = join(tempDir(), "out.html");
    expect(await main(["report", "--run", runId, "--html", html], report.io)).toBe(0);
    expect(readFileSync(html, "utf8")).toContain("<html");
  });

  it("plan without --yes and without a terminal leaves a draft and says how to approve it", async () => {
    const repo = tempRepo();
    const plan = makeIo({ cwd: repo });
    expect(await main(["plan", "--goal", "Create hello.txt", "--backend", "scripted", "--script", SCRIPT], plan.io)).toBe(0);
    expect((await loadContract(join(repo, "contract.yaml"))).status).toBe("draft");
    expect(plan.stdout()).toContain("longrun approve");
  });

  it("plan on a terminal asks, and only approves on yes", async () => {
    for (const [answer, status] of [
      [true, "approved"],
      [false, "draft"],
    ] as const) {
      const repo = tempRepo();
      const plan = makeIo({ cwd: repo, tty: true, answer });
      expect(await main(["plan", "--goal", "g", "--backend", "scripted", "--script", SCRIPT], plan.io)).toBe(0);
      expect(plan.stdout()).toContain("Approve this contract? [y/N]");
      expect((await loadContract(join(repo, "contract.yaml"))).status).toBe(status);
    }
  });

  it("plan reads the goal from --goal-file and writes to --out", async () => {
    const repo = tempRepo();
    const goalFile = join(tempDir(), "goal.txt");
    writeFileSync(goalFile, "Create hello.txt\n");
    const plan = makeIo({ cwd: repo });
    const out = join(repo, "custom.yaml");
    expect(await main(["plan", "--goal-file", goalFile, "--out", out, "--yes", "--backend", "scripted", "--script", SCRIPT], plan.io)).toBe(0);
    expect(existsSync(out)).toBe(true);
  });

  it("plan needs exactly one of --goal and --goal-file", async () => {
    const repo = tempRepo();
    const c = makeIo({ cwd: repo });
    expect(await main(["plan", "--backend", "scripted", "--script", SCRIPT], c.io)).toBe(2);
    expect(await main(["plan", "--goal", "a", "--goal-file", "b", "--backend", "scripted", "--script", SCRIPT], c.io)).toBe(2);
    expect(c.stderr()).toContain("exactly one of --goal");
  });

  it("plan fails with one clear line when the planner session is missing from the script", async () => {
    const repo = tempRepo();
    const c = makeIo({ cwd: repo });
    expect(await main(["plan", "--goal", "g", "--yes", "--backend", "scripted", "--script", SCRIPT_FAIL], c.io)).toBe(1);
    expect(c.stderr()).toMatch(/^error: /m);
    expect(c.stderr()).not.toContain("    at ");
    expect(existsSync(join(repo, "contract.yaml"))).toBe(false);
  });

  it("build exits 1 when the evaluator fails the result, and says so", async () => {
    const repo = tempRepo();
    writeContract(join(repo, "contract.yaml"), {
      status: "approved",
      checks: [{ id: "greeting", description: "says hello", run: "grep -q hello hello.txt", deliverables: ["hello"] }],
    });
    const build = makeIo({ cwd: repo });
    expect(await main(["build", "--backend", "scripted", "--script", SCRIPT_FAIL], build.io)).toBe(1);
    expect(build.stdout()).toContain("failed");
    expect(build.stdout()).toContain("FAIL  greeting");
    const merge = makeIo({ cwd: repo });
    expect(await main(["merge", "--run", runIdOf(repo)], merge.io)).toBe(1);
    expect(merge.stderr()).toMatch(/^error: /m);
  });
});

describe("report, merge and evaluate argument handling", () => {
  it("require --run and a real run directory", async () => {
    const repo = tempRepo();
    for (const cmd of ["report", "merge", "evaluate"]) {
      const c = makeIo({ cwd: repo });
      expect(await main([cmd], c.io)).toBe(2);
      expect(c.stderr()).toContain("--run <runId> is required");
      const d = makeIo({ cwd: repo });
      expect(await main([cmd, "--run", "nope"], d.io)).toBe(1);
      expect(d.stderr()).toContain('no run "nope"');
      const e = makeIo({ cwd: repo });
      expect(await main([cmd, "--run", "../etc"], e.io)).toBe(2);
    }
  });
});

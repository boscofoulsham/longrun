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
    // The push hint names the verified merge commit and a fully qualified branch, never a short name.
    const resultSha = execFileSync("git", ["-C", repo, "rev-parse", `refs/heads/longrun/${runId}/result`], { encoding: "utf8" }).trim();
    expect(merge.stdout()).toContain(`git push <remote> ${resultSha}:refs/heads/longrun/${runId}/result`);
    const after = readFileSync(join(repo, ".traces", `${runId}.jsonl`), "utf8").trim().split("\n");
    const mergeSpans = after.slice(trace.length).map((l) => JSON.parse(l) as { attributes: Record<string, unknown> });
    expect(mergeSpans.length).toBeGreaterThan(0);
    expect(mergeSpans.some((sp) => sp.attributes["longrun.phase"] === "merge")).toBe(true);
    const file = execFileSync("git", ["-C", repo, "show", `longrun/${runId}/result:hello.txt`], { encoding: "utf8" });
    expect(file).toContain("hello");

    const report = makeIo({ cwd: repo });
    const html = join(tempDir(), "out.html");
    expect(await main(["report", "--run", runId, "--html", html], report.io)).toBe(0);
    expect(readFileSync(html, "utf8")).toContain("<html");
  });

  it("plan writes a sidecar with its spend; build counts it and shows tokens and cost on progress lines", async () => {
    const repo = tempRepo();
    const plan = makeIo({ cwd: repo });
    expect(await main(["plan", "--goal", "Create hello.txt", "--yes", "--backend", "scripted", "--script", SCRIPT], plan.io)).toBe(0);
    const sidecar = JSON.parse(readFileSync(join(repo, "contract.yaml.plan.json"), "utf8"));
    expect(sidecar).toMatchObject({
      format: "longrun.plan/v1",
      goal: "Create hello.txt containing a greeting",
      costUsd: 0.01,
      inputTokens: 1200,
      outputTokens: 300,
      cacheTokens: 0,
      sessions: 1,
    });
    expect(typeof sidecar.model).toBe("string");
    expect(Number.isNaN(Date.parse(sidecar.createdAt))).toBe(false);
    expect(plan.stdout() + plan.stderr()).toMatch(/planner done in 1 attempt, cost \$0\.01/);

    const build = makeIo({ cwd: repo });
    expect(await main(["build", "--backend", "scripted", "--script", SCRIPT], build.io)).toBe(0);
    expect(build.stdout()).toMatch(/worker:writer:r1:s1 accepted.* \(2\.0k in, 400 out, \$0\.02\)/);
    expect(build.stdout()).toMatch(/evaluator:r1:s1 \(1\.0k in, 200 out, \$0\.01\)/);
    const summary = JSON.parse(readFileSync(join(repo, ".longrun", "runs", runIdOf(repo), "summary.json"), "utf8"));
    expect(summary.costByRole.planner).toMatchObject({ costUsd: 0.01, inputTokens: 1200, outputTokens: 300, sessions: 1 });
    expect(summary.totals.costUsd).toBeCloseTo(0.04, 9);
    expect(summary.totals.inputTokens).toBe(1200 + 2000 + 1000);
  });

  it("build ignores a sidecar written for a different goal, or one that is damaged", async () => {
    for (const sidecar of [
      JSON.stringify({ format: "longrun.plan/v1", goal: "something else", costUsd: 1, inputTokens: 1, outputTokens: 1, durationMs: 1, sessions: 1 }),
      "{not json",
      JSON.stringify({ format: "longrun.plan/v1", goal: "Create hello.txt containing a greeting", costUsd: "free" }),
    ]) {
      const repo = tempRepo();
      const plan = makeIo({ cwd: repo });
      expect(await main(["plan", "--goal", "g", "--yes", "--backend", "scripted", "--script", SCRIPT], plan.io)).toBe(0);
      writeFileSync(join(repo, "contract.yaml.plan.json"), sidecar);
      const build = makeIo({ cwd: repo });
      expect(await main(["build", "--backend", "scripted", "--script", SCRIPT], build.io)).toBe(0);
      const summary = JSON.parse(readFileSync(join(repo, ".longrun", "runs", runIdOf(repo), "summary.json"), "utf8"));
      expect(summary.costByRole.planner.sessions).toBe(0);
    }
  });

  it("approve leaves the sidecar alone", async () => {
    const repo = tempRepo();
    const plan = makeIo({ cwd: repo });
    expect(await main(["plan", "--goal", "g", "--backend", "scripted", "--script", SCRIPT], plan.io)).toBe(0);
    const before = readFileSync(join(repo, "contract.yaml.plan.json"), "utf8");
    const approve = makeIo({ cwd: repo });
    expect(await main(["approve", "contract.yaml"], approve.io)).toBe(0);
    expect(readFileSync(join(repo, "contract.yaml.plan.json"), "utf8")).toBe(before);
  });

  it("plan and build document the sidecar in their help", async () => {
    for (const cmd of ["plan", "build"]) {
      const c = makeIo();
      expect(await main([cmd, "--help"], c.io)).toBe(0);
      expect(c.stdout()).toContain(".plan.json");
    }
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

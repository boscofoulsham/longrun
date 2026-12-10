// The committed recording must stay valid, replay to a passing run, and match what the scripted run produces now.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBackend } from "../../src/backends/index.ts";
import { plan } from "../../src/core/planner.ts";
import { mergeRun, newRunId, runBuild } from "../../src/core/orchestrator.ts";
import { ManifestSchema, MANIFEST_FILE, RecordedSessionSchema, SESSIONS_FILE } from "../../src/recording/format.ts";
import { NULL_TRACER } from "../../src/trace/types.ts";
import { runAcceptance } from "../../scripts/acceptance.ts";
import { DEMO_DIR, prepareRepo, runDemoGoal } from "../../scripts/make-demo-recording.ts";

const recordingDir = join(resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."), "examples", "demo-goal", "recording");

let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "demo-recording-test-"));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("committed recording", () => {
  it("has a valid manifest that says it is scripted", async () => {
    const manifest = ManifestSchema.parse(JSON.parse(await readFile(join(recordingDir, MANIFEST_FILE), "utf8")));
    expect(manifest.source).toBe("scripted");
    expect(manifest.notes).toMatch(/not model output/i);
    expect(manifest.goal).toBe((await readFile(join(DEMO_DIR, "goal.md"), "utf8")).trim());
  });

  it("has valid sessions for the planner, three workers and the evaluator", async () => {
    const lines = (await readFile(join(recordingDir, SESSIONS_FILE), "utf8")).split("\n").filter((l) => l !== "");
    const sessions = lines.map((l) => RecordedSessionSchema.parse(JSON.parse(l)));
    expect(sessions.map((s) => s.key).sort()).toEqual(
      ["evaluator:r1:s1", "planner:s1", "worker:cli:r1:s1", "worker:parser:r1:s1", "worker:summary:r1:s1"].sort(),
    );
    expect(sessions.filter((s) => s.role === "worker").every((s) => s.patch.includes("diff --git"))).toBe(true);
  });

  it("has a run.json that records a merged run with a full acceptance pass", async () => {
    const run = JSON.parse(await readFile(join(recordingDir, "run.json"), "utf8")) as {
      status: string;
      source: string;
      acceptance: { passed: number; failed: number; total: number };
      cost: { totalUsd: number | null };
      contract: string;
    };
    expect(run.status).toBe("merged");
    expect(run.source).toBe("scripted");
    expect(run.acceptance.failed).toBe(0);
    expect(run.acceptance.passed).toBe(run.acceptance.total);
    expect(run.cost.totalUsd).toBeNull();
    expect(run.contract).toContain("workers:");
  });

  it("replays through the real harness to a merged run that passes the held-out tests", async () => {
    const repoDir = await prepareRepo(tmp, "replay");
    const backend = await createBackend({ name: "replay", recording: recordingDir });
    const goal = (await readFile(join(DEMO_DIR, "goal.md"), "utf8")).trim();
    const planned = await plan({ repoDir, goal, backend, tracer: NULL_TRACER, model: "claude-sonnet-5-5" });
    const contract = { ...planned.contract, status: "approved" as const, approved_at: new Date().toISOString() };
    const runId = newRunId();
    const built = await runBuild({ repoDir, contract, backend, tracer: NULL_TRACER, defaultModel: "claude-sonnet-5-5", runId });
    expect(built.status).toBe("passed");
    const merged = await mergeRun({ repoDir, runId, tracer: NULL_TRACER });
    expect(merged.status).toBe("merged");
    expect(merged.merge?.passed).toBe(true);
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const checkout = join(tmp, "replay-result");
    await promisify(execFile)("git", ["worktree", "add", "-q", checkout, merged.merge?.into ?? ""], { cwd: repoDir });
    const acceptance = await runAcceptance(checkout);
    expect(acceptance.failed).toBe(0);
    expect(acceptance.total).toBeGreaterThanOrEqual(25);
  }, 180_000);
});

describe("make-demo-recording", () => {
  it("regenerates the committed sessions exactly, so the script and the recording cannot drift apart", async () => {
    const dir = join(tmp, "regenerated");
    const res = await runDemoGoal({
      backend: "scripted",
      source: "scripted",
      model: "claude-sonnet-5-5",
      recordingDir: dir,
      name: "demo-goal-scripted",
      tmpRoot: tmp,
    });
    expect(res.summary.status).toBe("merged");
    expect(res.acceptance.failed).toBe(0);
    // Parallel workers finish in either order and the recorder appends each session as it ends, so the
    // line order can differ between runs. Replay looks sessions up by key, so compare the lines as a set.
    const lines = async (d: string): Promise<string[]> => (await readFile(join(d, SESSIONS_FILE), "utf8")).trim().split("\n").sort();
    expect(await lines(dir)).toEqual(await lines(recordingDir));
  }, 180_000);
});

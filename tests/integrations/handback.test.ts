import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseContract } from "../../src/contract/schema.ts";
import type { CheckRun, ItemVerdict, RoleCost, RunSummary } from "../../src/core/types.ts";
import { appendHandback, buildHandback, HandbackRecordSchema } from "../../src/integrations/handback.ts";

const contract = parseContract(`
version: 1
goal: Add a reminders screen to Snoozly with a parser for bedtime times.
status: approved
deliverables:
  - { id: parser, description: Parse times, owner: parser }
checks:
  - { id: unit, description: Unit tests, run: npm test, deliverables: [parser] }
  - { id: lint, description: Lint, run: npm run lint, deliverables: [parser] }
workers:
  - { id: parser, role: parser, owns: ["src/**"], brief: Build it }
`);

const zero: RoleCost = { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheTokens: 0, sessions: 0, durationMs: 0 };
const run = (checkId: string, command: string, passed: boolean, over: Partial<CheckRun> = {}): CheckRun => ({
  checkId, command, exitCode: passed ? 0 : 1, passed, timedOut: false, durationMs: 1234, outputTail: "", ...over,
});
const verdict = (checkId: string, pass: boolean, evidence: string): ItemVerdict => ({
  checkId, harness: pass ? "pass" : "fail", evaluator: pass ? "pass" : "fail", final: pass ? "pass" : "fail",
  evidence, notesForWorker: "", owners: ["parser"],
});

function summary(over: Partial<RunSummary> = {}): RunSummary {
  return {
    format: "longrun.summary/v1", runId: "20261209-114500-a1b2", goal: contract.goal, backend: "scripted",
    status: "failed", stopReason: "max_rounds", startedAt: "2026-12-09T11:45:00.000Z", endedAt: "2026-12-09T11:50:00.000Z",
    durationMs: 300000, baseCommit: "abc123", integrationBranch: "longrun/20261209-114500-a1b2/integration",
    rounds: [
      {
        round: 1, workers: [], violations: [], mergeOrder: ["parser"],
        checks: [run("unit", "npm test", false), run("lint", "npm run lint", true)],
        verdicts: [verdict("unit", false, "x"), verdict("lint", true, "")],
        evaluatorOk: true, evaluatorSummary: "", passed: false,
      },
      {
        round: 2, workers: [], violations: [], mergeOrder: ["parser"],
        checks: [run("unit", "npm test", false, { outputTail: "boom" }), run("lint", "npm run lint", true, { durationMs: 80 })],
        verdicts: [verdict("unit", false, "Test parse_time\n  fails on  \"25:00\""), verdict("lint", true, "clean")],
        evaluatorOk: true, evaluatorSummary: "", passed: false,
      },
    ],
    costByRole: { planner: zero, worker: zero, evaluator: zero }, totals: zero,
    ...over,
  };
}

const fixedNow = () => new Date("2026-12-09T11:50:30.000Z");
const opts = { model: "claude-sonnet-5-5", now: fixedNow, randomHex: () => "a1b2c3" };

describe("buildHandback", () => {
  it("builds a valid record from the last round", () => {
    const rec = buildHandback(summary(), contract, { ...opts, repo: "alex/snoozly", filesChanged: ["src/time.ts"] });
    expect(HandbackRecordSchema.safeParse(rec).success).toBe(true);
    expect(rec).toMatchObject({
      schema: "markscheme.handback/v1", id: "hb_2026-12-09_a1b2c3", ts: "2026-12-09T11:50:30.000Z",
      agent: "longrun", client: "longrun", model: "claude-sonnet-5-5", repo: "alex/snoozly",
      files_changed: ["src/time.ts"], task: contract.goal,
    });
    expect(rec.claims).toEqual([
      'Check unit failed: Test parse_time fails on "25:00"',
      "Check lint passed (harness and evaluator)",
      "Run status: failed",
      "Stop reason: max_rounds",
    ]);
    expect(rec.tests_run).toEqual([
      { command: "npm test", result: "fail", summary: "exit 1, 1234 ms" },
      { command: "npm run lint", result: "pass", summary: "exit 0, 80 ms" },
    ]);
    expect(rec.commit).toBeUndefined();
  });

  it("records the merge commit and a passing run", () => {
    const s = summary({
      status: "merged", stopReason: "all_checks_passed",
      merge: { into: "longrun/x/result", commit: "deadbeef", checks: [], passed: true },
    });
    const rec = buildHandback(s, contract, opts);
    expect(rec.commit).toBe("deadbeef");
    expect(rec.claims).toContain("Run status: merged");
  });

  it("handles a run with no rounds and a timed out check", () => {
    const empty = buildHandback(summary({ rounds: [], status: "budget_exhausted", stopReason: "budget_cost" }), contract, opts);
    expect(empty.tests_run).toEqual([]);
    expect(empty.claims).toEqual(["Run status: budget_exhausted", "Stop reason: budget_cost"]);

    const s = summary();
    s.rounds[1]!.checks = [run("unit", "npm test", false, { exitCode: null, timedOut: true, durationMs: 5000 })];
    expect(buildHandback(s, contract, opts).tests_run[0]?.summary).toBe("timed out, 5000 ms");
  });

  it("caps the task and long evidence", () => {
    const long = { ...contract, goal: "g".repeat(5000) };
    const s = summary();
    s.rounds[1]!.verdicts = [verdict("unit", false, "e".repeat(5000))];
    const rec = buildHandback(s, long, opts);
    expect(rec.task).toHaveLength(4000);
    expect(rec.claims[0]!.length).toBeLessThanOrEqual(1000);
    expect(HandbackRecordSchema.safeParse(rec).success).toBe(true);
  });

  it("generates ids in the hb_YYYY-MM-DD_<6 hex> format by default", () => {
    const rec = buildHandback(summary(), contract, { model: "m", now: fixedNow });
    expect(rec.id).toMatch(/^hb_2026-12-09_[0-9a-f]{6}$/);
  });

  it("rejects a bad id from the hex source", () => {
    expect(() => buildHandback(summary(), contract, { ...opts, randomHex: () => "zzzzzz" })).toThrow();
  });
});

describe("HandbackRecordSchema", () => {
  const good = buildHandback(summary(), contract, opts);
  it("rejects unknown keys, bad ids and bad results", () => {
    expect(HandbackRecordSchema.safeParse({ ...good, extra: 1 }).success).toBe(false);
    expect(HandbackRecordSchema.safeParse({ ...good, id: "hb_1" }).success).toBe(false);
    expect(HandbackRecordSchema.safeParse({ ...good, schema: "markscheme.handback/v2" }).success).toBe(false);
    expect(HandbackRecordSchema.safeParse({ ...good, tests_run: [{ command: "x", result: "ok" }] }).success).toBe(false);
  });
});

describe("appendHandback", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "longrun-hb-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  it("creates the monthly file and returns its relative path", async () => {
    const rec = buildHandback(summary(), contract, opts);
    const rel = await appendHandback(dir, rec);
    expect(rel).toBe("evals/handbacks/2026-12.jsonl");
    const text = await readFile(join(dir, rel), "utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(JSON.parse(text)).toEqual(rec);
  });

  it("appends: two records make two lines", async () => {
    const a = buildHandback(summary(), contract, opts);
    const b = buildHandback(summary(), contract, { ...opts, randomHex: () => "00ff00" });
    await appendHandback(dir, a);
    await appendHandback(dir, b);
    const lines = (await readFile(join(dir, "evals/handbacks/2026-12.jsonl"), "utf8")).trim().split("\n");
    expect(lines.map((l) => JSON.parse(l).id)).toEqual([a.id, b.id]);
  });

  it("refuses an invalid record without writing", async () => {
    const bad = { ...buildHandback(summary(), contract, opts), id: "nope" };
    await expect(appendHandback(dir, bad)).rejects.toThrow();
    await expect(readFile(join(dir, "evals/handbacks/2026-12.jsonl"), "utf8")).rejects.toThrow();
  });
});

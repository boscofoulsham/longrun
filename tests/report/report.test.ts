import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunSummary } from "../../src/core/types.ts";
import { renderHtml } from "../../src/report/html.ts";
import { loadRun } from "../../src/report/load.ts";
import { renderMarkdown, unmeasuredCostLabel } from "../../src/report/markdown.ts";

const FIX = new URL("../fixtures/report/", import.meta.url).pathname;
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
});

async function fixtureRun() {
  const repo = await mkdtemp(join(tmpdir(), "longrun-report-"));
  dirs.push(repo);
  const runDir = join(repo, ".longrun", "runs", "20261209-demo");
  await mkdir(runDir, { recursive: true });
  await copyFile(join(FIX, "summary.json"), join(runDir, "summary.json"));
  return { repo, runDir };
}

async function loaded() {
  const { repo, runDir } = await fixtureRun();
  await mkdir(join(repo, ".traces"));
  await copyFile(join(FIX, "spans.jsonl"), join(repo, ".traces", "20261209-demo.jsonl"));
  return loadRun(runDir);
}

describe("loadRun", () => {
  it("loads the summary and the trace with exact nanoseconds", async () => {
    const { summary, spans } = await loaded();
    expect(summary.runId).toBe("20261209-demo");
    expect(spans).toHaveLength(9);
    expect(spans.find((s) => s.parent_span_id === null)?.start_time_unix_nano).toBe(1765270800123456789n);
  });

  it("returns no spans when the trace is missing", async () => {
    const { runDir } = await fixtureRun();
    const r = await loadRun(runDir);
    expect(r.spans).toEqual([]);
    expect(r.summary.goal).toContain("CSV");
  });

  it("explains a missing or wrong summary", async () => {
    const { runDir } = await fixtureRun();
    await expect(loadRun(join(runDir, "nope"))).rejects.toThrow(/cannot read run summary/);
    await writeFile(join(runDir, "summary.json"), '{"format":"other"}');
    await expect(loadRun(runDir)).rejects.toThrow(/longrun.summary\/v1/);
  });

  it("names the line of a bad trace", async () => {
    const { repo, runDir } = await fixtureRun();
    await mkdir(join(repo, ".traces"));
    await writeFile(join(repo, ".traces", "20261209-demo.jsonl"), "{bad\n");
    await expect(loadRun(runDir)).rejects.toThrow(/line 1/);
  });
});

describe("renderMarkdown", () => {
  it("contains the key sections and lines", async () => {
    const { summary, spans } = await loaded();
    const md = renderMarkdown(summary, spans);
    expect(md).toContain("Goal: Build a small CSV parser with a command line wrapper");
    expect(md).toContain("Status: merged");
    expect(md).toContain("Stop reason: all_checks_passed");
    expect(md).toContain("Duration: 5m 0s");
    expect(md).toContain("Total cost: $0.5180 (est.)");
    expect(md).toContain("Backend: scripted");
    expect(md).toContain("## Rounds");
    expect(md).toContain("| unit \\| lint | pass | pass | pass |");
    expect(md).toContain("Evaluator: Parser is solid | the CLI help text matches the contract.");
    expect(md).toContain("cli (session 1, unowned): package.json, src/parser.ts");
    expect(md).toContain("Merge order: parser, cli");
    expect(md).toContain("## Cost by role");
    expect(md).toMatch(/\| worker \| 2 \| 80,000 \| 20,000 \| 0 \| \$0\.3600 \(est\.\) \| 4m 30s \|/);
    expect(md).toContain("| total | 4 |");
    expect(md).toContain("## Timeline");
    expect(md).toContain("- +500ms: planner (planner), 40s");
    expect(md).toContain("worker:cli (worker), 2m 30s, failed");
    expect(md).not.toContain("- +0s: longrun");
    expect(md).toContain("## Merge");
    expect(md).toContain("Merged into main at 9f8e7d6");
  });

  it("has no em dash and omits (est.) when nothing is estimated", async () => {
    const { summary, spans } = await loaded();
    const plain = spans.map((s) => ({ ...s, attributes: { ...s.attributes, "longrun.cost_estimated": undefined } }));
    const md = renderMarkdown(summary, plain);
    expect(md).not.toContain("\u2014");
    expect(md).not.toContain("(est.)");
  });

  it("leaves agent text as written and copes with no spans or merge", async () => {
    const { summary } = await loaded();
    const s: RunSummary = { ...summary, goal: "a \u2014 b", merge: undefined };
    const md = renderMarkdown(s, []);
    expect(md).toContain("Goal: a \u2014 b");
    expect(md).toContain("No trace spans were found");
    expect(md).not.toContain("## Merge");
  });
});

describe("renderHtml", () => {
  it("is self-contained with a timeline and dark mode", async () => {
    const { summary, spans } = await loaded();
    const html = renderHtml(summary, spans);
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("prefers-color-scheme:dark");
    expect(html).toContain('class="bar planner"');
    expect(html).toContain('class="bar worker"');
    expect(html).toContain('class="bar evaluator"');
    expect(html).not.toMatch(/<script|<link|src=|https?:\/\//i);
    expect(html).toContain("$0.5180 (est.)");
    expect(html).toContain("unit | lint");
  });

  it("escapes agent-written strings", async () => {
    const { summary, spans } = await loaded();
    const evil = "<script>alert(1)</script></style><img src=x onerror=alert(2)>";
    const bad: RunSummary = {
      ...summary,
      goal: evil,
      backend: evil,
      runId: evil,
      rounds: summary.rounds.map((r) => ({
        ...r,
        evaluatorSummary: evil,
        mergeOrder: [evil],
        violations: [{ workerId: evil, round: 1, session: 1, paths: [evil], reason: "unowned" }],
        verdicts: r.verdicts.map((v) => ({ ...v, checkId: evil })),
      })),
      merge: summary.merge ? { ...summary.merge, into: evil } : undefined,
    };
    const badSpans = spans.map((s) => ({ ...s, attributes: { ...s.attributes, "gen_ai.agent.name": evil } }));
    const html = renderHtml(bad, badSpans);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect((html.match(/<\/style>/g) ?? []).length).toBe(1);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;&lt;/style&gt;");
  });
});

describe("provenance and legends", () => {
  it("says when a run was replayed or scripted, and not for a live backend", async () => {
    const { summary, spans } = await loaded();
    const replay = renderMarkdown({ ...summary, backend: "replay" }, spans);
    expect(replay).toContain("Replayed from a recording: no model was called in this run.");
    expect(renderHtml({ ...summary, backend: "replay" }, spans)).toContain("Replayed from a recording: no model was called in this run.");
    const scripted = renderMarkdown({ ...summary, backend: "scripted" }, spans);
    expect(scripted).toContain("Scripted agents: no model was called in this run.");
    expect(renderHtml({ ...summary, backend: "scripted" }, spans)).toContain("Scripted agents: no model was called in this run.");
    const live = renderMarkdown({ ...summary, backend: "cli" }, spans);
    expect(live).not.toContain("no model was called");
  });

  it("explains the verdict columns once and the n/a at merge", async () => {
    const { summary, spans } = await loaded();
    const md = renderMarkdown(summary, spans);
    const legend = "Harness: the harness ran the check itself. Evaluator: a separate agent's verdict. Final: pass only if both passed.";
    expect(md.split(legend)).toHaveLength(2);
    expect(md.indexOf(legend)).toBeLessThan(md.indexOf("## Cost by role"));
    expect(md).toContain("the evaluator does not run at merge; the harness re-runs every check");
    const html = renderHtml(summary, spans);
    expect(html).toContain(legend.replace("'", "&#39;"));
    expect(html).toContain("the evaluator does not run at merge; the harness re-runs every check");
  });

  it("puts a blank line between the merge table and the n/a note", async () => {
    const { summary, spans } = await loaded();
    const lines = renderMarkdown(summary, spans).split("\n");
    const note = lines.findIndex((l) => l.startsWith("_n/a in the evaluator column"));
    expect(note).toBeGreaterThan(1);
    expect(lines[note - 1]).toBe("");
    expect(lines[note - 2]?.startsWith("|")).toBe(true);
  });

  it("shows cache tokens per role, treating a missing value as 0", async () => {
    const { summary, spans } = await loaded();
    const s: RunSummary = {
      ...summary,
      costByRole: { ...summary.costByRole, worker: { ...summary.costByRole.worker, cacheTokens: 1_234_567 } },
    };
    const md = renderMarkdown(s, spans);
    expect(md).toContain("| Cache tokens |");
    expect(md).toMatch(/\| worker \| 2 \| 80,000 \| 20,000 \| 1,234,567 \|/);
    expect(md).toMatch(/\| planner \| \d+ \| [\d,]+ \| [\d,]+ \| 0 \|/);
    const html = renderHtml(s, spans);
    expect(html).toContain('<th class="num">Cache tokens</th>');
    expect(html).toContain('<td class="num">1,234,567</td>');
  });

  it("shows sub-millisecond sessions as <1 ms rather than 0ms", async () => {
    const { summary, spans } = await loaded();
    const quick = spans.map((s) => (s.name === "invoke_agent" && s.parent_span_id !== null ? { ...s, end_time_unix_nano: s.start_time_unix_nano } : s));
    const md = renderMarkdown(summary, quick);
    expect(md).toContain("(planner), <1 ms");
    expect(md).not.toMatch(/, 0ms/);
    expect(renderHtml(summary, quick)).toContain(", &lt;1 ms");
  });
});

describe("unmeasuredCostLabel", () => {
  it("labels relay as unreported and a zero-cost replay or scripted run as n/a, and leaves real figures alone", () => {
    expect(unmeasuredCostLabel("relay", 0)).toBe("unreported (relay)");
    expect(unmeasuredCostLabel("relay", 1.5)).toBe("unreported (relay)");
    expect(unmeasuredCostLabel("replay", 0)).toBe("n/a (replay)");
    expect(unmeasuredCostLabel("scripted", 0)).toBe("n/a (scripted)");
    expect(unmeasuredCostLabel("replay", 0.01)).toBeNull();
    expect(unmeasuredCostLabel("cli", 0)).toBeNull();
    expect(unmeasuredCostLabel("sdk", 0.25)).toBeNull();
  });
});

describe("verdict evidence, integrity stops and cost display", () => {
  async function failing() {
    const { summary, spans } = await loaded();
    const bad: RunSummary = {
      ...summary,
      rounds: summary.rounds.map((r) => ({
        ...r,
        passed: false,
        verdicts: [
          { checkId: "unit", harness: "fail", evaluator: "pass", final: "fail", evidence: `line one\nline two <b>x</b> ${"y".repeat(900)}`, notesForWorker: "fix the | parser", owners: ["parser"] },
          ...r.verdicts.slice(1),
        ],
      })),
    };
    return { bad, spans };
  }

  it("shows evidence and worker notes for non-passing verdicts only, trimmed", async () => {
    const { bad, spans } = await failing();
    const md = renderMarkdown(bad, spans);
    expect(md).toContain("Not passing:");
    expect(md).toContain("- unit: evidence: line one line two <b>x</b> yyy");
    expect(md).toContain("notes for the worker: fix the | parser");
    expect(md).not.toContain("y".repeat(500));
    expect(md).not.toContain("- cli-help: evidence");
    const html = renderHtml(bad, spans);
    expect(html).toContain("line one line two &lt;b&gt;x&lt;/b&gt;");
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain("notes for the worker: fix the | parser");
    expect(renderMarkdown((await loaded()).summary, spans)).not.toContain("Not passing:");
  });

  it("renders an integrity failure near the top with a plain warning", async () => {
    const { summary, spans } = await loaded();
    const s: RunSummary = {
      ...summary,
      stopReason: "integrity",
      integrity: { step: "worker round 1", problems: ["branch main moved", "<script>x</script>"], restored: ["main"] },
    };
    const md = renderMarkdown(s, spans);
    expect(md).toContain("## Integrity failure");
    expect(md).toContain("Stopped after step: worker round 1");
    expect(md).toContain("Branches restored: main");
    expect(md).toContain("  - branch main moved");
    expect(md.indexOf("## Integrity failure")).toBeLessThan(md.indexOf("## Rounds"));
    const html = renderHtml(s, spans);
    expect(html).toContain("<h2>Integrity failure</h2>");
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(renderMarkdown({ ...s, integrity: { step: "x", problems: [], restored: [] } }, spans)).toContain("Branches restored: none");
    expect(renderMarkdown(summary, spans)).not.toContain("Integrity failure");
  });

  it("shows n/a for cost on replay and scripted runs that reported none, but not otherwise", async () => {
    const { summary, spans } = await loaded();
    const zero = { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheTokens: 0, sessions: 1, durationMs: 0 };
    const free: RunSummary = { ...summary, backend: "replay", costByRole: { planner: zero, worker: zero, evaluator: zero }, totals: zero };
    const md = renderMarkdown(free, spans);
    expect(md).toContain("Total cost: n/a (replay)");
    expect(md).not.toContain("$0.0000");
    expect(renderHtml(free, spans)).toContain("n/a (replay)");
    expect(renderMarkdown({ ...free, backend: "scripted" }, spans)).toContain("Total cost: n/a (scripted)");
    expect(renderMarkdown({ ...free, backend: "cli" }, spans)).toContain("Total cost: $0.0000");
    expect(renderMarkdown({ ...summary, backend: "replay" }, spans)).toContain("Total cost: $0.5180");
  });

  it("shows cost as unreported on relay runs, never $0, in the markdown and HTML reports", async () => {
    const { summary, spans } = await loaded();
    const zero = { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheTokens: 0, sessions: 1, durationMs: 0 };
    const relay: RunSummary = { ...summary, backend: "relay", costByRole: { planner: zero, worker: zero, evaluator: zero }, totals: zero };
    const md = renderMarkdown(relay, spans);
    expect(md).toContain("Total cost: unreported (relay)");
    expect(md).not.toContain("$0.0000");
    expect(renderHtml(relay, spans)).toContain("unreported (relay)");
    expect(renderHtml(relay, spans)).not.toContain("$0.0000");
  });

  it("takes the cost table time from the trace, formatted like the timeline", async () => {
    const { summary, spans } = await loaded();
    const lying: RunSummary = { ...summary, costByRole: { ...summary.costByRole, planner: { ...summary.costByRole.planner, durationMs: 999_000 } } };
    const md = renderMarkdown(lying, spans);
    expect(md).toMatch(/\| planner \| 1 \| 12,000 \| 3,000 \| 0 \| \$0\.1080 \(est\.\) \| 40s \|/);
    const quick = spans.map((s) => (s.name === "invoke_agent" && s.parent_span_id !== null ? { ...s, end_time_unix_nano: s.start_time_unix_nano } : s));
    expect(renderMarkdown(summary, quick)).toMatch(/\| planner .* \| <1 ms \|/);
    expect(renderMarkdown(lying, [])).toMatch(/\| planner .* \| 16m 39s \|/);
  });

  it("takes the planner's time from the summary when the run trace has no planner spans", async () => {
    const { summary, spans } = await loaded();
    const plannerIds = new Set(spans.filter((s) => s.attributes["gen_ai.agent.name"] === "planner" || s.attributes["longrun.role"] === "planner").map((s) => s.span_id));
    const noPlanner = spans.filter((s) => !plannerIds.has(s.span_id) && !(s.parent_span_id !== null && plannerIds.has(s.parent_span_id)));
    expect(noPlanner.length).toBeLessThan(spans.length);
    const slow: RunSummary = { ...summary, costByRole: { ...summary.costByRole, planner: { ...summary.costByRole.planner, durationMs: 125_000 } } };
    expect(renderMarkdown(slow, noPlanner)).toMatch(/\| planner .* \| 2m 5s \|/);
  });
});

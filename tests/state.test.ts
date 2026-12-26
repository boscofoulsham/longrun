import { describe, expect, it } from "vitest";
import { decide, roundsWithoutProgress } from "../src/engine/governor.ts";
import { foldEvents, nextSteps } from "../src/engine/state.ts";
import type { ClaimResult, EventBody, Plan, PlanNode, RunEvent } from "../src/types.ts";

const node = (id: string, more: Partial<PlanNode> = {}): PlanNode => ({ id, title: id, task: id, needs: [], difficulty: "normal", writes: [], ...more });
const plan = (nodes: PlanNode[]): Plan => ({ version: 2, goal: "g", type: "code", summary: "s", assumptions: [], protect: [], nodes, done: [{ id: "d", claim: "c" }] });
const log = (bodies: EventBody[], minutes = 1): RunEvent[] => bodies.map((b, i) => ({ ...b, seq: i + 1, at: new Date(i * minutes * 60_000).toISOString() }));
const start = (nodes: PlanNode[]): EventBody[] => [
  { kind: "run.created", goal: "g", type: "code", base: "b", branch: "longrun/x", title: "g" },
  { kind: "plan.proposed", plan: plan(nodes), hash: "h", notes: [] },
  { kind: "run.approved", hash: "h", by: "me" },
];
const done = (id: string, outcome: string | null = null): EventBody => ({ kind: "node.done", node: id, commit: "c", summary: "s", outcome, files: [] });
const failed = (id: string): EventBody => ({ kind: "node.failed", node: id, attempt: 2, reason: "r", final: true });
const next = (nodes: PlanNode[], ...more: EventBody[]) => nextSteps(foldEvents(log([...start(nodes), ...more])));
const ids = (n: { id: string }[]) => n.map((x) => x.id);

describe("the graph", () => {
  it("starts independent steps together and waits for needs", () => {
    const g = [node("a"), node("b"), node("c", { needs: ["a", "b"] })];
    expect(ids(next(g).ready)).toEqual(["a", "b"]);
    expect(ids(next(g, done("a")).ready)).toEqual(["b"]);
    expect(ids(next(g, done("a"), done("b")).ready)).toEqual(["c"]);
  });
  it("runs a failure branch, and blocks what needed the failed step, all the way down", () => {
    const g = [node("a"), node("plan-b", { when: { node: "a", is: "failed" } }), node("c", { needs: ["a"] }), node("d", { needs: ["c"] })];
    const n = next(g, failed("a"));
    expect(ids(n.ready)).toEqual(["plan-b"]);
    expect(ids(n.blocked)).toEqual(["c", "d"]);
    expect(ids(next(g, done("a")).skip)).toEqual(["plan-b"]);
  });
  it("after a pause, tries a failed step again with all that hung on it, unless its fallback already ran", () => {
    const g = [node("live"), node("archive", { when: { node: "live", is: "failed" } }), node("chart", { when: { node: "live", is: "done" } }), node("post", { needs: ["chart"] })];
    const skip = (id: string): EventBody => ({ kind: "node.skipped", node: id, reason: "r" });
    const again: EventBody[] = [{ kind: "run.finished", status: "paused", result: "" }, { kind: "run.resumed", reason: "asked" }];
    const settled = foldEvents(log([...start(g), failed("live"), skip("chart"), skip("post"), done("archive"), ...again]));
    expect([...settled.nodes.values()].map((n) => n.status)).toEqual(["failed", "done", "skipped", "skipped"]);
    const open = foldEvents(log([...start(g), failed("live"), skip("chart"), skip("post"), ...again]));
    expect([...open.nodes.values()].map((n) => n.status)).toEqual(["pending", "pending", "pending", "pending"]);
  });
  it("lets two branches meet again: one taken, one skipped", () => {
    const g = [node("a"), node("x", { when: { node: "a", outcome: "x" } }), node("y", { when: { node: "a", outcome: "y" } }), node("end", { needs: ["x", "y"] })];
    const skipped: EventBody = { kind: "node.skipped", node: "y", reason: "r" };
    expect(ids(next(g, done("a", "X"), skipped, done("x")).ready)).toEqual(["end"]);
  });
  it("ignores an approval for a different plan", () => {
    const s = foldEvents(log([...start([node("a")]).slice(0, 2), { kind: "run.approved", hash: "other", by: "me" }]));
    expect(s.approved).toBe(false);
  });
  it("does not count time spent waiting for a person or switched off", () => {
    const s = foldEvents(log([...start([node("a")]), { kind: "note", text: "" }, { kind: "run.resumed", reason: "" }, { kind: "note", text: "" }], 10));
    expect(s.spent.activeMs).toBe(30 * 60_000);
  });
  it("gives a run a person restarts a fresh budget, but not one that crashed", () => {
    const used: EventBody = { kind: "session", role: "builder", model: "m", lab: "l", reason: "", ok: true, durationMs: 1, usage: { inputTokens: 5, cachedTokens: 0, outputTokens: 5, costUsd: null, known: true } };
    const resumed: EventBody = { kind: "run.resumed", reason: "" };
    expect(foldEvents(log([...start([node("a")]), used, resumed])).spent.tokens).toBe(10);
    expect(foldEvents(log([...start([node("a")]), used, { kind: "run.finished", status: "paused", result: "" }, resumed])).spent.tokens).toBe(0);
  });
});

describe("the governor", () => {
  const gate = (round: number, bad: number): EventBody => ({
    kind: "gate", round, commit: "c", passed: false,
    claims: Array.from({ length: bad }, (_, i): ClaimResult => ({ id: `c${i}`, claim: "", verdict: "refuted", evidence: "", checker: "" })),
  });
  const after = (...bad: number[]) => decide(foldEvents(log([...start([node("a")]), ...bad.map((b, i) => gate(i + 1, b))]))).action;
  it("counts rounds without progress, not rounds", () => {
    expect(roundsWithoutProgress([5, 4, 3, 2])).toBe(0);
    expect(roundsWithoutProgress([3, 5, 3])).toBe(2);
  });
  it("repairs while it helps, then switches, replans and stops", () => {
    expect(after(3)).toBe("repair");
    expect(after(3, 2)).toBe("repair");
    expect(after(3, 3)).toBe("switch");
    expect(after(3, 3, 3)).toBe("replan");
    expect(after(3, 3, 3, 3)).toBe("stop");
  });
  it("sees progress when commands start to pass and judged claims are looked at for the first time", () => {
    const round = (n: number, verdicts: string) => ({ kind: "gate", round: n, commit: "c", passed: false, claims: [...verdicts].map((v, i): ClaimResult => ({ id: `c${i}`, claim: "", evidence: "", checker: "", verdict: v === "v" ? "verified" : v === "s" ? "skipped" : "refuted" })) }) as const;
    const s = foldEvents(log([...start([node("a")]), round(1, "rsss"), round(2, "vrrr"), round(3, "vvrr"), round(4, "vvvr")]));
    expect(decide(s).action).toBe("repair");
  });
  it("stops at the round limit even with slow progress", () => {
    expect(after(9, 8, 7, 6, 5, 4)).toBe("stop");
  });
});

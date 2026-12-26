import { expect, test } from "vitest";
import { lessonsFrom } from "../src/lessons.ts";
import type { ClaimResult, EventBody, RunEvent, RunState, Usage, Verdict } from "../src/types.ts";

const usage: Usage = { inputTokens: 1, cachedTokens: 0, outputTokens: 1, costUsd: null, known: true };
const state = { nodes: new Map() } as unknown as RunState;
const run = (...bodies: EventBody[]): string[] =>
  lessonsFrom(state, bodies.map((b, i): RunEvent => ({ ...b, seq: i + 1, at: "2026-12-26T10:00:00Z" })), "demo", "2026-12-26");
const claim = (id: string, text: string, verdict: Verdict, evidence = "SECRET FILE CONTENT"): ClaimResult => ({ id, claim: text, verdict, evidence, checker: "command" });
const gate = (round: number, ...claims: ClaimResult[]): EventBody => ({ kind: "gate", round, commit: "abc", claims, passed: claims.every((c) => c.verdict === "verified") });
const session = (model: string, lab: string, failure?: "limit" | "auth"): EventBody =>
  ({ kind: "session", role: "builder", node: "a", model, lab, reason: "", ok: !failure, usage, durationMs: 1, ...(failure ? { failure: { kind: failure, message: "private text" } } : {}) });

test("a smooth run, and one ordinary repair, teach nothing", () => {
  expect(run(session("one", "lab-a"), gate(1, claim("t", "tests pass", "verified")))).toEqual([]);
  expect(run(gate(1, claim("t", "tests pass", "refuted")), gate(2, claim("t", "tests pass", "verified")))).toEqual([]);
});

test("a repeated failure says what came before it passed, and never quotes evidence", () => {
  const out = run(
    gate(1, claim("t", "tests pass", "refuted")), session("one", "lab-a"), gate(2, claim("t", "tests pass", "refuted")),
    { kind: "governor", decision: "switch", reason: "SECRET FILE CONTENT" }, session("two", "lab-b"), gate(3, claim("t", "tests pass", "verified"))
  );
  expect(out).toEqual(['[observed] 2026-12-26 demo: the check "tests pass" failed in 2 rounds; what came before it passed was switching model on two.']);
});

test("a lab limit says which model carried on; a sign-in problem is not called a limit", () => {
  const limited: EventBody = { kind: "lab.limited", lab: "lab-a", until: "2026-12-26T11:00:00Z", message: "private text" };
  expect(run(session("one", "lab-a", "limit"), limited, session("two", "lab-b"))).toEqual([
    "[observed] 2026-12-26 demo: lab-a hit its usage limit part-way through; the run went on with two (lab-b)."
  ]);
  expect(run(session("one", "lab-a", "auth"), limited)[0]).toContain("sign-in or credit");
});

test("a broken done command is reported once, as broken rather than as failing work", () => {
  const broken = claim("lint", "lint is clean", "unproven", "cannot start (exit 127): linter");
  const out = run(gate(1, broken), gate(2, broken));
  expect(out).toHaveLength(1);
  expect(out[0]).toContain('the done command for "lint is clean" could not start');
});

test("wording that looks personal is replaced by the id, and there are at most three", () => {
  const texts = ["the letter to Jane Example is kind", "mail a@example.com is listed", "call 020 7946 0000 works", "ok"];
  const bad = texts.map((t, i) => claim(`c${i}`, t, "refuted"));
  const out = run(gate(1, ...bad), gate(2, ...bad));
  expect(out).toHaveLength(3);
  expect(out.join()).not.toMatch(/Jane|example\.com|7946/);
  expect(out[0]).toContain('"c0" failed in 2 rounds and never passed');
});

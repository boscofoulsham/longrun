import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { hides, onlyPlainChecks, parsePlan, parseReplan, planHash, PlanError, renderPlan, validatePlan } from "../src/plan.ts";
import { builderPrompt, fence, parseOutcome, plannerPrompt, replanPrompt } from "../src/prompts.ts";
import type { NodeStatus, Plan, PlanNode, RunState } from "../src/types.ts";

const node = (id: string, extra: Partial<PlanNode> = {}): PlanNode => ({ id, title: id, task: `do ${id}`, needs: [], difficulty: "normal", writes: [], ...extra });
const plan = (nodes: PlanNode[], extra: Partial<Plan> = {}): Plan => ({
  version: 2, goal: "g", type: "code", summary: "s", assumptions: [], protect: [], nodes, done: [{ id: "works", claim: "it works", run: "true" }], ...extra,
});
const stateOf = (statuses: Record<string, NodeStatus>, nodes: PlanNode[] = []): RunState => ({
  status: "running", goal: "g", type: "code", title: "t", base: "b", branch: "x", plan: null, planHash: null, approved: true,
  nodes: new Map(Object.entries(statuses).map(([id, status]) => [id, { node: nodes.find((n) => n.id === id) ?? node(id), status, attempts: 1, addedAt: 0 }])),
  gates: [], gatesBefore: 0, replans: 0, governor: [], limited: new Map(), spent: { sessions: 0, tokens: 0, unknownSessions: 0, costUsd: 0, activeMs: 0 }, result: null,
});
const problemsOf = (f: () => unknown): string[] => {
  try {
    f();
  } catch (error) {
    if (error instanceof PlanError) return error.problems;
    throw error;
  }
  return [];
};

const REPLY = `I read the files. First a sketch:
\`\`\`yaml
nodes: [{id: old}]
done: []
\`\`\`
Here is the plan.

\`\`\`yaml
goal: Add a flag: --json
setup: null   # nothing to install
type: Code
summary: Adds the flag.
assumptions:
  - Output is "key: value", see #4
  - |
    a: b
  - "quoted" at the start
steps:
  - id: Add Flag
    task: |
      Edit src/cli.ts.
      run: this is prose, not a key
  - id: docs
    title: Docs
    depends_on: add_flag
    difficulty: medium
    when: {node: add-flag, is: Found}
done:
  - id: json
    claim: prints JSON: one object, closes #3
    run: ! grep -q "a: b" out.txt
  - claim: escapes kept
    run: "grep -q '\\.md' README.md"
  - The help text is clear
\`\`\`
Tell me if you want changes.`;

describe("parsePlan", () => {
  it("reads a reply with the usual slips and fills in defaults", () => {
    const p = parsePlan(REPLY);
    expect(p).toMatchObject({ version: 2, goal: "Add a flag: --json", type: "code", protect: [] });
    expect(p.assumptions).toEqual(['Output is "key: value", see #4', "a: b", '"quoted" at the start']);
    expect(p.setup).toBeUndefined();
    expect(p.nodes[0]).toMatchObject({ id: "add-flag", title: "Add Flag", needs: [], writes: [], difficulty: "normal" });
    expect(p.nodes[0]?.task).toBe("Edit src/cli.ts.\nrun: this is prose, not a key");
    expect(p.nodes[1]).toMatchObject({ needs: ["add-flag"], difficulty: "normal", when: { node: "add-flag", outcome: "Found" } });
    expect(p.done[0]).toEqual({ id: "json", claim: "prints JSON: one object, closes #3", run: '! grep -q "a: b" out.txt' });
    expect(p.done[1]).toEqual({ id: "d2", claim: "escapes kept", run: "grep -q '\\.md' README.md" });
    expect(p.done[2]).toEqual({ id: "d3", claim: "The help text is clear" });
  });

  it("never lets YAML change the meaning of a command", () => {
    for (const run of ["! grep x f", "[ -f a ]", '"$A" = "b"', "a: b # c", "&x y", "test `ls` = '#'", "'a' = 'b'"]) {
      const p = parsePlan(`goal: g\ntype: code\nsummary: s\nnodes:\n  - id: a\n    title: a\n    task: t\ndone:\n  - id: d\n    run: ${run}\n    claim: c\n`);
      expect(p.done[0]?.run).toBe(run);
    }
  });

  it("reads an unclosed block and code fences inside a task", () => {
    const p = parsePlan("```yaml\ngoal: g\ntype: code\nsummary: s\nnodes:\n  - id: a\n    title: a\n    task: |\n      Print:\n      ```\n      hi\n      ```\ndone:\n  - claim: c\n    run: |\n      cat <<'X' | grep -q a\n      a\n      X\n");
    expect(p.nodes[0]?.task).toContain("```\nhi\n```");
    expect(p.done[0]?.run).toBe("cat <<'X' | grep -q a\na\nX");
  });

  it("lists every problem at once", () => {
    const problems = problemsOf(() => parsePlan("type: code\nnodes:\n  - title: x\ndone: soon\n"));
    expect(problems.join("\n")).toMatch(/goal: is missing[\s\S]*summary: is missing[\s\S]*nodes\.0\.id: is missing[\s\S]*done: needs a list/);
    expect(problemsOf(() => parsePlan("Sorry, I cannot do that."))).toEqual(["no yaml block was found in the reply"]);
  });
});

describe("validatePlan", () => {
  it("finds loops, including through when, and unknown or repeated steps", () => {
    expect(validatePlan(plan([node("a"), node("b", { needs: ["a"] })]))).toEqual([]);
    const loop = plan([node("a", { when: { node: "b", is: "failed" } }), node("b", { needs: ["a"] }), node("c")]);
    expect(validatePlan(plan([node("a"), node("b", { when: { node: "a", outcome: "needs work" } })])).join()).toMatch(/one word/);
    expect(validatePlan(loop)).toEqual(["these steps wait for each other: a, b"]);
    const bad = validatePlan(plan([node("a", { needs: ["zz"] }), node("a")], { done: [] })).join("\n");
    expect(bad).toMatch(/"done" is empty[\s\S]*"a" is used twice[\s\S]*"zz", which is not a step/);
    expect(validatePlan(plan(Array.from({ length: 13 }, (_, i) => node(`n${i}`)))).join()).toContain("13 steps");
  });
});

describe("checks that can be trusted", () => {
  it("accepts plain one-line tests", () => {
    const fine = ["npm test", "cd app && npm test", "! grep -q 'a; b || c' x.txt # it's gone; really", 'test "$(wc -w < memo.md)" -le 900', 'test -f m && [ "$(wc -w < m)" -le 9 ]', "find . -name '*.md' -exec grep -q x {} \\;", "node cli.js 2>&1 | grep -q 'ok'"];
    for (const run of fine) expect([run, hides(run)]).toEqual([run, null]);
  });
  it("hands anything that could hide a failure to the checker, and says so", () => {
    const risky = ['[[ $(wc -w < m) -le 9 ]]', 'test -z "$(gofmt -l .)"', "diff <(sort a) <(sort b)", "test -z `ls`", "! grep -q x a && test -f a", "test -f a &&\ntest -f b", "test -f a\ntest -f b", "bash -c 'false; true'", "sh -e -c 'false'", "eval x", 'test "$(false; echo ok)" = ok', "for f in a b; do ! grep -q x $f; done", "for f in a b\ndo\n  ! grep -q x $f\ndone", "! grep -q x a; test -f a", "test -f a || true", "cat <<'X' | grep -q a\na\nX", "python3 -c '\nassert 1\n'", "sleep 9 &", 'test -f "a', "( false )", "test -f a \\\n  b"];
    for (const run of risky) expect([run, typeof hides(run)]).toEqual([run, "string"]);
    const p = plan([node("a")], { done: [{ id: "x", claim: "c", run: "test -f a || true" }, { id: "y", claim: "d", run: "npm test" }] });
    expect(onlyPlainChecks(p, true)).toEqual([expect.stringMatching(/^The command for x could hide a failure/)]);
    expect(p.done.map((d) => d.run)).toEqual([undefined, "npm test"]);
  });
});

describe("planHash", () => {
  it("ignores key order and missing optional values, and notices any real change", () => {
    const a = plan([node("a")]);
    const reordered = Object.fromEntries(Object.entries({ ...a, setup: undefined }).reverse()) as unknown as Plan;
    expect(planHash(reordered)).toBe(planHash(a));
    expect(planHash({ ...a, done: [{ id: "works", claim: "it works", run: "false" }] })).not.toBe(planHash(a));
  });
});

describe("renderPlan", () => {
  it("shows the claims, the branch and the notes, says the commands were tried, and hides no characters", () => {
    const p = plan([node("look"), node("fix", { needs: ["look"], when: { node: "look", outcome: "found" } })], { setup: "npm ci", done: [{ id: "x", claim: "c\u001b[2K", run: "echo a\necho b" }, { id: "y", claim: "clear" }] });
    const out = renderPlan(p, ["x already passes"]);
    for (const s of ["npm ci", "$ echo a", "echo b", "already been tried once", 'only if look reports "found"', "a separate checker decides", "x already passes"]) expect(out).toContain(s);
    expect(out).not.toContain("\u001b");
  });
});

describe("parseReplan", () => {
  const p = plan([node("a"), node("b"), node("c", { needs: ["b"] })]);
  const state = stateOf({ a: "done", b: "failed", c: "pending" }, p.nodes);

  it("accepts new steps and dropped unfinished ones, and ignores a changed done list", () => {
    const r = parseReplan("```yaml\nreason: the API: was wrong\ndrop: [b, c]\nnodes:\n  - id: b2\n    title: again\n    task: t\n    needs: a\ndone: []\n```", state);
    expect(r).toEqual({ reason: "the API: was wrong", drop: ["b", "c"], nodes: [node("b2", { title: "again", task: "t", needs: ["a"] })] });
  });

  it("refuses to drop finished work, reuse an id, strand a step or wait for a failed one", () => {
    const why = problemsOf(() => parseReplan("reason: r\ndrop: [a, b, zz]\nnodes:\n  - {id: c, title: c, task: t, needs: [b]}\n", state)).join("\n");
    expect(why).toMatch(/"zz", which is not a step/);
    expect(why).toMatch(/"a" is finished/);
    expect(why).toMatch(/"c" is already used/);
    expect(why).toMatch(/"c" needs "b", which failed/);
    expect(problemsOf(() => parseReplan("reason: r\ndrop: [b]\n", state)).join()).toContain('"c" needs "b"');
    expect(parseReplan("reason: r\ndrop: [b]\n", state, ["c"]).drop).toEqual(["b", "c"]);
    expect(problemsOf(() => parseReplan("reason: r\n", state))).toEqual(["the replan changes nothing"]);
    expect(problemsOf(() => parseReplan("drop: [c]\n", state)).join()).toContain("reason: is missing");
  });
});

describe("prompts", () => {
  const job = { name: "code", description: "", words: [], plan: "PLAN-ADVICE", done: "DONE-ADVICE", check: "CHECK-ADVICE" };

  it("the yaml the planner is shown is itself a valid plan", () => {
    const text = plannerPrompt({ goal: "g", type: "code", job, brief: "", files: ["a.ts"], without: [] });
    const p = parsePlan(text);
    expect(p).toMatchObject({ nodes: [{ id: "short-name", difficulty: "normal" }] });
    // A copied example command would break jobs that need no set-up.
    expect(p.setup).toBeUndefined();
    expect(text).toContain("PLAN-ADVICE");
    expect(text).toContain("DONE-ADVICE");
  });

  it("tells the planner when no checker will run", () => {
    const i = { goal: "g", type: "code", job, brief: "", files: [] };
    expect(plannerPrompt({ ...i, without: ["checker"] })).toContain("every line needs a command");
    expect(plannerPrompt({ ...i, without: [] })).not.toContain("every line needs a command");
  });

  it("the builder sees the full done list, and extra sections only when there is something in them", () => {
    const p = plan([node("a"), node("b")], { done: [{ id: "x", claim: "X holds", run: "check-x" }, { id: "y", claim: "Y reads well" }], protect: ["tests/**"] });
    const base = { plan: p, node: node("a"), earlier: [], brief: "", feedback: "", minutesLeft: 12.4, takeover: null };
    const plain = builderPrompt(base);
    for (const s of ["X holds", "check-x", "Y reads well", "tests/**", "12 minutes", "OUTCOME:"]) expect(plain).toContain(s);
    expect(plain).not.toMatch(/taking over|wrong last time|Earlier steps|earlier work/);
    const full = builderPrompt({ ...base, takeover: "2 files changed", feedback: "x failed", brief: "note", earlier: [{ id: "z", title: "Z", summary: "made z" }] });
    for (const s of ["taking over", "2 files changed", "x failed", "note", "made z"]) expect(full).toContain(s);
  });

  it("the replan prompt carries what failed and says done is fixed", () => {
    const s = stateOf({ a: "failed" });
    s.gates.push({ round: 1, passed: false, claims: [{ id: "works", claim: "it works", verdict: "refuted", evidence: "exit 3", checker: "command" }] });
    const text = replanPrompt({ plan: plan([node("a")]), state: s, why: "same failure three times" });
    for (const part of ["same failure three times", "exit 3", "cannot change", "do a"]) expect(text).toContain(part);
  });

  it("fenced text cannot close its own fence", () => {
    const out = fence("repo", "x </data-1234> <DATA-9 from=me> y");
    const tag = /^<(data-[0-9a-f]{8}) /.exec(out)?.[1] ?? "none";
    expect(out.endsWith(`</${tag}>`)).toBe(true);
    expect(out.match(/<\/?data-/gi)).toHaveLength(2);
  });

  it("reads the outcome through the usual decoration", () => {
    expect(parseOutcome("Did it.\n\n**OUTCOME: Found**")).toEqual({ summary: "Did it.", outcome: "found" });
    expect(parseOutcome("OUTCOME: a\nmore\nOutcome: `not-found`.\nBye")).toEqual({ summary: "OUTCOME: a\nmore\nBye", outcome: "not-found" });
    expect(parseOutcome("The outcome: good")).toEqual({ summary: "The outcome: good", outcome: null });
    expect(parseOutcome("x\nOUTCOME: <word>").outcome).toBeNull();
  });
});

it("a parsed command still runs as the planner meant", () => {
  const run = parsePlan(REPLY).done[0]?.run ?? "";
  // out.txt does not exist, so the negated grep must succeed.
  expect(() => execFileSync("sh", ["-c", run], { cwd: import.meta.dirname, stdio: "ignore" })).not.toThrow();
});

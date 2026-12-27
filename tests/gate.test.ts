import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test } from "vitest";
import { FakeAdapter } from "../src/adapters/fake.ts";
import { registerAdapter } from "../src/adapters/index.ts";
import { checkBaseline, runGate } from "../src/gate.ts";
import type { GateInput, GateOutput } from "../src/gate.ts";
import type { AgentRequest, AgentResult, DoneItem, Plan } from "../src/types.ts";

let repo = "";
let dir = "";
let logDir = "";
let asked: AgentRequest[] = [];
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd, encoding: "utf8" }).trim();

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "longrun-gate-"));
  [repo, dir, logDir] = [join(root, "repo"), join(root, "check"), join(root, "logs")];
  git(root, "init", "-q", "repo");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "first");
  git(repo, "worktree", "add", "-q", "--detach", dir);
  asked = [];
});

/** What the built-in checker replies. */
function replies(answer: string | Partial<AgentResult> | (() => string)): void {
  registerAdapter(new FakeAdapter("stub", (_ref, req) => {
    asked.push(req);
    const a = typeof answer === "function" ? answer() : answer;
    return typeof a === "string" ? { text: a } : a;
  }));
}
type Said = { id: string; verdict: string; evidence: string };
const lines = (claims: Said[], task = "complete |"): string => ["Looked.", ...claims.map((c) => `CLAIM ${c.id} | ${c.verdict} | ${c.evidence}`), `TASK | ${task}`].join("\n");
const plan = (...done: DoneItem[]): Plan => ({ version: 2, goal: "Write a.txt", type: "code", summary: "", assumptions: [], protect: [], nodes: [], done });
const RUNS: DoneItem = { id: "runs", claim: "the file is there", run: "test -f a.txt" };
const TONE: DoneItem = { id: "tone", claim: "the tone is friendly" };
const gate = (p: Plan, more: Partial<GateInput> = {}): Promise<GateOutput> => runGate({
  plan: p, dir, commit: git(dir, "rev-parse", "HEAD"), summary: "It is finished, trust me.", files: ["a.txt"], builderLab: "lab-a", builderModel: "one",
  checker: { ref: { id: "stub", adapter: "stub", lab: "lab-b" }, reason: "another lab" }, markscheme: null, timeoutMs: 10_000, logDir, ...more
});
const verdicts = (o: GateOutput): Record<string, string> => Object.fromEntries(o.claims.map((c) => [c.id, c.verdict]));
const fake = (mode: string): string[] => [process.execPath, join(import.meta.dirname, "fakes/markscheme.mjs"), mode];

test("a failing or broken command stops the gate before a checker is paid for", async () => {
  replies(lines([]));
  const out = await gate(plan({ id: "bad", claim: "x", run: "echo why it broke >&2; exit 3" }, { id: "gone", claim: "y", run: "no-such-tool-here" }, RUNS, TONE));
  expect(verdicts(out)).toEqual({ bad: "refuted", gone: "unproven", runs: "verified", tone: "skipped" });
  expect(out.claims[0]!.evidence).toContain("why it broke");
  expect(out.claims[1]!.evidence).toMatch(/^cannot start \(exit 127\)/);
  expect(asked).toEqual([]);
  expect(out.sessions).toEqual([]);
});

test("a command that hangs is stopped and is not a pass", async () => {
  const out = await gate(plan({ id: "slow", claim: "x", run: "sleep 30" }), { timeoutMs: 300 });
  expect(out.claims[0]).toMatchObject({ verdict: "unproven", evidence: expect.stringContaining("timed out") });
});

test("what a command leaves behind does not reach the next command or the checker; setup's files stay", async () => {
  replies(lines([]));
  writeFileSync(join(dir, "from-setup.txt"), "keep");
  const mess = "echo x > 'new file.txt'; mkdir -p d; echo y > d/z; echo changed > a.txt; git add -A; git -c user.name=t -c user.email=t@localhost commit -qm sneaky";
  const out = await gate(plan({ id: "mess", claim: "x", run: mess }, { id: "clean", claim: "y", run: "test ! -e 'new file.txt' && test ! -e d/z && grep -q one a.txt && test -f from-setup.txt" }));
  expect(verdicts(out)).toEqual({ mess: "verified", clean: "verified" });
  expect(git(dir, "status", "--porcelain")).toBe("?? from-setup.txt");
  expect(git(dir, "log", "--oneline").split("\n")).toHaveLength(1);
});

test("nothing is ever cleaned in a person's own checkout", async () => {
  await checkBaseline(plan({ id: "a", claim: "x", run: "echo mine > notes.txt" }), repo, 5000, logDir);
  expect(existsSync(join(repo, "notes.txt"))).toBe(true);
});

test("the checker sees the claims but is told the summary is unproven, and its evidence is kept", async () => {
  replies(lines([{ id: "tone", verdict: "Verified", evidence: 'a.txt:1 "one"' }]));
  const out = await gate(plan(RUNS, TONE));
  expect(verdicts(out)).toEqual({ runs: "verified", tone: "verified" });
  expect(out.claims[1]).toMatchObject({ evidence: 'a.txt:1 "one"', checker: "builtin:stub" });
  expect(asked[0]).toMatchObject({ role: "checker", access: "read", cwd: dir });
  expect(asked[0]!.prompt).toMatch(/unproven:\n<data-[^>]*>\nIt is finished, trust me\./);
  expect(out.sessions).toHaveLength(1);
});

test("answers that are missing, unreadable or without evidence are never a pass", async () => {
  replies(lines([{ id: "tone", verdict: "verified", evidence: "" }]));
  expect(verdicts(await gate(plan(TONE, { id: "other", claim: "z" })))).toEqual({ tone: "skipped", other: "skipped" });
  // Asked once more, and then nobody has checked: the work is not sent back for the checker's bad form.
  asked.length = 0;
  replies("Everything looks great, verified!");
  expect(verdicts(await gate(plan(RUNS)))).toEqual({ runs: "verified", task: "skipped" });
  expect(asked).toHaveLength(2);
  replies("| CLAIM `tone` | Verified. | a.txt:1 \"a | b\" |\n- **TASK** | complete | all there");
  expect((await gate(plan(TONE))).claims).toMatchObject([{ id: "tone", verdict: "verified", evidence: 'a.txt:1 "a | b"' }]);
  replies(lines([{ id: "tone", verdict: "verified", evidence: "a" }, { id: "tone", verdict: "refuted", evidence: "b" }]));
  expect(verdicts(await gate(plan(TONE)))).toEqual({ tone: "refuted" });
});

test("only a plain \"no gap\" lets the task through", async () => {
  replies(lines([], "gap | a.txt:1 has one line, the goal asked for ten"));
  expect(verdicts(await gate(plan(RUNS)))).toEqual({ runs: "verified", task: "refuted" });
  for (const task of ["gap |", "partly | half of it", "unproven | could not run the app"]) {
    replies(lines([], task));
    expect(verdicts(await gate(plan(RUNS)))).toEqual({ runs: "verified", task: "unproven" });
  }
  replies(lines([], "**Complete** | a.txt:1"));
  expect(verdicts(await gate(plan(RUNS)))).toEqual({ runs: "verified" });
});

test("a checker that hits its limit is reported, and nothing passes because of it", async () => {
  replies({ ok: false, failure: { kind: "limit", message: "limit reached" } });
  const out = await gate(plan(RUNS, TONE));
  expect(verdicts(out)).toEqual({ runs: "verified", tone: "skipped", task: "skipped" });
  expect(out.sessions[0]!.result.failure?.kind).toBe("limit");
});

test("no checker: judged claims are skipped, never passed", async () => {
  expect(verdicts(await gate(plan(RUNS, TONE), { checker: null }))).toEqual({ runs: "verified", tone: "skipped" });
});

test("markscheme decides when it is there, and is called as contract B says", async () => {
  const checker = { ref: { id: "stub", adapter: "stub", lab: "lab-b", model: "big" }, reason: "r" };
  const out = await gate(plan(RUNS, TONE), { markscheme: fake("pass"), checker });
  expect(verdicts(out)).toEqual({ runs: "verified", tone: "verified" });
  expect(out.claims.map((c) => c.checker)).toEqual(["command", "markscheme (stub:big)"]);
  expect(out.sessions[0]!.result.usage).toMatchObject({ inputTokens: 100, outputTokens: 20, known: true });
  const flags = readdirSync(logDir).find((f) => f.endsWith(".flags"))!;
  expect(JSON.parse(readFileSync(join(logDir, flags), "utf8"))).toMatchObject({ checker: "stub:big", "builder-lab": "other", timeout: "10", repo: dir });
});

test("markscheme can overturn a command that passed, but its doubt alone does not", async () => {
  expect(verdicts(await gate(plan(RUNS, TONE), { markscheme: fake("refute:file") }))).toEqual({ runs: "refuted", tone: "verified" });
  expect(verdicts(await gate(plan(RUNS, TONE), { markscheme: fake("unproven:file") }))).toEqual({ runs: "verified", tone: "verified" });
  expect(verdicts(await gate(plan(RUNS, TONE), { markscheme: fake("gap") }))).toEqual({ runs: "verified", tone: "verified", task: "refuted" });
});

test.each(["crash", "rubbish", "usage", "contradict", "skip:no such checker", "missing"])("markscheme unusable (%s): the built-in checker decides and says so", async (mode) => {
  replies(lines([{ id: "tone", verdict: "refuted", evidence: "a.txt:1" }]));
  const out = await gate(plan(RUNS, TONE), { markscheme: mode === "missing" ? ["/no/such/markscheme"] : fake(mode) });
  expect(verdicts(out)).toEqual({ runs: "verified", tone: "refuted" });
  expect(out.claims[1]!.checker).toMatch(/^builtin:stub \(markscheme /);
});

test("markscheme skipping because of a usage limit is passed on as a limit, without trying the same lab again", async () => {
  replies(lines([]));
  const out = await gate(plan(RUNS, TONE), { markscheme: fake("skip:You've hit your usage limit") });
  expect(verdicts(out)).toEqual({ runs: "verified", tone: "skipped", task: "skipped" });
  expect(out.sessions.map((s) => s.result.failure?.kind)).toEqual(["limit"]);
  expect(asked).toEqual([]);
});

test("every line of a command has to succeed, not only the last", async () => {
  replies(lines([]));
  for (const run of ["test -f missing.txt && test -f a.txt", "! grep -q one a.txt", "! grep one a.txt | grep -v two", "! grep -q one a.txt # a note"]) {
    expect([run, verdicts(await gate(plan({ id: "all", claim: "x", run })))]).toEqual([run, { all: "refuted" }]);
  }
  for (const run of ["! grep -q nope a.txt", "! grep -rq nope .", "! grep -rn one . --include=*.txt | grep -v a.txt", "cat a.txt | grep -q one", "cd . && test -f a.txt # a note"]) {
    expect([run, verdicts(await gate(plan({ id: "all", claim: "x", run })))]).toEqual([run, { all: "verified" }]);
  }
  // A missing tool proves nothing, even behind a "!" or a pipe.
  for (const run of ["! no-such-tool x", "no-such-tool | cat", "! grep -q TODO missing.md", "! grep TODO missing.md | grep -v x"]) expect(verdicts(await gate(plan({ id: "all", claim: "x", run })))).toEqual({ all: "unproven" });
});

test("an objection counts, whatever the checker calls it", async () => {
  const fine = { id: "tone", verdict: "verified", evidence: "a" };
  replies(lines([fine, { id: "runs", verdict: "refuted", evidence: "a.txt is empty" }]));
  expect(verdicts(await gate(plan(RUNS, TONE)))).toEqual({ runs: "refuted", tone: "verified" });
  expect(asked[0]!.prompt).toContain("runs: the file is there");
  for (const id of ["task", "the file"]) {
    replies(lines([fine, { id, verdict: "refuted", evidence: "half is missing" }]));
    expect(verdicts(await gate(plan(RUNS, TONE)))).toEqual({ runs: "verified", tone: "verified", task: "refuted" });
  }
});

test("the baseline names commands that already pass or cannot start, and nothing else", async () => {
  const notes = await checkBaseline(plan(RUNS, { id: "gone", claim: "y", run: "no-such-tool-here" }, { id: "todo", claim: "z", run: "test -f later.txt" }, TONE), dir, 5000, logDir);
  expect(notes).toHaveLength(2);
  expect(notes[0]).toContain("runs already passes");
  expect(notes[1]).toContain("gone cannot start (exit 127)");
});

test("a markscheme that contradicts itself or leaves claims out is not believed", async () => {
  const say = (code: number, out: unknown): string[] => [process.execPath, "-e", `console.log(${JSON.stringify(JSON.stringify(out))}); process.exit(${code})`, "--"];
  const claim = { text: RUNS.claim, verdict: "verified", evidence: "e" };
  const odd: [number, unknown][] = [
    [1, { verdict: "refuted", claims: [] }], [0, { verdict: "verified", claims: [] }], [0, { verdict: "refuted", claims: [claim] }],
    [1, { verdict: "refuted", claims: [{ ...claim, text: "The file is there.", verdict: "refuted" }, { ...claim, text: "another" }] }],
  ];
  for (const [code, out] of odd) {
    replies(lines([], "gap | the built-in checker looked"));
    expect(verdicts(await gate(plan(RUNS), { markscheme: say(code, out) }))).toEqual({ runs: "verified", task: "refuted" });
  }
});

test("asking the checker again never loses what it objected to the first time", async () => {
  const two = plan(TONE, { id: "other", claim: "z" });
  const fine = lines([{ id: "tone", verdict: "verified", evidence: "e" }, { id: "other", verdict: "verified", evidence: "e" }]);
  const inTurn = (...texts: string[]) => replies(() => texts.shift()!);
  inTurn(lines([{ id: "tone", verdict: "refuted", evidence: "a.txt:1 is wrong" }], "gap | the total is wrong"), fine);
  expect(verdicts(await gate(two))).toEqual({ tone: "refuted", other: "verified", task: "refuted" });
  inTurn("1. CLAIM tone | refuted | a.txt:1 is wrong\n2. CLAIM other | verified | e\n3. TASK | gap | the total is wrong\nTASK | complete | ok");
  expect(verdicts(await gate(two))).toEqual({ tone: "refuted", other: "verified", task: "refuted" });
  // A line it never gives needs a person. It is no reason to rebuild the work.
  inTurn(lines([{ id: "tone", verdict: "verified", evidence: "e" }]), lines([{ id: "tone", verdict: "verified", evidence: "e" }]));
  expect(verdicts(await gate(two))).toEqual({ tone: "verified", other: "skipped" });
});

test("a verdict in odd words is asked again, never taken for an objection to the work", async () => {
  const inTurn = (...texts: string[]) => replies(() => texts.shift()!);
  replies("CLAIM tone | **Verified.** | e\nTASK | complete \u2705 | e");
  expect(verdicts(await gate(plan(TONE)))).toEqual({ tone: "verified" });
  expect(asked).toHaveLength(1);
  for (const odd of ["CLAIM tone | verified? | e\nTASK | 90% complete | e", "CLAIM tone | verified: 80% | e\nTASK | complete: 70% | e", "CLAIM tone | verified (partially) | e\nTASK | complete (except the date) | e", "CLAIM tone | looks fine | e\nTASK | complete, no gap | e", "CLAIM tone | verified or refuted | e\nTASK | complete or gap | e"]) {
    inTurn(odd, "CLAIM tone | verified | e\nTASK | complete | e");
    expect(verdicts(await gate(plan(TONE)))).toEqual({ tone: "verified" });
    replies(odd);
    expect(verdicts(await gate(plan(TONE)))).toEqual({ tone: "skipped", task: "skipped" });
  }
  inTurn("CLAIM tone | refuted, mostly | a.txt:1\nTASK | gaps | a.txt:1 is short", "CLAIM tone | verified | e\nTASK | complete | e");
  expect(verdicts(await gate(plan(TONE)))).toEqual({ tone: "refuted", task: "refuted" });
  replies("CLAIM tone | verified | e\nTASK | not complete | the date is missing");
  expect(verdicts(await gate(plan(TONE)))).toEqual({ tone: "verified", task: "refuted" });
});

test("markscheme is not asked to start a model that needs its own args", async () => {
  replies(lines([]));
  const out = await gate(plan(RUNS, TONE), { markscheme: fake("pass"), checker: { ref: { id: "stub", adapter: "stub", lab: "lab-b", args: ["--local"] }, reason: "set" } });
  expect(asked.length).toBeGreaterThan(0);
  expect(out.claims.find((c) => c.id === "tone")!.checker).toMatch(/markscheme cannot start stub/);
});

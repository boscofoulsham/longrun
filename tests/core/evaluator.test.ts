import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentBackend, AgentRequest, AgentResult } from "../../src/backends/types.ts";
import { parseContract } from "../../src/contract/schema.ts";
import type { Contract } from "../../src/contract/schema.ts";
import { combineVerdicts, evaluate, ownersOfCheck, parseEvaluatorReply } from "../../src/core/evaluator.ts";
import type { CheckRun } from "../../src/core/types.ts";
import { NULL_TRACER } from "../../src/trace/types.ts";

const contract: Contract = parseContract(`
version: 1
goal: g
deliverables:
  - { id: parser, description: d, owner: core }
  - { id: cli, description: d, owner: front }
checks:
  - { id: unit, description: d, run: "npm test", deliverables: [parser] }
  - { id: e2e, description: d, run: "npm run e2e", deliverables: [cli, parser] }
workers:
  - { id: core, role: r, owns: ["src/core/**"], brief: b }
  - { id: front, role: r, owns: ["src/cli/**"], brief: b }
`);

const run = (checkId: string, passed: boolean): CheckRun => ({
  checkId,
  command: "x",
  exitCode: passed ? 0 : 1,
  passed,
  timedOut: false,
  durationMs: 1,
  outputTail: "",
});

const replyText = (items: unknown[], summary = "s") => "Some reasoning.\n```json\n" + JSON.stringify({ items, summary }) + "\n```\n";

describe("parseEvaluatorReply", () => {
  it("reads a reply inside a ```json fence", () => {
    const out = parseEvaluatorReply(replyText([{ id: "unit", verdict: "pass", evidence: "ran it" }]), contract);
    expect(out.problem).toBeNull();
    expect(out.reply?.items[0]).toEqual({ id: "unit", verdict: "pass", evidence: "ran it", notes_for_worker: "" });
  });

  it("prefers the last fence when there are several", () => {
    const text = replyText([{ id: "unit", verdict: "pass", evidence: "draft" }]) + replyText([{ id: "unit", verdict: "fail", evidence: "final" }]);
    expect(parseEvaluatorReply(text, contract).reply?.items[0]?.evidence).toBe("final");
  });

  it("falls back to the last bare {...} object, ignoring braces inside strings", () => {
    const text = `I checked {everything}.\nVerdict: ${JSON.stringify({ items: [{ id: "e2e", verdict: "fail", evidence: 'a } brace and a " quote' }] })} done.`;
    const out = parseEvaluatorReply(text, contract);
    expect(out.reply?.items[0]?.evidence).toBe('a } brace and a " quote');
  });

  it("explains a reply with no JSON", () => {
    expect(parseEvaluatorReply("Everything looks fine to me!", contract)).toEqual({ reply: null, problem: expect.stringMatching(/no JSON object/) });
  });

  it("explains JSON that does not match the schema", () => {
    const out = parseEvaluatorReply(replyText([{ id: "unit", verdict: "maybe", evidence: "" }]), contract);
    expect(out.reply).toBeNull();
    expect(out.problem).toMatch(/did not match the schema: items\.0\.verdict/);
  });

  it("rejects unknown and repeated check ids", () => {
    expect(parseEvaluatorReply(replyText([{ id: "lint", verdict: "pass", evidence: "" }]), contract).problem).toMatch(/"lint" is not a check id/);
    const dup = [
      { id: "unit", verdict: "pass", evidence: "" },
      { id: "unit", verdict: "fail", evidence: "" },
    ];
    expect(parseEvaluatorReply(replyText(dup), contract).problem).toMatch(/appears more than once/);
  });

  it("explains JSON that does not parse", () => {
    expect(parseEvaluatorReply("```json\n{ items: [ }\n```", contract).problem).toMatch(/did not parse/);
  });
});

describe("combineVerdicts", () => {
  it("passes only when the harness and the evaluator both pass", () => {
    const reply = { items: [{ id: "unit", verdict: "pass" as const, evidence: "ok", notes_for_worker: "" }, { id: "e2e", verdict: "pass" as const, evidence: "ok", notes_for_worker: "" }], summary: "" };
    const v = combineVerdicts(contract, [run("unit", true), run("e2e", true)], reply);
    expect(v.map((x) => x.final)).toEqual(["pass", "pass"]);
  });

  it("a lenient evaluator cannot pass a check that failed when the harness ran it", () => {
    const reply = { items: [{ id: "unit", verdict: "pass" as const, evidence: "looks fine", notes_for_worker: "" }], summary: "" };
    const [unit] = combineVerdicts(contract, [run("unit", false), run("e2e", true)], reply);
    expect(unit).toMatchObject({ checkId: "unit", harness: "fail", evaluator: "pass", final: "fail" });
  });

  it("a strict evaluator can fail a check whose command passed", () => {
    const reply = { items: [{ id: "unit", verdict: "fail" as const, evidence: "the test asserts nothing", notes_for_worker: "assert the output" }], summary: "" };
    const [unit] = combineVerdicts(contract, [run("unit", true)], reply);
    expect(unit).toMatchObject({ harness: "pass", evaluator: "fail", final: "fail", notesForWorker: "assert the output", owners: ["core"] });
  });

  it("a missing verdict or a missing check run is a fail", () => {
    const reply = { items: [{ id: "unit", verdict: "pass" as const, evidence: "", notes_for_worker: "" }], summary: "" };
    const [unit, e2e] = combineVerdicts(contract, [run("e2e", true)], reply);
    expect(unit).toMatchObject({ harness: "fail", evaluator: "pass", final: "fail" });
    expect(e2e).toMatchObject({ harness: "pass", evaluator: "missing", final: "fail", evidence: "The evaluator gave no verdict for this check." });
    expect(combineVerdicts(contract, [run("unit", true), run("e2e", true)], null).every((x) => x.evaluator === "missing" && x.final === "fail")).toBe(true);
  });

  it("routes each item to the owners of the deliverables it covers, in contract order", () => {
    expect(ownersOfCheck(contract, "e2e")).toEqual(["core", "front"]);
    expect(ownersOfCheck(contract, "nope")).toEqual([]);
    expect(combineVerdicts(contract, [], null).map((v) => v.owners)).toEqual([["core"], ["core", "front"]]);
  });
});

describe("evaluate", () => {
  let repo: string;
  let base: string;
  let head: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

  beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), "longrun-eval-"));
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    await writeFile(join(repo, "a.txt"), "one\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    base = git("rev-parse", "HEAD");
    await writeFile(join(repo, "a.txt"), "two\n");
    git("commit", "-q", "-am", "change");
    head = git("rev-parse", "HEAD");
  });
  afterAll(async () => {
    await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function scripted(replies: string[]): AgentBackend & { requests: AgentRequest[] } {
    const requests: AgentRequest[] = [];
    return {
      name: "fake",
      provider: "fake",
      requests,
      async run(req): Promise<AgentResult> {
        requests.push(req);
        return {
          ok: true,
          finalText: replies[requests.length - 1] ?? "",
          model: "m",
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
          costUsd: 0,
          numTurns: 1,
          durationMs: 1,
          toolCalls: [],
        };
      },
    };
  }

  const opts = (backend: AgentBackend) => ({
    contract,
    cwd: repo,
    baseCommit: base,
    headCommit: head,
    checks: [run("unit", true), run("e2e", false)],
    round: 3,
    backend,
    tracer: NULL_TRACER,
    model: "eval-model",
  });

  it("runs one check-only session with the diff and every check command", async () => {
    const backend = scripted([replyText([{ id: "unit", verdict: "pass", evidence: "ok" }, { id: "e2e", verdict: "pass", evidence: "ok" }], "fine")]);
    const out = await evaluate(opts(backend));
    expect(out.ok).toBe(true);
    expect(out.summary).toBe("fine");
    expect(out.verdicts.map((v) => v.final)).toEqual(["pass", "fail"]);
    const [req] = backend.requests;
    expect(req).toMatchObject({ role: "evaluator", agentName: "evaluator", sessionKey: "evaluator:r3:s1", tools: "check", model: "eval-model", allowedCommands: ["npm test", "npm run e2e"] });
    expect(req?.prompt).toContain("-one\n+two");
    expect(backend.requests).toHaveLength(1);
  });

  it("retries once, telling the evaluator what was wrong", async () => {
    const backend = scripted(["All good.", replyText([{ id: "unit", verdict: "pass", evidence: "ok" }])]);
    const out = await evaluate(opts(backend));
    expect(out.ok).toBe(true);
    expect(backend.requests.map((r) => r.sessionKey)).toEqual(["evaluator:r3:s1", "evaluator:r3:s2"]);
    expect(backend.requests[1]?.prompt).toContain("Your previous reply could not be used: it contained no JSON object");
    // Items the reply did not mention are missing, so they fail.
    expect(out.verdicts[1]).toMatchObject({ checkId: "e2e", evaluator: "missing", final: "fail" });
  });

  it("gives ok false and every verdict missing after two bad replies", async () => {
    const backend = scripted(["nope", "```json\n{\"items\": 3}\n```"]);
    const out = await evaluate(opts(backend));
    expect(out.ok).toBe(false);
    expect(out.verdicts.every((v) => v.evaluator === "missing" && v.final === "fail")).toBe(true);
    expect(out.summary).toMatch(/no valid reply after a retry/);
    expect(backend.requests).toHaveLength(2);
  });

  it("does not retry a failure a second session cannot fix", async () => {
    for (const error of ["auth", "cli_missing", "sdk_missing", "aborted", "error_max_budget_usd"]) {
      const requests: AgentRequest[] = [];
      const backend: AgentBackend = {
        name: "fake",
        provider: "fake",
        async run(req): Promise<AgentResult> {
          requests.push(req);
          return { ok: false, error, finalText: "", model: "m", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, numTurns: 0, durationMs: 1, toolCalls: [] };
        },
      };
      const out = await evaluate(opts(backend));
      expect(out.ok).toBe(false);
      expect(out.summary).toMatch(/no valid reply \(not retried\)/);
      expect(requests).toHaveLength(1);
    }
  });
});

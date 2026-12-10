import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentBackend, AgentRequest, AgentResult } from "../../src/backends/types.ts";
import { ContractError } from "../../src/contract/schema.ts";
import { contractFromReply, extractYamlBlock, plan } from "../../src/core/planner.ts";
import { BackendFailureError } from "../../src/core/session.ts";
import { EXAMPLE_CONTRACT } from "../../src/core/prompts.ts";
import type { SpanAttributes, SpanHandle, SpanOperation, Tracer } from "../../src/trace/types.ts";

const yamlReply = (yaml: string) => `Here is the contract.\n\n\`\`\`yaml\n${yaml}\`\`\`\n`;

const OVERLAPPING = EXAMPLE_CONTRACT.replace("owns: [src/commands/export.ts, tests/export.test.ts]", "owns: [src/**, tests/export.test.ts]");

describe("extractYamlBlock", () => {
  it("returns the first yaml or yml block", () => {
    expect(extractYamlBlock("a\n```yaml\nx: 1\n```\n```yaml\nx: 2\n```")).toBe("x: 1\n");
    expect(extractYamlBlock("```YML \ny: 2\n```")).toBe("y: 2\n");
  });

  it("returns null without a yaml block", () => {
    expect(extractYamlBlock("```json\n{}\n```")).toBeNull();
    expect(extractYamlBlock("version: 1")).toBeNull();
  });
});

describe("contractFromReply", () => {
  it("forces status draft and drops approved_at, whatever the planner wrote", () => {
    const approved = EXAMPLE_CONTRACT.replace("status: draft", "status: approved\napproved_at: 2026-12-09T10:00:00Z");
    const out = contractFromReply(yamlReply(approved), 4);
    expect(out.contract?.status).toBe("draft");
    expect(out.contract?.approved_at).toBeUndefined();
  });

  it("treats ownership layout issues as validation errors", () => {
    const out = contractFromReply(yamlReply(OVERLAPPING), 4);
    expect(out.contract).toBeNull();
    expect(out.issues.join("\n")).toMatch(/overlap/);
  });

  it("enforces the worker limit", () => {
    expect(contractFromReply(yamlReply(EXAMPLE_CONTRACT), 1).issues).toEqual(["the contract has 2 workers; use at most 1"]);
  });

  it("reports schema issues and a missing block", () => {
    expect(contractFromReply(yamlReply("version: 2\ngoal: x\n"), 4).issues.length).toBeGreaterThan(1);
    expect(contractFromReply("no contract here", 4).issues).toEqual(["the reply had no ```yaml fenced block containing the contract"]);
  });
});

function recordingTracer(): Tracer & { spans: { name: SpanOperation; id: string; parent: string | null; attributes: Record<string, unknown>; ended: boolean }[] } {
  const spans: { name: SpanOperation; id: string; parent: string | null; attributes: Record<string, unknown>; ended: boolean }[] = [];
  return {
    spans,
    start(name, attributes, parent) {
      const id = String(spans.length + 1).padStart(16, "0");
      spans.push({ name, id, parent: parent?.spanId ?? null, attributes: { ...attributes }, ended: false });
      return { traceId: "a".repeat(32), spanId: id };
    },
    end(span: SpanHandle, attributes?: Partial<SpanAttributes>) {
      const s = spans.find((x) => x.id === span.spanId);
      if (s) {
        Object.assign(s.attributes, attributes);
        s.ended = true;
      }
    },
    flush: async () => {},
  };
}

function fakePlanner(replies: string[]): AgentBackend & { requests: AgentRequest[] } {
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
        usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 4, cacheWriteTokens: 1 },
        costUsd: 0.25,
        numTurns: 2,
        durationMs: 5,
        toolCalls: [],
      };
    },
  };
}

describe("plan", () => {
  let repo: string;
  beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), "longrun-plan-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    await mkdir(join(repo, "many"));
    for (let i = 0; i < 405; i++) await writeFile(join(repo, "many", `f${String(i).padStart(3, "0")}.txt`), "x");
    await writeFile(join(repo, "README.md"), "# todo\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
  });
  afterAll(async () => {
    await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("returns a draft contract from a valid first reply", async () => {
    const backend = fakePlanner([yamlReply(EXAMPLE_CONTRACT)]);
    const tracer = recordingTracer();
    const out = await plan({ repoDir: repo, goal: "Add CSV export", backend, tracer, model: "planner-model" });
    expect(out.attempts).toBe(1);
    expect(out.costUsd).toBe(0.25);
    expect(out).toMatchObject({ inputTokens: 10, outputTokens: 10, durationMs: 5, sessions: 1 });
    expect(out.contract.status).toBe("draft");
    expect(out.contract.workers).toHaveLength(2);
    const [req] = backend.requests;
    expect(req).toMatchObject({ role: "planner", agentName: "planner", sessionKey: "planner:s1", tools: "read", allowedCommands: [], cwd: repo, model: "planner-model" });
    expect(req?.prompt).toContain("Add CSV export");
    expect(req?.prompt).toContain("README.md");
    expect(req?.prompt).toContain("(6 more files not listed)");
    expect(req?.prompt).not.toContain("many/f404.txt");
    // The system prompt and the prompt name the same per-prompt fence tag.
    const tag = /untrusted-data-([0-9a-f]+)/.exec(req?.prompt ?? "")?.[1];
    expect(tag).toBeTruthy();
    expect(req?.systemPrompt).toContain(`untrusted-data-${tag}`);
    // Without a parent, the plan gets its own root span, and every span is ended.
    expect(tracer.spans[0]).toMatchObject({ name: "invoke_agent", parent: null, attributes: { "gen_ai.agent.name": "longrun", "longrun.phase": "plan" } });
    expect(tracer.spans[1]).toMatchObject({ name: "invoke_agent", parent: tracer.spans[0]?.id, attributes: { "gen_ai.agent.name": "planner" } });
    expect(tracer.spans.every((s) => s.ended)).toBe(true);
  });

  it("passes the abort signal to the planner and starts no retry once aborted", async () => {
    const controller = new AbortController();
    const base = fakePlanner([yamlReply(OVERLAPPING), yamlReply(EXAMPLE_CONTRACT)]);
    const backend = { ...base, run: async (req: AgentRequest) => { controller.abort(); return base.run(req); } };
    await expect(plan({ repoDir: repo, goal: "g", backend, tracer: recordingTracer(), model: "m", signal: controller.signal })).rejects.toThrow(/interrupted/);
    expect(base.requests).toHaveLength(1);
    expect(base.requests[0]?.signal).toBe(controller.signal);
  });

  it("retries once with the validation errors when the first contract is invalid", async () => {
    const backend = fakePlanner([yamlReply(OVERLAPPING), yamlReply(EXAMPLE_CONTRACT)]);
    const out = await plan({ repoDir: repo, goal: "g", backend, tracer: recordingTracer(), model: "m", maxBudgetUsd: 1 });
    expect(out.attempts).toBe(2);
    expect(out.costUsd).toBe(0.5);
    // Spend is summed over both attempts, not just the last one, cache tokens included.
    expect(out).toMatchObject({ inputTokens: 20, outputTokens: 20, cacheTokens: 10, durationMs: 10, sessions: 2 });
    // Each session's cap is what is left of the planning budget.
    expect(backend.requests.map((r) => r.maxBudgetUsd)).toEqual([1, 0.75]);
    expect(backend.requests.map((r) => r.sessionKey)).toEqual(["planner:s1", "planner:s2"]);
    expect(backend.requests[1]?.prompt).toContain("Your previous contract was rejected");
    expect(backend.requests[1]?.prompt).toMatch(/overlap/);
  });

  it("throws ContractError when the retry also fails", async () => {
    const backend = fakePlanner(["I could not decide.", yamlReply("version: 1\ngoal: g\n")]);
    const tracer = recordingTracer();
    const err = await plan({ repoDir: repo, goal: "g", backend, tracer, model: "m" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContractError);
    expect((err as ContractError).issues.join("\n")).toMatch(/deliverables/);
    expect(backend.requests).toHaveLength(2);
    expect(tracer.spans[0]?.attributes["error.type"]).toBe("invalid_contract");
  });

  it("nests under a given parent span instead of starting a root", async () => {
    const tracer = recordingTracer();
    const parent = tracer.start("invoke_agent", { "gen_ai.agent.name": "longrun" });
    await plan({ repoDir: repo, goal: "g", backend: fakePlanner([yamlReply(EXAMPLE_CONTRACT)]), tracer, model: "m", parent, maxWorkers: 2 });
    expect(tracer.spans.filter((s) => s.parent === null)).toHaveLength(1);
    expect(tracer.spans[1]?.parent).toBe(parent.spanId);
  });

  function failing(error: string): AgentBackend & { requests: AgentRequest[] } {
    const requests: AgentRequest[] = [];
    return {
      name: "fake",
      provider: "fake",
      requests,
      async run(req): Promise<AgentResult> {
        requests.push(req);
        return { ok: false, error, finalText: "", model: "m", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, numTurns: 0, durationMs: 1, toolCalls: [] };
      },
    };
  }

  it("does not retry a failure a second session cannot fix, and says it is the backend", async () => {
    for (const error of ["auth", "cli_missing", "sdk_missing", "aborted", "error_max_budget_usd"]) {
      const backend = failing(error);
      const err = await plan({ repoDir: repo, goal: "g", backend, tracer: recordingTracer(), model: "m" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BackendFailureError);
      expect(err).toMatchObject({ code: error });
      expect(backend.requests).toHaveLength(1);
    }
  });

  it("retries other failures once, then reports a backend failure rather than a bad contract", async () => {
    const backend = failing("timeout");
    const err = await plan({ repoDir: repo, goal: "g", backend, tracer: recordingTracer(), model: "m" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackendFailureError);
    expect(err).toMatchObject({ code: "timeout" });
    expect(backend.requests).toHaveLength(2);
  });

  it("shares one wall-clock budget between its two sessions", async () => {
    let t = 1_000;
    const backend = fakePlanner([yamlReply(OVERLAPPING), yamlReply(EXAMPLE_CONTRACT)]);
    const timed: AgentBackend = {
      ...backend,
      run: async (req) => {
        const r = await backend.run(req);
        t += 40_000;
        return r;
      },
    };
    await plan({ repoDir: repo, goal: "g", backend: timed, tracer: recordingTracer(), model: "m", maxWallMs: 100_000, hooks: { now: () => t } });
    expect(backend.requests.map((r) => r.timeoutMs)).toEqual([100_000, 60_000]);
    t = 0;
    const late: AgentBackend = { ...backend, run: async (req) => { t += 200_000; return backend.run(req); } };
    await expect(plan({ repoDir: repo, goal: "g", backend: late, tracer: recordingTracer(), model: "m", maxWallMs: 100_000, hooks: { now: () => t } })).rejects.toMatchObject({ reason: "budget_wall_clock" });
  });
});

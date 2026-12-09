import { describe, expect, it } from "vitest";
import type { AgentBackend, AgentRequest, AgentResult } from "../../src/backends/types.ts";
import { BackendError } from "../../src/backends/types.ts";
import { BudgetsSchema } from "../../src/contract/schema.ts";
import { BudgetTracker } from "../../src/core/budget.ts";
import { runAgentSession, sessionCost } from "../../src/core/session.ts";
import type { SpanAttributes, SpanHandle, SpanOperation, Tracer } from "../../src/trace/types.ts";

interface Recorded {
  name: SpanOperation;
  id: string;
  parent: string | null;
  startMs: number | undefined;
  endMs: number | undefined;
  attributes: Record<string, unknown>;
}

function recordingTracer(): Tracer & { spans: Recorded[] } {
  const spans: Recorded[] = [];
  let n = 0;
  return {
    spans,
    start(name, attributes, parent, startMs) {
      const id = String(++n).padStart(16, "0");
      spans.push({ name, id, parent: parent?.spanId ?? null, startMs, endMs: undefined, attributes: { ...attributes, "gen_ai.operation.name": name } });
      return { traceId: "1".repeat(32), spanId: id };
    },
    end(span: SpanHandle, attributes?: Partial<SpanAttributes>, endMs?: number) {
      const s = spans.find((x) => x.id === span.spanId);
      if (!s) throw new Error("unknown span");
      Object.assign(s.attributes, attributes);
      s.endMs = endMs;
    },
    flush: async () => {},
  };
}

const budgets = BudgetsSchema.parse({ max_cost_usd: 1, max_tokens: 1000, max_wall_minutes: 10 });

describe("BudgetTracker", () => {
  it("adds sessions per role and in total", () => {
    const b = new BudgetTracker(budgets, () => 0, 0);
    b.record("worker", { costUsd: 0.1, inputTokens: 10, outputTokens: 5, cacheTokens: 0, durationMs: 100 });
    b.record("worker", { costUsd: 0.2, inputTokens: 20, outputTokens: 5, cacheTokens: 0, durationMs: 50 });
    b.record("evaluator", { costUsd: 0.05, inputTokens: 1, outputTokens: 1, cacheTokens: 0, durationMs: 10 });
    expect(b.byRole().worker).toEqual({ costUsd: expect.closeTo(0.3, 9), inputTokens: 30, outputTokens: 10, cacheTokens: 0, sessions: 2, durationMs: 150 });
    expect(b.byRole().planner.sessions).toBe(0);
    expect(b.totals()).toMatchObject({ inputTokens: 31, outputTokens: 11, sessions: 3, durationMs: 160 });
    expect(b.totals().costUsd).toBeCloseTo(0.35, 9);
  });

  it("returns copies, so callers cannot change the tracked totals", () => {
    const b = new BudgetTracker(budgets, () => 0, 0);
    b.byRole().worker.costUsd = 99;
    expect(b.totals().costUsd).toBe(0);
  });

  it("reports nothing while under every budget", () => {
    const b = new BudgetTracker(budgets, () => 5 * 60_000, 0);
    b.record("worker", { costUsd: 0.5, inputTokens: 100, outputTokens: 100, cacheTokens: 0, durationMs: 1 });
    expect(b.exceeded()).toBeNull();
  });

  it("counts a budget that has been reached exactly as spent", () => {
    const b = new BudgetTracker(budgets, () => 0, 0);
    b.record("worker", { costUsd: 1, inputTokens: 0, outputTokens: 0, cacheTokens: 0, durationMs: 0 });
    expect(b.exceeded()).toBe("budget_cost");
  });

  it("checks cost, then tokens, then wall clock", () => {
    let now = 0;
    const b = new BudgetTracker(budgets, () => now, 0);
    now = 11 * 60_000;
    expect(b.exceeded()).toBe("budget_wall_clock");
    b.record("planner", { costUsd: 0, inputTokens: 600, outputTokens: 400, cacheTokens: 0, durationMs: 0 });
    expect(b.exceeded()).toBe("budget_tokens");
    b.record("planner", { costUsd: 2, inputTokens: 0, outputTokens: 0, cacheTokens: 0, durationMs: 0 });
    expect(b.exceeded()).toBe("budget_cost");
  });

  it("measures wall clock from the given start", () => {
    let now = 1_000_000;
    const b = new BudgetTracker(budgets, () => now, 1_000_000);
    now += 9 * 60_000;
    expect(b.exceeded()).toBeNull();
    now += 60_000;
    expect(b.exceeded()).toBe("budget_wall_clock");
  });
});

const usage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };
const baseResult: AgentResult = { ok: true, finalText: "done", model: "m", usage, numTurns: 3, durationMs: 500, toolCalls: [] };

describe("sessionCost", () => {
  it("uses the backend's reported cost when it has one", () => {
    expect(sessionCost({ ...baseResult, costUsd: 0.42 }, "m", () => 1)).toEqual({ costUsd: 0.42, estimated: false, known: true });
  });

  it("estimates from usage when there is no reported cost", () => {
    expect(sessionCost(baseResult, "m", (model) => (model === "m" ? 0.01 : undefined))).toEqual({ costUsd: 0.01, estimated: true, known: true });
  });

  it("falls back to the requested model when the result's model has no price", () => {
    const r = { ...baseResult, model: "scripted" };
    expect(sessionCost(r, "claude-sonnet-5-5", (model) => (model === "claude-sonnet-5-5" ? 0.2 : undefined)).costUsd).toBe(0.2);
  });

  it("gives no estimate for an unknown model rather than a guess", () => {
    expect(sessionCost(baseResult, "m", () => undefined)).toEqual({ costUsd: 0, estimated: false, known: false });
  });

  it("treats a session with no reported tokens and no cost as unknown, not an estimated $0 (the relay)", () => {
    const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(sessionCost({ ...baseResult, usage: zero }, "claude-sonnet-5-5", () => 0)).toEqual({ costUsd: 0, estimated: false, known: false });
    expect(sessionCost({ ...baseResult, usage: zero, costUsd: 0.3 }, "m", () => 0)).toEqual({ costUsd: 0.3, estimated: false, known: true });
  });

  it("uses the real price table by default", () => {
    const c = sessionCost({ ...baseResult, model: "claude-opus-5-5" }, "claude-opus-5-5");
    expect(c.estimated).toBe(true);
    expect(c.costUsd).toBeCloseTo((1000 * 4 + 100 * 20) / 1_000_000, 12);
  });
});

function backend(run: (req: AgentRequest) => Promise<AgentResult>): AgentBackend {
  return { name: "fake", provider: "fake-provider", run };
}

const req: AgentRequest = {
  role: "worker",
  agentName: "worker:parser",
  sessionKey: "worker:parser:r2:s1",
  cwd: "/tmp",
  systemPrompt: "s",
  prompt: "p",
  model: "claude-sonnet-5-5",
  maxTurns: 5,
  tools: "edit",
  allowedCommands: [],
  timeoutMs: 1000,
};

describe("runAgentSession", () => {
  it("traces the session with a chat span and one execute_tool span per tool call", async () => {
    const tracer = recordingTracer();
    const parent = tracer.start("invoke_agent", { "gen_ai.agent.name": "longrun" });
    let now = 10_000;
    const result: AgentResult = {
      ...baseResult,
      toolCalls: [
        { name: "Read", args: '{"path":"a"}', ok: true, startOffsetMs: 10, endOffsetMs: 20 },
        { name: "Bash", args: '{"cmd":"npm test"}', ok: false, startOffsetMs: 30, endOffsetMs: 90 },
      ],
    };
    const out = await runAgentSession(req, {
      backend: backend(async () => {
        now += 500;
        return result;
      }),
      tracer,
      parent,
      round: 2,
      now: () => now,
      estimateCost: () => 0.003,
    });
    expect(out.costUsd).toBe(0.003);
    expect(out.costEstimated).toBe(true);

    const [, agent, chat, read, bash] = tracer.spans;
    expect(agent).toMatchObject({
      name: "invoke_agent",
      parent: parent.spanId,
      startMs: 10_000,
      endMs: 10_500,
      attributes: {
        "gen_ai.agent.name": "worker:parser",
        "gen_ai.provider.name": "fake-provider",
        "gen_ai.request.model": "claude-sonnet-5-5",
        "gen_ai.usage.input_tokens": 1000,
        "gen_ai.usage.output_tokens": 100,
        "longrun.role": "worker",
        "longrun.session_key": "worker:parser:r2:s1",
        "longrun.round": 2,
        "longrun.cost_usd": 0.003,
        "longrun.cost_estimated": true,
      },
    });
    expect(agent?.attributes["error.type"]).toBeUndefined();
    expect(chat).toMatchObject({ name: "chat", parent: agent?.id, startMs: 10_000, endMs: 10_500, attributes: { "longrun.turns": 3, "gen_ai.usage.input_tokens": 1000 } });
    expect(read).toMatchObject({ name: "execute_tool", parent: agent?.id, startMs: 10_010, endMs: 10_020, attributes: { "gen_ai.tool.name": "Read" } });
    expect(bash).toMatchObject({ startMs: 10_030, endMs: 10_090, attributes: { "gen_ai.tool.name": "Bash", "error.type": "tool_error" } });
    expect(tracer.spans).toHaveLength(5);
  });

  it("marks a failed session with error.type", async () => {
    const tracer = recordingTracer();
    await runAgentSession(req, { backend: backend(async () => ({ ...baseResult, ok: false, error: "max_turns" })), tracer, estimateCost: () => undefined });
    expect(tracer.spans[0]?.attributes).toMatchObject({ "error.type": "max_turns", "longrun.cost_usd": null, "longrun.cost_estimated": false });
    expect(tracer.spans[1]?.attributes["error.type"]).toBe("max_turns");
  });

  it("turns a backend that throws into a failed result", async () => {
    const tracer = recordingTracer();
    const out = await runAgentSession(req, {
      backend: backend(async () => {
        throw new BackendError("replay_missing", "no recorded session for worker:parser:r2:s1");
      }),
      tracer,
    });
    expect(out.result.ok).toBe(false);
    expect(out.result.error).toMatch(/^replay_missing: no recorded session/);
    expect(out.costUsd).toBe(0);
    expect(tracer.spans[0]?.attributes["error.type"]).toBe("replay_missing");
  });

  it("does not start the session when beforeSession throws", async () => {
    let ran = false;
    const tracer = recordingTracer();
    await expect(
      runAgentSession(req, {
        backend: backend(async () => {
          ran = true;
          return baseResult;
        }),
        tracer,
        beforeSession: () => {
          throw new Error("budget");
        },
      }),
    ).rejects.toThrow("budget");
    expect(ran).toBe(false);
    expect(tracer.spans).toHaveLength(0);
  });

  it("hands every finished session to afterSession", async () => {
    const seen: string[] = [];
    await runAgentSession(req, {
      backend: backend(async () => ({ ...baseResult, costUsd: 0.5 })),
      tracer: recordingTracer(),
      afterSession: (o) => seen.push(`${o.req.sessionKey} ${o.costUsd} ${o.costEstimated}`),
    });
    expect(seen).toEqual(["worker:parser:r2:s1 0.5 false"]);
  });
});

describe("token budget and cache tokens", () => {
  it("counts cache reads and writes, which is where most Claude Code input goes", () => {
    const budgets = { max_cost_usd: 100, max_tokens: 10_000, max_wall_minutes: 60, max_rounds: 3, max_turns_per_session: 40, max_sessions_per_worker: 2 };
    const t = new BudgetTracker(budgets, () => 0, 0);
    t.record("worker", { costUsd: 0, inputTokens: 100, outputTokens: 100, cacheTokens: 5_000, durationMs: 1 });
    expect(t.exceeded()).toBeNull();
    t.record("worker", { costUsd: 0, inputTokens: 100, outputTokens: 100, cacheTokens: 5_000, durationMs: 1 });
    expect(t.exceeded()).toBe("budget_tokens");
    expect(t.totals().cacheTokens).toBe(10_000);
  });
});

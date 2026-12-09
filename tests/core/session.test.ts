import { describe, expect, it } from "vitest";
import type { AgentRequest, AgentResult } from "../../src/backends/types.ts";
import { BudgetExhaustedError, nonRetryableFailure, runAgentSession } from "../../src/core/session.ts";
import { FakeBackend, recordingTracer } from "./helpers.ts";

const req = (over: Partial<AgentRequest> = {}): AgentRequest => ({
  role: "evaluator",
  agentName: "evaluator",
  sessionKey: "evaluator:r1:s1",
  cwd: "/tmp",
  systemPrompt: "s",
  prompt: "p",
  model: "m",
  maxTurns: 5,
  tools: "check",
  allowedCommands: [],
  timeoutMs: 60_000,
  ...over,
});

const result = (over: Partial<AgentResult>): AgentResult => ({
  ok: false,
  finalText: "",
  model: "m",
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  numTurns: 0,
  durationMs: 0,
  toolCalls: [],
  ...over,
});

describe("runAgentSession budgets", () => {
  it("never passes a spend cap of 0 or less: the session does not start", async () => {
    for (const cap of [0, -1, Number.NaN]) {
      const backend = new FakeBackend({ "evaluator:r1:s1": {} });
      const run = runAgentSession(req(), { backend, tracer: recordingTracer(), sessionBudgetUsd: () => cap });
      await expect(run).rejects.toBeInstanceOf(BudgetExhaustedError);
      await expect(runAgentSession(req({ maxBudgetUsd: cap }), { backend, tracer: recordingTracer() })).rejects.toMatchObject({ reason: "budget_cost" });
      expect(backend.keys()).toEqual([]);
    }
  });

  it("caps the timeout at the wall clock left and refuses to start when none is left", async () => {
    const backend = new FakeBackend({ "evaluator:r1:s1": {} });
    await runAgentSession(req(), { backend, tracer: recordingTracer(), sessionBudgetUsd: () => 0.5, wallClockLeftMs: () => 1234.7 });
    expect(backend.request("evaluator:r1:s1")).toMatchObject({ timeoutMs: 1234, maxBudgetUsd: 0.5 });
    const later = new FakeBackend({ "evaluator:r1:s1": {} });
    await runAgentSession(req({ timeoutMs: 10 }), { backend: later, tracer: recordingTracer(), wallClockLeftMs: () => 60_000 });
    expect(later.request("evaluator:r1:s1").timeoutMs).toBe(10);
    const none = new FakeBackend({ "evaluator:r1:s1": {} });
    await expect(runAgentSession(req(), { backend: none, tracer: recordingTracer(), wallClockLeftMs: () => 0 })).rejects.toMatchObject({ reason: "budget_wall_clock" });
    expect(none.keys()).toEqual([]);
  });
});

describe("nonRetryableFailure", () => {
  it("names failures a second session cannot fix", () => {
    for (const code of ["auth", "cli_missing", "sdk_missing", "aborted", "error_max_budget_usd"]) {
      expect(nonRetryableFailure(result({ error: code }))).toBe(code);
      expect(nonRetryableFailure(result({ error: `${code}: details` }))).toBe(code);
    }
    for (const error of ["timeout", "error_max_turns", "agent_error", "backend_error: boom"]) expect(nonRetryableFailure(result({ error }))).toBeNull();
    expect(nonRetryableFailure(result({ ok: true, error: "auth" }))).toBeNull();
    expect(nonRetryableFailure(result({}))).toBeNull();
  });
});

// The accounting every agent session goes through. Each session's cost is the backend's reported cost
// when it has one, otherwise an estimate from the price table; the session is traced as an invoke_agent
// span with a chat span and one execute_tool span per tool call (DESIGN.md section 5).
import type { AgentBackend, AgentRequest, AgentResult, Usage } from "../backends/types.ts";
import { estimateCostUsd } from "../trace/cost.ts";
import type { SpanAttributes, SpanHandle, Tracer } from "../trace/types.ts";

/** Optional hooks shared by the planner, the evaluator and the orchestrator's worker sessions. */
export interface SessionHooks {
  /** Clock in milliseconds, for span times. Defaults to Date.now. */
  now?: () => number;
  /** Cost estimate used when the backend reports no cost. Defaults to the price table in trace/cost.ts. */
  estimateCost?: (model: string, usage: Usage) => number | undefined;
  /** Called before a session starts. Throwing stops the session from starting (the orchestrator's budget check). */
  beforeSession?: (sessionKey: string) => void;
  /** Called once per finished session, for budget accounting. */
  afterSession?: (outcome: SessionOutcome) => void;
  /** The spend cap for a session about to start, set as AgentRequest.maxBudgetUsd unless the request has one. */
  sessionBudgetUsd?: (req: AgentRequest) => number | undefined;
  /** Set as AgentRequest.signal unless the request has one, so an interrupt aborts the session. */
  signal?: AbortSignal;
}

export interface SessionOutcome {
  req: AgentRequest;
  result: AgentResult;
  /** Reported or estimated cost; 0 when the model has no known price. */
  costUsd: number;
  costEstimated: boolean;
  /** False when the backend reported no cost and the model is not in the price table. */
  costKnown: boolean;
  startedAtMs: number;
}

export interface SessionContext extends SessionHooks {
  backend: AgentBackend;
  tracer: Tracer;
  parent?: SpanHandle;
  round?: number;
}

/** Works out a session's cost: the reported one when present, else an estimate, else unknown. */
export function sessionCost(
  result: AgentResult,
  requestModel: string,
  estimate: (model: string, usage: Usage) => number | undefined = estimateCostUsd,
): { costUsd: number; estimated: boolean; known: boolean } {
  if (typeof result.costUsd === "number" && Number.isFinite(result.costUsd)) {
    return { costUsd: result.costUsd, estimated: false, known: true };
  }
  const est = estimate(result.model || requestModel, result.usage) ?? estimate(requestModel, result.usage);
  if (est === undefined) return { costUsd: 0, estimated: false, known: false };
  return { costUsd: est, estimated: true, known: true };
}

/**
 * Runs one agent session and traces it. A backend that throws is turned into a failed result so the
 * caller's control flow (synthesised handoff, evaluator retry) handles it like any other failure.
 * Errors thrown by beforeSession propagate: that is how a budget stop prevents the session.
 */
export async function runAgentSession(request: AgentRequest, ctx: SessionContext): Promise<SessionOutcome> {
  ctx.beforeSession?.(request.sessionKey);
  const req: AgentRequest = { ...request };
  if (req.maxBudgetUsd === undefined) {
    const cap = ctx.sessionBudgetUsd?.(req);
    if (cap !== undefined) req.maxBudgetUsd = cap;
  }
  if (req.signal === undefined && ctx.signal !== undefined) req.signal = ctx.signal;
  const now = ctx.now ?? Date.now;
  const startedAtMs = now();
  const base: Omit<SpanAttributes, "gen_ai.operation.name"> = {
    "gen_ai.provider.name": ctx.backend.provider,
    "gen_ai.request.model": req.model,
  };
  const span = ctx.tracer.start(
    "invoke_agent",
    {
      ...base,
      "gen_ai.agent.name": req.agentName,
      "longrun.role": req.role,
      "longrun.session_key": req.sessionKey,
      ...(ctx.round !== undefined ? { "longrun.round": ctx.round } : {}),
    },
    ctx.parent,
    startedAtMs,
  );

  let result: AgentResult;
  try {
    result = await ctx.backend.run(req);
  } catch (err) {
    const code = typeof (err as { code?: unknown }).code === "string" ? (err as { code: string }).code : "backend_error";
    result = {
      ok: false,
      finalText: "",
      model: req.model,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      numTurns: 0,
      durationMs: Math.max(0, now() - startedAtMs),
      toolCalls: [],
      error: `${code}: ${(err as Error).message ?? String(err)}`.slice(0, 500),
    };
  }

  const cost = sessionCost(result, req.model, ctx.estimateCost);
  const errorType = result.ok ? null : (result.error?.split(":")[0] ?? "agent_error");
  const usageAttrs = {
    "gen_ai.usage.input_tokens": result.usage.inputTokens,
    "gen_ai.usage.output_tokens": result.usage.outputTokens,
  };

  const chat = ctx.tracer.start("chat", { ...base, "longrun.session_key": req.sessionKey }, span, startedAtMs);
  ctx.tracer.end(
    chat,
    {
      ...usageAttrs,
      "longrun.turns": result.numTurns,
      "longrun.cache_read_tokens": result.usage.cacheReadTokens,
      "longrun.cache_write_tokens": result.usage.cacheWriteTokens,
      "longrun.response_model": result.model,
      ...(errorType ? { "error.type": errorType } : {}),
    },
    startedAtMs + result.durationMs,
  );

  for (const call of result.toolCalls) {
    const tool = ctx.tracer.start(
      "execute_tool",
      { "gen_ai.tool.name": call.name, "gen_ai.tool.call.arguments": call.args, "longrun.session_key": req.sessionKey },
      span,
      startedAtMs + call.startOffsetMs,
    );
    ctx.tracer.end(tool, call.ok ? {} : { "error.type": "tool_error" }, startedAtMs + Math.max(call.startOffsetMs, call.endOffsetMs));
  }

  ctx.tracer.end(
    span,
    {
      ...usageAttrs,
      "longrun.cost_usd": cost.known ? cost.costUsd : null,
      "longrun.cost_estimated": cost.estimated,
      "longrun.turns": result.numTurns,
      ...(errorType ? { "error.type": errorType } : {}),
    },
    Math.max(now(), startedAtMs + result.durationMs),
  );

  const outcome: SessionOutcome = { req, result, costUsd: cost.costUsd, costEstimated: cost.estimated, costKnown: cost.known, startedAtMs };
  ctx.afterSession?.(outcome);
  return outcome;
}

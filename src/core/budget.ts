// Budget tracking and the accounting every agent session goes through.
// Each session's cost is the backend's reported cost when it has one, otherwise an estimate from the
// price table; the session is traced as an invoke_agent span with a chat span and one execute_tool
// span per tool call (DESIGN.md section 5). The orchestrator checks the budget before every session.
import type { AgentBackend, AgentRequest, AgentResult, AgentRole, Usage } from "../backends/types.ts";
import type { Budgets } from "../contract/schema.ts";
import { estimateCostUsd } from "../trace/cost.ts";
import type { SpanAttributes, SpanHandle, Tracer } from "../trace/types.ts";
import type { RoleCost, StopReason } from "./types.ts";

export type BudgetStop = Extract<StopReason, "budget_cost" | "budget_tokens" | "budget_wall_clock">;

const emptyCost = (): RoleCost => ({ costUsd: 0, inputTokens: 0, outputTokens: 0, sessions: 0, durationMs: 0 });

export class BudgetTracker {
  readonly #budgets: Budgets;
  readonly #now: () => number;
  readonly #startedAtMs: number;
  readonly #roles: Record<AgentRole, RoleCost> = { planner: emptyCost(), worker: emptyCost(), evaluator: emptyCost() };

  constructor(budgets: Budgets, now: () => number, startedAtMs: number) {
    this.#budgets = budgets;
    this.#now = now;
    this.#startedAtMs = startedAtMs;
  }

  record(role: AgentRole, r: { costUsd: number; inputTokens: number; outputTokens: number; durationMs: number }): void {
    const c = this.#roles[role];
    c.costUsd += r.costUsd;
    c.inputTokens += r.inputTokens;
    c.outputTokens += r.outputTokens;
    c.durationMs += r.durationMs;
    c.sessions += 1;
  }

  /**
   * First exceeded budget, checked in order cost, tokens, wall clock; null if none.
   * A budget that has been reached counts as spent: starting another session could only overshoot it.
   */
  exceeded(): BudgetStop | null {
    const t = this.totals();
    if (t.costUsd >= this.#budgets.max_cost_usd) return "budget_cost";
    if (t.inputTokens + t.outputTokens >= this.#budgets.max_tokens) return "budget_tokens";
    if (this.#now() - this.#startedAtMs >= this.#budgets.max_wall_minutes * 60_000) return "budget_wall_clock";
    return null;
  }

  byRole(): { planner: RoleCost; worker: RoleCost; evaluator: RoleCost } {
    return { planner: { ...this.#roles.planner }, worker: { ...this.#roles.worker }, evaluator: { ...this.#roles.evaluator } };
  }

  totals(): RoleCost {
    const t = emptyCost();
    for (const c of Object.values(this.#roles)) {
      t.costUsd += c.costUsd;
      t.inputTokens += c.inputTokens;
      t.outputTokens += c.outputTokens;
      t.durationMs += c.durationMs;
      t.sessions += c.sessions;
    }
    return t;
  }
}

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
export async function runAgentSession(req: AgentRequest, ctx: SessionContext): Promise<SessionOutcome> {
  ctx.beforeSession?.(req.sessionKey);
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

// Budget tracking for a run. The orchestrator checks the tracker before every agent session and stops
// the run with the first exceeded budget (cost, then tokens, then wall clock).
import type { AgentRole } from "../backends/types.ts";
import type { Budgets } from "../contract/schema.ts";
import type { RoleCost, StopReason } from "./types.ts";

export type BudgetStop = Extract<StopReason, "budget_cost" | "budget_tokens" | "budget_wall_clock">;

export const emptyCost = (): RoleCost => ({ costUsd: 0, inputTokens: 0, outputTokens: 0, cacheTokens: 0, sessions: 0, durationMs: 0 });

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

  record(role: AgentRole, r: { costUsd: number; inputTokens: number; outputTokens: number; cacheTokens: number; durationMs: number }): void {
    const c = this.#roles[role];
    c.costUsd += r.costUsd;
    c.inputTokens += r.inputTokens;
    c.outputTokens += r.outputTokens;
    c.cacheTokens += r.cacheTokens;
    c.durationMs += r.durationMs;
    c.sessions += 1;
  }

  /** Adds work that was done outside this run's sessions, such as the planner's, with its own session count. */
  addRole(role: AgentRole, r: RoleCost): void {
    const c = this.#roles[role];
    c.costUsd += r.costUsd;
    c.inputTokens += r.inputTokens;
    c.outputTokens += r.outputTokens;
    c.cacheTokens += r.cacheTokens;
    c.durationMs += r.durationMs;
    c.sessions += r.sessions;
  }

  /** What is left of max_cost_usd, never below 0. */
  remainingCostUsd(): number {
    return Math.max(0, this.#budgets.max_cost_usd - this.totals().costUsd);
  }

  /**
   * First exceeded budget, checked in order cost, tokens, wall clock; null if none.
   * A budget that has been reached counts as spent: starting another session could only overshoot it.
   */
  exceeded(): BudgetStop | null {
    const t = this.totals();
    if (t.costUsd >= this.#budgets.max_cost_usd) return "budget_cost";
    // Every token the model processed counts, cached input included: with Claude Code most input is
    // cache reads, and a limit on fresh input alone would almost never trip.
    if (t.inputTokens + t.outputTokens + t.cacheTokens >= this.#budgets.max_tokens) return "budget_tokens";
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
      t.cacheTokens += c.cacheTokens;
      t.durationMs += c.durationMs;
      t.sessions += c.sessions;
    }
    return t;
  }
}

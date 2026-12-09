// The planner: one read-only agent session that turns a goal into a draft sprint contract, with one
// retry that is told exactly what was wrong with the first attempt.
import type { AgentBackend, AgentRequest, AgentResult } from "../backends/types.ts";
import { ContractError, parseContract } from "../contract/schema.ts";
import type { Contract } from "../contract/schema.ts";
import type { SpanHandle, Tracer } from "../trace/types.ts";
import { BackendFailureError, nonRetryableFailure, runAgentSession } from "./session.ts";
import type { SessionHooks } from "./session.ts";
import { gitOk } from "./git.ts";
import { ensureExcluded } from "./worktree.ts";
import { validateOwnershipLayout } from "./ownership.ts";
import { buildPlannerPrompt, newFenceNonce, plannerSystemPrompt } from "./prompts.ts";

const MAX_LISTED_FILES = 400;
const DEFAULT_MAX_WORKERS = 4;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const PLANNER_MAX_TURNS = 40;

export interface PlanOptions {
  repoDir: string;
  goal: string;
  backend: AgentBackend;
  tracer: Tracer;
  model: string;
  maxWorkers?: number;
  parent?: SpanHandle;
  timeoutMs?: number;
  /** Clock and cost estimate hooks. */
  hooks?: SessionHooks;
  /** Budget for planning in US dollars. The planner runs one session at a time, so each session's cap (AgentRequest.maxBudgetUsd) is what is left of it. */
  maxBudgetUsd?: number;
  /** Aborts the planner session; no retry is started after an abort. */
  signal?: AbortSignal;
  /**
   * Wall-clock budget for planning, both attempts together, in milliseconds (default: timeoutMs). Each
   * session's timeout is capped at what is left of it, and no session starts once it is spent.
   */
  maxWallMs?: number;
}

/** The body of the first ```yaml (or ```yml) fenced block, or null if there is none. */
export function extractYamlBlock(text: string): string | null {
  const m = /```ya?ml[^\S\n]*\n([\s\S]*?)```/i.exec(text);
  return m ? (m[1] ?? "") : null;
}

/** Turns planner output into a draft contract, or the list of reasons it is not one. */
export function contractFromReply(text: string, maxWorkers: number): { contract: Contract; issues: [] } | { contract: null; issues: string[] } {
  const yamlText = extractYamlBlock(text);
  if (yamlText === null) return { contract: null, issues: ["the reply had no ```yaml fenced block containing the contract"] };
  let parsed: Contract;
  try {
    parsed = parseContract(yamlText);
  } catch (err) {
    if (err instanceof ContractError) return { contract: null, issues: err.issues };
    throw err;
  }
  // Whatever the planner wrote, only a human approves a contract.
  const contract: Contract = { ...parsed, status: "draft" };
  delete contract.approved_at;
  const issues = validateOwnershipLayout(contract);
  if (contract.workers.length > maxWorkers) issues.push(`the contract has ${contract.workers.length} workers; use at most ${maxWorkers}`);
  return issues.length ? { contract: null, issues } : { contract, issues: [] };
}

/** What a plan() call spent across all its sessions, in the shape BuildOptions.planner takes. */
export interface PlannerSpend {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  /** Cache read plus cache write tokens. */
  cacheTokens: number;
  durationMs: number;
  sessions: number;
}

export interface PlanResult extends PlannerSpend {
  contract: Contract;
  attempts: number;
  /** The final session's result. */
  result: AgentResult;
}

/** Runs the planner (session key "planner:s1", one retry "planner:s2" fed the validation errors). Throws ContractError after the retry fails. */
export async function plan(opts: PlanOptions): Promise<PlanResult> {
  const maxWorkers = opts.maxWorkers ?? DEFAULT_MAX_WORKERS;
  // The CLI writes the plan's trace into <repo>/.traces before any build has run.
  await ensureExcluded(opts.repoDir);
  const tracked = (await gitOk(["ls-files", "-z"], { cwd: opts.repoDir })).split("\0").filter(Boolean);
  const files = tracked.slice(0, MAX_LISTED_FILES);
  const now = opts.hooks?.now ?? Date.now;
  const deadline = now() + (opts.maxWallMs ?? opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  // A plan run on its own gets its own root span so its trace has the same shape as a build.
  const root = opts.parent ?? opts.tracer.start("invoke_agent", { "gen_ai.agent.name": "longrun", "longrun.role": "run", "gen_ai.provider.name": opts.backend.provider, "longrun.phase": "plan" }, undefined, now());
  let costUsd = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheTokens = 0;
  let durationMs = 0;
  let retry: { issues: string[]; previousReply: string } | undefined;
  let issues: string[] = [];
  // The last session's failure code, when it failed rather than replied badly.
  let lastFailure: string | null = null;
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (opts.signal?.aborted) throw new ContractError("planning was interrupted", ["interrupted before the planner finished"]);
      // A fresh fence tag per prompt, so text in the repo cannot know how to close it.
      const nonce = newFenceNonce();
      const req: AgentRequest = {
        role: "planner",
        agentName: "planner",
        sessionKey: `planner:s${attempt}`,
        ...(opts.signal ? { signal: opts.signal } : {}),
        cwd: opts.repoDir,
        systemPrompt: plannerSystemPrompt(nonce),
        prompt: buildPlannerPrompt({ goal: opts.goal, files, totalFiles: tracked.length, maxWorkers, retry, nonce }),
        model: opts.model,
        maxTurns: PLANNER_MAX_TURNS,
        tools: "read",
        allowedCommands: [],
        timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ...(opts.maxBudgetUsd !== undefined ? { maxBudgetUsd: Math.max(0, opts.maxBudgetUsd - costUsd) } : {}),
      };
      const outcome = await runAgentSession(req, { backend: opts.backend, tracer: opts.tracer, parent: root, wallClockLeftMs: () => deadline - now(), ...opts.hooks });
      const { result } = outcome;
      costUsd += outcome.costUsd;
      inputTokens += result.usage.inputTokens;
      outputTokens += result.usage.outputTokens;
      cacheTokens += result.usage.cacheReadTokens + result.usage.cacheWriteTokens;
      durationMs += result.durationMs;
      const out = contractFromReply(result.finalText, maxWorkers);
      if (out.contract) {
        if (!opts.parent) opts.tracer.end(root, { "longrun.cost_usd": costUsd }, now());
        return { contract: out.contract, attempts: attempt, costUsd, inputTokens, outputTokens, cacheTokens, durationMs, sessions: attempt, result };
      }
      issues = result.ok ? out.issues : [`the planner session failed (${result.error ?? "unknown error"})`, ...out.issues];
      lastFailure = result.ok ? null : ((result.error ?? "agent_error").split(":")[0] ?? "agent_error").trim();
      // A missing login, CLI or SDK, an interrupt or a spent cap: a second session would fail the same way.
      const fatal = nonRetryableFailure(result);
      if (fatal !== null) throw new BackendFailureError(fatal, `the planner session ${req.sessionKey}`, result.error ?? fatal);
      retry = { issues, previousReply: result.finalText };
    }
  } catch (err) {
    if (!opts.parent) opts.tracer.end(root, { "error.type": "error", "longrun.cost_usd": costUsd }, now());
    throw err;
  }
  if (!opts.parent) opts.tracer.end(root, { "error.type": "invalid_contract", "longrun.cost_usd": costUsd }, now());
  // Both sessions failed outright: a backend problem, not a contract one.
  if (lastFailure !== null) throw new BackendFailureError(lastFailure, "both planner sessions", issues.join("; "));
  throw new ContractError("the planner did not produce a valid contract after a retry", issues);
}

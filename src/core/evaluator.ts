// The evaluator: a fresh agent session that never saw the build judges the merged result against the
// contract. Its verdict can only make the harness's own check results stricter (combineVerdicts).
import type { AgentBackend, AgentRequest, AgentResult } from "../backends/types.ts";
import type { Contract } from "../contract/schema.ts";
import type { SpanHandle, Tracer } from "../trace/types.ts";
import { nonRetryableFailure, runAgentSession } from "./session.ts";
import type { SessionHooks } from "./session.ts";
import { diffText } from "./git.ts";
import { buildEvaluatorPrompt, evaluatorSystemPrompt, newFenceNonce } from "./prompts.ts";
import { EvaluatorReplySchema } from "./types.ts";
import type { CheckRun, EvaluatorReply, ItemVerdict } from "./types.ts";

const DIFF_MAX_CHARS = 60_000;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;

export interface EvaluateOptions {
  contract: Contract;
  cwd: string;
  /** The git admin directory of cwd's worktree, passed through to the backend request. */
  gitDir?: string;
  baseCommit: string;
  headCommit: string;
  checks: CheckRun[];
  round: number;
  backend: AgentBackend;
  tracer: Tracer;
  model: string;
  parent?: SpanHandle;
  timeoutMs?: number;
  /** Clock, cost estimate and budget hooks from the orchestrator. */
  hooks?: SessionHooks;
}

/** Candidate JSON texts in a reply: every ```json fence (last first), then the last balanced {...} object. */
function jsonCandidates(text: string): string[] {
  const fenced = [...text.matchAll(/```json[^\S\n]*\n([\s\S]*?)```/gi)].map((m) => m[1] ?? "").reverse();
  const objects: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (depth > 0 && inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && depth > 0) inString = true;
    else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0) objects.push(text.slice(start, i + 1));
    }
  }
  const last = objects.at(-1);
  return last === undefined ? fenced : [...fenced, last];
}

/**
 * Parses the evaluator's final text. A reply is valid when it matches EvaluatorReplySchema and every
 * item names a distinct check id from the contract. Returns the problem in plain words otherwise, for the retry.
 */
export function parseEvaluatorReply(text: string, contract: Contract): { reply: EvaluatorReply; problem: null } | { reply: null; problem: string } {
  const candidates = jsonCandidates(text);
  if (candidates.length === 0) return { reply: null, problem: "it contained no JSON object (expected one inside a ```json block)." };
  let problem = "";
  for (const candidate of candidates) {
    let raw: unknown;
    try {
      raw = JSON.parse(candidate);
    } catch (err) {
      problem ||= `the JSON did not parse (${(err as Error).message.slice(0, 200)}).`;
      continue;
    }
    const parsed = EvaluatorReplySchema.safeParse(raw);
    if (!parsed.success) {
      problem ||= `the JSON did not match the schema: ${parsed.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ")}.`;
      continue;
    }
    const known = new Set(contract.checks.map((c) => c.id));
    const seen = new Set<string>();
    const issues: string[] = [];
    for (const item of parsed.data.items) {
      if (!known.has(item.id)) issues.push(`"${item.id.slice(0, 40)}" is not a check id in the contract`);
      else if (seen.has(item.id)) issues.push(`check "${item.id}" appears more than once`);
      seen.add(item.id);
    }
    if (issues.length) {
      problem ||= `${issues.join("; ")}.`;
      continue;
    }
    return { reply: parsed.data, problem: null };
  }
  return { reply: null, problem };
}

/** Workers a check is routed to when it fails: the owners of the deliverables it covers, in contract order. */
export function ownersOfCheck(contract: Contract, checkId: string): string[] {
  const check = contract.checks.find((c) => c.id === checkId);
  if (!check) return [];
  const owners = new Set(contract.deliverables.filter((d) => check.deliverables.includes(d.id)).map((d) => d.owner));
  return contract.workers.map((w) => w.id).filter((id) => owners.has(id));
}

/** Pure: final = pass only if the harness run passed AND the evaluator said pass. A missing evaluator verdict is a fail: nothing ships without an independent verdict. */
export function combineVerdicts(contract: Contract, checks: CheckRun[], reply: EvaluatorReply | null): ItemVerdict[] {
  return contract.checks.map((check) => {
    const run = checks.find((r) => r.checkId === check.id);
    const item = reply?.items.find((i) => i.id === check.id);
    const harness = run?.passed === true ? "pass" : "fail";
    const evaluator = item?.verdict ?? "missing";
    return {
      checkId: check.id,
      harness,
      evaluator,
      final: harness === "pass" && evaluator === "pass" ? "pass" : "fail",
      evidence: item?.evidence ?? "The evaluator gave no verdict for this check.",
      notesForWorker: item?.notes_for_worker ?? "",
      owners: ownersOfCheck(contract, check.id),
    };
  });
}

/** Runs the evaluator ("evaluator:r<round>:s1", tools "check"), with one retry ("evaluator:r<round>:s2") when the reply is missing or invalid. */
export async function evaluate(opts: EvaluateOptions): Promise<{ verdicts: ItemVerdict[]; ok: boolean; summary: string; result: AgentResult }> {
  const diff = await diffText(opts.cwd, opts.baseCommit, opts.headCommit, DIFF_MAX_CHARS);
  const commands = [...new Set(opts.contract.checks.map((c) => c.run))];
  const model = opts.model;
  let problem: string | undefined;
  let result: AgentResult | undefined;

  for (let attempt = 1; attempt <= 2; attempt++) {
    // A fresh fence tag per prompt, so the diff and check output cannot know how to close it.
    const nonce = newFenceNonce();
    const req: AgentRequest = {
      role: "evaluator",
      agentName: "evaluator",
      sessionKey: `evaluator:r${opts.round}:s${attempt}`,
      cwd: opts.cwd,
      ...(opts.gitDir ? { gitDir: opts.gitDir } : {}),
      systemPrompt: evaluatorSystemPrompt(nonce),
      prompt: buildEvaluatorPrompt({ contract: opts.contract, round: opts.round, diff, checks: opts.checks, retryProblem: problem, nonce }),
      model,
      maxTurns: opts.contract.budgets.max_turns_per_session,
      tools: "check",
      allowedCommands: commands,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    };
    const outcome = await runAgentSession(req, { backend: opts.backend, tracer: opts.tracer, parent: opts.parent, round: opts.round, ...opts.hooks });
    result = outcome.result;
    const parsed = parseEvaluatorReply(result.finalText, opts.contract);
    if (parsed.reply) {
      return { verdicts: combineVerdicts(opts.contract, opts.checks, parsed.reply), ok: true, summary: parsed.reply.summary, result };
    }
    problem = result.ok ? parsed.problem : `the session failed (${result.error ?? "unknown error"}) and ${parsed.problem}`;
    // A missing login, CLI or SDK, an interrupt or a spent cap: a second session would fail the same way.
    if (nonRetryableFailure(result) !== null) break;
  }
  // The loop always runs at least once, so result is set here.
  const last = result as AgentResult;
  return {
    verdicts: combineVerdicts(opts.contract, opts.checks, null),
    ok: false,
    summary: `The evaluator gave no valid reply${nonRetryableFailure(last) !== null ? " (not retried)" : " after a retry"}: ${problem ?? "unknown problem"}`,
    result: last,
  };
}

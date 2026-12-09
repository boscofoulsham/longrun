// Helpers several commands share: repo and path resolution, backend construction, contract summary.
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { AgentBackend } from "../backends/types.ts";
import { costNotApplicable } from "../report/markdown.ts";
import type { Contract } from "../contract/schema.ts";
import { ContractError, loadContract } from "../contract/schema.ts";
import type { BuildOptions, SessionEvent } from "../core/orchestrator.ts";
import type { RunSummary } from "../core/types.ts";
import { VERSION } from "../version.ts";
import { CliError, str, type BackendChoice, type Values } from "./args.ts";
import { formatCost, formatDuration, formatTokens, oneLine, type Io, type Output } from "./output.ts";

export type FinishableBackend = AgentBackend & { finish(): Promise<void> };

export async function resolveRepo(values: Values, io: Io): Promise<string> {
  const repo = resolve(io.cwd, str(values, "repo") ?? ".");
  const info = await stat(repo).catch(() => null);
  if (!info?.isDirectory()) {
    throw new CliError(`repository directory not found: ${repo}`, { hint: "Pass --repo <dir> or run from inside the repository." });
  }
  return repo;
}

/** Explicit paths are relative to the current directory, like any other CLI. */
export function resolveFrom(io: Io, path: string): string {
  return isAbsolute(path) ? path : resolve(io.cwd, path);
}

export function defaultContractPath(repo: string): string {
  return join(repo, "contract.yaml");
}

export async function readContract(path: string): Promise<Contract> {
  try {
    return await loadContract(path);
  } catch (err) {
    if (err instanceof ContractError) {
      const [head = "contract is invalid", ...issues] = err.message.split("\n");
      throw new CliError(`${path}: ${head}`, { hint: "Fix the issues above, then run the command again.", details: issues.map((i) => i.trim()) });
    }
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CliError(`contract not found: ${path}`, { hint: 'Write one with "longrun plan --goal <text>" or pass the path to your contract.' });
    }
    throw err;
  }
}

export async function createBackendFor(choice: BackendChoice, io: Io, goal: string): Promise<FinishableBackend> {
  const { createBackend } = await import("../backends/index.ts");
  const spec: Parameters<typeof createBackend>[0] = { name: choice.name };
  if (choice.recording) spec.recording = resolveFrom(io, choice.recording);
  if (choice.script) spec.script = resolveFrom(io, choice.script);
  if (choice.claudePath) spec.claudePath = resolveFrom(io, choice.claudePath);
  if (choice.mcpConfig) spec.mcpConfig = resolveFrom(io, choice.mcpConfig);
  if (choice.relayDir) spec.relayDir = resolveFrom(io, choice.relayDir);
  if (choice.record) {
    const dir = resolveFrom(io, choice.record);
    spec.record = dir;
    spec.recordMeta = {
      name: basename(dir),
      source: choice.name === "scripted" ? "scripted" : "live",
      // Under the relay the requested model is not what answers; the recording says so.
      model: choice.name === "relay" ? "relay" : choice.model,
      goal,
      longrunVersion: VERSION,
    };
  }
  return createBackend(spec);
}

export function summariseContract(contract: Contract, out: Output): void {
  out.line(out.style("bold", "Contract"));
  out.line(`  goal: ${oneLine(contract.goal, 300)}`);
  out.line(`  base: ${oneLine(contract.base, 80)}   status: ${contract.status}`);
  out.line();
  out.line(out.style("bold", `Workers (${contract.workers.length})`));
  for (const w of contract.workers) {
    const after = w.depends_on.length ? `  after: ${w.depends_on.join(", ")}` : "";
    out.line(`  ${w.id}: ${oneLine(w.role)}${after}`);
    out.line(`    owns: ${w.owns.map((p) => oneLine(p, 80)).join(", ")}`);
  }
  out.line();
  out.line(out.style("bold", `Deliverables (${contract.deliverables.length})`));
  for (const d of contract.deliverables) out.line(`  ${d.id} (${d.owner}): ${oneLine(d.description, 160)}`);
  out.line();
  out.line(out.style("bold", `Acceptance checks (${contract.checks.length})`));
  for (const c of contract.checks) {
    out.line(`  ${c.id}: ${oneLine(c.run, 160)}`);
    out.line(`    covers: ${c.deliverables.join(", ")}   timeout: ${formatDuration(c.timeout_ms)}`);
  }
  if (contract.worker_commands.length) {
    out.line();
    out.line(out.style("bold", `Extra commands every worker may run (${contract.worker_commands.length})`));
    for (const c of contract.worker_commands) out.line(`  ${oneLine(c, 160)}`);
  }
  out.line();
  const b = contract.budgets;
  out.line(out.style("bold", "Budgets"));
  out.line(
    `  cost <= ${formatCost(b.max_cost_usd)}, tokens <= ${formatTokens(b.max_tokens)}, wall clock <= ${b.max_wall_minutes} min, ` +
      `${b.max_rounds} round${b.max_rounds === 1 ? "" : "s"}, ${b.max_turns_per_session} turns per session, ${b.max_sessions_per_worker} sessions per worker`,
  );
  const models = Object.entries(contract.models);
  if (models.length) out.line(`  models: ${models.map(([r, m]) => `${r}=${m}`).join(", ")}`);
  out.line();
}

/** The short block printed after build, merge and demo. */
export function summariseRun(summary: RunSummary, out: Output, title = "Result"): void {
  const ok = summary.status === "passed" || summary.status === "merged";
  out.line(out.style("bold", title));
  out.line(`  run:      ${summary.runId}`);
  out.line(`  status:   ${ok ? out.pass(summary.status) : out.fail(summary.status)} (${summary.stopReason})`);
  out.line(`  rounds:   ${summary.rounds.length}`);
  out.line(
    summary.backend === "relay"
      ? "  cost:     unreported (relay: the answering agents report no usage)"
      : costNotApplicable(summary)
        ? `  cost:     n/a (${summary.backend}: no model was called)`
        : `  cost:     ${formatCost(summary.totals.costUsd)} (${formatTokens(summary.totals.inputTokens)} in, ${formatTokens(summary.totals.outputTokens)} out)`,
  );
  out.line(`  duration: ${formatDuration(summary.durationMs)}`);
  out.line(`  branch:   ${summary.integrationBranch}`);
  if (summary.integrity) {
    // Loud on purpose: the run must not be evaluated or merged, and a line may say a record is missing.
    out.line(`  ${out.fail("INTEGRITY")} stopped after ${oneLine(summary.integrity.step, 200)}; longrun evaluate and merge refuse this run:`);
    for (const p of summary.integrity.problems) out.line(`    - ${oneLine(p, 400)}`);
  }
  const last = summary.rounds[summary.rounds.length - 1];
  if (last) {
    for (const v of last.verdicts) {
      out.line(`  ${v.final === "pass" ? out.pass("pass") : out.fail("FAIL")}  ${v.checkId}`);
    }
  }
}

/** Maps any thrown value to the printed error and exit code. LONGRUN_DEBUG=1 adds the stack. */
export function reportError(err: unknown, out: Output, io: Io): number {
  const debug = io.env["LONGRUN_DEBUG"] === "1";
  if (err instanceof CliError) {
    out.error(err.message, err.hint, err.details);
    return err.exitCode;
  }
  if (err instanceof ContractError) {
    const [head = "contract is invalid", ...issues] = err.message.split("\n");
    out.error(head, "Fix the contract and try again.", issues.map((i) => i.trim()));
    return 1;
  }
  const message = oneLine(err instanceof Error ? err.message : String(err), 400);
  const code = err instanceof Error ? (err as { code?: unknown }).code : undefined;
  // An agent session failed (core/session.ts BackendFailureError): point at the backend, not the contract.
  const backendFailure = err instanceof Error && err.name === "BackendFailureError";
  out.error(message, backendFailure ? backendHint(code) : hintFor(code), []);
  if (debug && err instanceof Error && err.stack) io.stderr(`${err.stack}\n`);
  return 1;
}

function backendHint(code: unknown): string {
  const specific = hintFor(code);
  return specific === GENERIC_HINT ? "Is the claude CLI installed and logged in? Try: claude -p 'ok'. Set LONGRUN_DEBUG=1 for a stack trace." : specific;
}

const GENERIC_HINT = "Set LONGRUN_DEBUG=1 for a stack trace.";

function hintFor(code: unknown): string {
  if (code === "auth") return "Set ANTHROPIC_API_KEY, or log in with the claude CLI and use --backend cli.";
  if (code === "cli_missing") return "Is the claude CLI installed and logged in? Try: claude -p 'ok', or pass --claude-path <path>.";
  if (code === "sdk_missing") return "Install @anthropic-ai/claude-agent-sdk, or use --backend cli.";
  if (code === "aborted") return "The session was interrupted; run the command again when ready.";
  if (code === "error_max_budget_usd") return "The session reached its spend cap; raise the budget (--max-cost-usd, or max_cost_usd in the contract) and try again.";
  if (code === "replay_missing") return "The recording does not cover this run. Re-record it or use a different recording.";
  if (code === "replay_invalid") return "The recording is malformed or was edited by hand (for example a read-only session carries a patch). Do not replay it; record it again.";
  return GENERIC_HINT;
}

/** What the planner spent, as build takes it. */
export type PlannerSpend = NonNullable<BuildOptions["planner"]> & {
  /** Cache read plus write tokens. Optional until BuildOptions.planner carries it; old sidecars read as 0. */
  cacheTokens?: number;
};

export const PLAN_SIDECAR_FORMAT = "longrun.plan/v1";

export function planSidecarPath(contractPath: string): string {
  return `${contractPath}.plan.json`;
}

/** Records what planning cost next to the contract, so a later "longrun build" can count it. */
export async function writePlanSidecar(
  contractPath: string,
  info: { goal: string; model: string; createdAt: string } & PlannerSpend,
): Promise<void> {
  const body = {
    format: PLAN_SIDECAR_FORMAT,
    goal: info.goal,
    model: info.model,
    costUsd: info.costUsd,
    inputTokens: info.inputTokens,
    outputTokens: info.outputTokens,
    cacheTokens: info.cacheTokens ?? 0,
    durationMs: info.durationMs,
    sessions: info.sessions,
    createdAt: info.createdAt,
  };
  await writeFile(planSidecarPath(contractPath), `${JSON.stringify(body, null, 2)}\n`, "utf8");
}

/** The planner spend from the sidecar, or undefined when it is missing, unreadable or was written for a different goal. */
export async function readPlanSidecar(contractPath: string, goal: string): Promise<PlannerSpend | undefined> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(planSidecarPath(contractPath), "utf8"));
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  if (o["format"] !== PLAN_SIDECAR_FORMAT || o["goal"] !== goal) return undefined;
  const num = (k: string): number | undefined => {
    const v = o[k];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
  };
  const costUsd = num("costUsd");
  const inputTokens = num("inputTokens");
  const outputTokens = num("outputTokens");
  const durationMs = num("durationMs");
  const sessions = num("sessions");
  if (costUsd === undefined || inputTokens === undefined || outputTokens === undefined || durationMs === undefined || sessions === undefined) {
    return undefined;
  }
  return { costUsd, inputTokens, outputTokens, cacheTokens: num("cacheTokens") ?? 0, durationMs, sessions };
}

function sessionDetail(e: SessionEvent): string {
  const cost = e.costUsd > 0 ? `, ${formatCost(e.costUsd)}` : "";
  return `(${formatTokens(e.inputTokens)} in, ${formatTokens(e.outputTokens)} out${cost})`;
}

/**
 * Progress callbacks for runBuild. Worker lines come from the orchestrator's log, so their tokens and cost
 * are appended to the line that names the session; evaluator sessions have no log line and get their own.
 */
export function progressReporter(out: Output): Pick<BuildOptions, "log" | "onEvent"> {
  const pending = new Map<string, string>();
  return {
    onEvent: (e) => {
      if (e.role === "worker") pending.set(e.key, sessionDetail(e));
      else out.progress(`${e.key} ${sessionDetail(e)}`);
    },
    log: (line) => {
      for (const [key, detail] of pending) {
        if (line.includes(` ${key} `)) {
          pending.delete(key);
          out.progress(`${line} ${detail}`);
          return;
        }
      }
      out.progress(line);
    },
  };
}

const INTERRUPT_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Turns the first SIGINT, SIGTERM or SIGHUP (the terminal closed) into controller.abort(), so the run
 * stops cleanly (running sessions and checks are aborted, worktrees removed, summary written); a second
 * one exits at once with 130, and the process 'exit' handler in core/children.ts kills every process
 * group still running. Returns the function that removes the handlers.
 */
export function interruptOnSignals(controller: AbortController, out: Output, exit: (code: number) => void = (code) => process.exit(code)): () => void {
  let received = 0;
  const handler = (signal: NodeJS.Signals): void => {
    received += 1;
    if (received > 1) {
      exit(130);
      return;
    }
    // After SIGHUP the terminal may be gone: a failed write must not stop the clean shutdown.
    try {
      out.warn(`${signal}: stopping once the running sessions and checks end. Send it again to quit at once.`);
    } catch {
      // Nowhere to report it.
    }
    controller.abort();
  };
  for (const s of INTERRUPT_SIGNALS) process.on(s, handler);
  return () => {
    for (const s of INTERRUPT_SIGNALS) process.off(s, handler);
  };
}

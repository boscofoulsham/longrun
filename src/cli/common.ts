// Helpers several commands share: repo and path resolution, backend construction, contract summary.
import { stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { AgentBackend } from "../backends/types.ts";
import type { Contract } from "../contract/schema.ts";
import { ContractError, loadContract } from "../contract/schema.ts";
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
  if (choice.record) {
    const dir = resolveFrom(io, choice.record);
    spec.record = dir;
    spec.recordMeta = {
      name: basename(dir),
      source: choice.name === "scripted" ? "scripted" : "live",
      model: choice.model,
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
export function summariseRun(summary: RunSummary, out: Output): void {
  const ok = summary.status === "passed" || summary.status === "merged";
  out.line(out.style("bold", "Result"));
  out.line(`  run:      ${summary.runId}`);
  out.line(`  status:   ${ok ? out.pass(summary.status) : out.fail(summary.status)} (${summary.stopReason})`);
  out.line(`  rounds:   ${summary.rounds.length}`);
  out.line(
    `  cost:     ${formatCost(summary.totals.costUsd)} (${formatTokens(summary.totals.inputTokens)} in, ${formatTokens(summary.totals.outputTokens)} out)`,
  );
  out.line(`  duration: ${formatDuration(summary.durationMs)}`);
  out.line(`  branch:   ${summary.integrationBranch}`);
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
  out.error(message, hintFor(code), []);
  if (debug && err instanceof Error && err.stack) io.stderr(`${err.stack}\n`);
  return 1;
}

function hintFor(code: unknown): string {
  if (code === "auth") return "Set ANTHROPIC_API_KEY, or log in with the claude CLI and use --backend cli.";
  if (code === "replay_missing") return "The recording does not cover this run. Re-record it or use a different recording.";
  return "Set LONGRUN_DEBUG=1 for a stack trace.";
}

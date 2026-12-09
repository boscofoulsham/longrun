// Runs the whole harness (plan, approve, build, merge) on the demo goal and records every agent session.
//
//   node scripts/make-demo-recording.ts                       scripted backend, writes examples/demo-goal/recording
//   node scripts/make-demo-recording.ts --backend cli --source live --out <dir>
//
// The scripted run is hand-written agent behaviour (examples/demo-goal/scripted.yaml) played through the real
// orchestrator, and its manifest says so. A live run needs a model and is normally done by scripts/proof-run.ts.
// This module also holds the helpers the proof and solo scripts share.
import { execFile } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { stringify } from "yaml";
import type { Contract } from "../src/contract/schema.ts";
import { stringifyContract } from "../src/contract/schema.ts";
import type { RoleCost, RunSummary } from "../src/core/types.ts";
import { VERSION } from "../src/version.ts";
import type { AcceptanceResult } from "./acceptance.ts";
import { runAcceptance } from "./acceptance.ts";

const execFileAsync = promisify(execFile);

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(here, "..");
export const DEMO_DIR = join(ROOT, "examples", "demo-goal");
export const DEFAULT_MODEL = "claude-sonnet-5-5";

export type BackendName = "scripted" | "cli" | "sdk";

export interface DemoRunOptions {
  backend: BackendName;
  source: "scripted" | "live";
  model: string;
  /** Where the recorder writes manifest.json and sessions.jsonl. */
  recordingDir: string;
  /** Run name stored in the manifest. */
  name: string;
  notes?: string;
  /** Overrides the contract's cost budget before approval (live runs). */
  maxCostUsd?: number;
  scriptPath?: string;
  claudePath?: string;
  /** Parent directory for the throwaway repo. Defaults to the system temp directory. */
  tmpRoot?: string;
  keepRepo?: boolean;
  log?: (line: string) => void;
}

export interface DemoRunResult {
  runId: string;
  summary: RunSummary;
  contract: Contract;
  contractYaml: string;
  plannerCostUsd: number;
  plannerDurationMs: number;
  acceptance: AcceptanceResult;
  /** Which branch acceptance ran on: the merged result, or the integration branch when the run never merged. */
  acceptanceOn: "result" | "integration";
  /** Wall clock for plan, build, merge and acceptance together. */
  durationMs: number;
  /** Markdown report for the run, from the trace and summary. */
  reportMarkdown: string;
  /** Only set when keepRepo is true. */
  repoDir?: string;
}

/** The goal text exactly as the user would give it. */
export function readGoal(): Promise<string> {
  return readFile(join(DEMO_DIR, "goal.md"), "utf8");
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

/** Copies the starting repo to a fresh directory under parent and commits it on main. */
export async function prepareRepo(parent: string, name: string): Promise<string> {
  const dir = join(parent, name);
  await cp(join(DEMO_DIR, "repo"), dir, { recursive: true });
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "longrun demo"]);
  await git(dir, ["config", "user.email", "demo@localhost"]);
  await git(dir, ["config", "commit.gpgsign", "false"]);
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "demo: starting repository"]);
  return dir;
}

/** Checks out a local branch into a new worktree beside the repo, so acceptance sees only the merged result. */
async function checkoutBranch(repoDir: string, branch: string, dest: string): Promise<string> {
  await git(repoDir, ["worktree", "add", "-q", dest, branch]);
  return dest;
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** True when this machine has a Claude login the cli backend can use. */
async function hasClaudeLogin(): Promise<boolean> {
  return (await exists(join(homedir(), ".claude", ".credentials.json"))) || (await exists(join(homedir(), ".claude.json")));
}

/**
 * Live runs spend money, so refuse early with a clear message instead of failing in the first session.
 * Returns the problem, or null when a model call can be attempted.
 */
export async function credentialsProblem(backend: "cli" | "sdk"): Promise<string | null> {
  if (process.env["ANTHROPIC_API_KEY"]) return null;
  if (backend === "sdk") return "ANTHROPIC_API_KEY is not set. The sdk backend needs it.";
  try {
    await execFileAsync("claude", ["--version"], { timeout: 20_000 });
  } catch {
    return "The claude command was not found or does not run. Install Claude Code (npm install -g @anthropic-ai/claude-code) or set ANTHROPIC_API_KEY.";
  }
  if (!(await hasClaudeLogin())) {
    return "No ANTHROPIC_API_KEY is set and no Claude login was found. Set ANTHROPIC_API_KEY, or run `claude` once to log in.";
  }
  return null;
}

export async function requireCredentials(backend: "cli" | "sdk"): Promise<void> {
  const problem = await credentialsProblem(backend);
  if (problem) throw new Error(`Refusing to start: ${problem} These scripts call real models and spend money.`);
}

function emptyRole(): RoleCost {
  return { costUsd: 0, inputTokens: 0, outputTokens: 0, sessions: 0, durationMs: 0 };
}

/**
 * Plan, approve, build and merge the demo goal in a throwaway repo, recording every session, then run the
 * held-out acceptance tests on the merged result.
 */
export async function runDemoGoal(opts: DemoRunOptions): Promise<DemoRunResult> {
  const log = opts.log ?? (() => undefined);
  const started = Date.now();
  const goal = await readGoal();
  const tmp = await mkdtemp(join(opts.tmpRoot ?? tmpdir(), "longrun-demo-run-"));
  try {
    const repoDir = await prepareRepo(tmp, "repo");
    await mkdir(join(repoDir, ".traces"), { recursive: true });

    const { createBackend } = await import("../src/backends/index.ts");
    const { plan } = await import("../src/core/planner.ts");
    const { runBuild, mergeRun, newRunId, runDirFor } = await import("../src/core/orchestrator.ts");
    const { createFileTracer } = await import("../src/trace/writer.ts");
    const { loadRun } = await import("../src/report/load.ts");
    const { renderMarkdown } = await import("../src/report/markdown.ts");

    const spec: Parameters<typeof createBackend>[0] = {
      name: opts.backend,
      record: opts.recordingDir,
      recordMeta: {
        name: opts.name,
        source: opts.source,
        model: opts.backend === "scripted" ? "scripted" : opts.model,
        goal: goal.trim(),
        longrunVersion: VERSION,
        ...(opts.notes ? { notes: opts.notes } : {}),
      },
    };
    if (opts.backend === "scripted") spec.script = opts.scriptPath ?? join(DEMO_DIR, "scripted.yaml");
    if (opts.claudePath) spec.claudePath = opts.claudePath;
    const backend = await createBackend(spec);

    const runId = newRunId();
    const planTracer = createFileTracer(join(repoDir, ".traces", `plan-${runId}.jsonl`));
    const tracer = createFileTracer(join(repoDir, ".traces", `${runId}.jsonl`));
    let summary: RunSummary;
    let contract: Contract;
    let plannerCostUsd = 0;
    let plannerDurationMs = 0;
    try {
      log(`planning with the ${opts.backend} backend`);
      const planned = await plan({ repoDir, goal: goal.trim(), backend, tracer: planTracer, model: opts.model });
      plannerCostUsd = planned.costUsd;
      plannerDurationMs = planned.result.durationMs;
      contract = {
        ...planned.contract,
        status: "approved",
        approved_at: new Date().toISOString(),
        budgets: { ...planned.contract.budgets, ...(opts.maxCostUsd !== undefined ? { max_cost_usd: opts.maxCostUsd } : {}) },
      };
      log(`contract approved: ${contract.workers.length} workers, ${contract.checks.length} checks`);
      summary = await runBuild({ repoDir, contract, backend, tracer, defaultModel: opts.model, runId, log });
      if (summary.status === "passed") {
        summary = await mergeRun({ repoDir, runId, tracer });
      }
    } finally {
      await planTracer.flush();
      await tracer.flush();
      await backend.finish();
    }

    let acceptance: AcceptanceResult = { passed: 0, failed: 0, total: 0 };
    const acceptanceOn = summary.merge ? "result" : "integration";
    const checkout = await checkoutBranch(repoDir, summary.merge?.into ?? summary.integrationBranch, join(tmp, "result"));
    acceptance = await runAcceptance(checkout);

    const { summary: loaded, spans } = await loadRun(runDirFor(repoDir, runId));
    const result: DemoRunResult = {
      runId,
      summary,
      contract,
      contractYaml: stringifyContract(contract),
      plannerCostUsd,
      plannerDurationMs,
      acceptance,
      acceptanceOn,
      durationMs: Date.now() - started,
      reportMarkdown: renderMarkdown(loaded, spans),
    };
    if (opts.keepRepo) result.repoDir = repoDir;
    return result;
  } finally {
    if (!opts.keepRepo) await rm(tmp, { recursive: true, force: true });
  }
}

export interface FinalVerdict {
  round: number;
  checkId: string;
  harness: string;
  evaluator: string;
  final: string;
}

/** The evaluator's and the harness's verdict for every check in every round. */
export function verdictsOf(summary: RunSummary): FinalVerdict[] {
  return summary.rounds.flatMap((r) =>
    r.verdicts.map((v) => ({ round: r.round, checkId: v.checkId, harness: v.harness, evaluator: v.evaluator, final: v.final })),
  );
}

/**
 * Cost by role. The planner runs before runBuild, so when the build summary has no planner sessions its cost
 * comes from the plan result instead.
 */
export function costByRoleOf(summary: RunSummary, plannerCostUsd: number, plannerDurationMs: number): Record<"planner" | "worker" | "evaluator", RoleCost> {
  const planner = summary.costByRole.planner.sessions > 0 ? summary.costByRole.planner : { ...emptyRole(), costUsd: plannerCostUsd, sessions: 1, durationMs: plannerDurationMs };
  return { planner, worker: summary.costByRole.worker, evaluator: summary.costByRole.evaluator };
}

export function totalCostUsd(byRole: Record<"planner" | "worker" | "evaluator", RoleCost>): number {
  return byRole.planner.costUsd + byRole.worker.costUsd + byRole.evaluator.costUsd;
}

/** Everything one harness run writes next to its recording. */
export async function writeRunFiles(
  dir: string,
  res: DemoRunResult,
  extra: Record<string, unknown> & { source: "scripted" | "live" },
): Promise<void> {
  const byRole = costByRoleOf(res.summary, res.plannerCostUsd, res.plannerDurationMs);
  const runJson = {
    format: "longrun.demo-run/v1",
    ...extra,
    status: res.summary.status,
    stopReason: res.summary.stopReason,
    rounds: res.summary.rounds.length,
    durationMs: res.durationMs,
    cost:
      extra.source === "scripted"
        ? { totalUsd: null, note: "Scripted sessions call no model and report no cost." }
        : { totalUsd: totalCostUsd(byRole), byRole },
    verdicts: verdictsOf(res.summary),
    acceptance: res.acceptance,
    acceptanceOn: res.acceptanceOn,
    merged: res.summary.merge?.passed ?? false,
    contract: res.contractYaml,
  };
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "run.json"), `${JSON.stringify(runJson, null, 2)}\n`);
  await writeFile(join(dir, "report.md"), res.reportMarkdown);
  await writeFile(join(dir, "contract.yaml"), res.contractYaml);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      backend: { type: "string", default: "scripted" },
      source: { type: "string" },
      out: { type: "string", default: join(DEMO_DIR, "recording") },
      model: { type: "string", default: DEFAULT_MODEL },
      script: { type: "string" },
      "max-cost-usd": { type: "string" },
      name: { type: "string" },
      keep: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(
      "usage: node scripts/make-demo-recording.ts [--backend scripted|cli|sdk] [--source scripted|live] [--out <dir>]\n" +
        "         [--model <id>] [--script <file>] [--max-cost-usd <n>] [--name <name>] [--keep]\n",
    );
    return;
  }
  const backend = values.backend as BackendName;
  if (backend !== "scripted" && backend !== "cli" && backend !== "sdk") throw new Error(`--backend must be scripted, cli or sdk, not "${values.backend}"`);
  const source = values.source ?? (backend === "scripted" ? "scripted" : "live");
  if (source !== "scripted" && source !== "live") throw new Error(`--source must be scripted or live, not "${source}"`);
  if ((backend === "scripted") !== (source === "scripted")) {
    throw new Error("--source scripted goes with --backend scripted, and --source live with --backend cli or sdk");
  }
  if (backend !== "scripted") await requireCredentials(backend);
  const out = resolve(values.out);
  const maxCost = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
  if (maxCost !== undefined && !(maxCost > 0)) throw new Error("--max-cost-usd must be a positive number");

  await rm(out, { recursive: true, force: true });
  const opts: DemoRunOptions = {
    backend,
    source,
    model: values.model,
    recordingDir: out,
    name: values.name ?? (source === "scripted" ? "demo-goal-scripted" : "demo-goal-live"),
    notes:
      source === "scripted"
        ? "Hand-written sessions from examples/demo-goal/scripted.yaml, played through the real planner, orchestrator, checks, evaluator and merge. Not model output."
        : `Live run on the ${backend} backend with ${values.model}.`,
    keepRepo: values.keep,
    log: (line) => process.stderr.write(`${line}\n`),
  };
  if (maxCost !== undefined) opts.maxCostUsd = maxCost;
  if (values.script) opts.scriptPath = resolve(values.script);
  const res = await runDemoGoal(opts);

  await writeRunFiles(out, res, { source, backend, model: source === "scripted" ? "scripted" : values.model });
  process.stdout.write(
    stringify({ status: res.summary.status, rounds: res.summary.rounds.length, acceptance: res.acceptance, out }),
  );
  if (res.summary.status !== "merged" || res.acceptance.failed > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

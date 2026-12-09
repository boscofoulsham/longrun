import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { saveContract, type Contract } from "../contract/schema.ts";
import {
  BACKEND_OPTIONS,
  CliError,
  backendChoice,
  flag,
  helpText,
  intOption,
  parseCommandArgs,
  REPO_OPTION,
  str,
  type BackendChoice,
  type CommandSpec,
} from "./args.ts";
import { assertOwnershipLayout, markApproved } from "./approve.ts";
import { BASELINE_NOTE, BASELINE_OPTIONS, reviewBaseline } from "./baseline.ts";
import {
  createBackendFor,
  defaultContractPath,
  reportError,
  resolveFrom,
  writePlanSidecar,
  type PlannerSpend,
  resolveRepo,
  summariseContract,
} from "./common.ts";
import { formatCost, Output, type Io } from "./output.ts";

export const spec: CommandSpec = {
  name: "plan",
  summary: "Have the planner write a sprint contract for a goal",
  usage: "plan (--goal <text> | --goal-file <path>) [--out contract.yaml] [--workers <n>] [--yes] [--strict] [--skip-baseline] [options]",
  description:
    "Runs the planner (read-only) over the repository and writes a draft contract, then prints it so you can read\n" +
    "what will run: workers and the paths they own, deliverables, acceptance checks and budgets. Approving sets\n" +
    "status: approved. Without a terminal and without --yes the contract stays a draft.\n" +
    "Also writes <contract>.plan.json beside the contract: what planning cost (tokens, dollars, time). \"longrun build\"\n" +
    "reads it when its goal matches the contract's, so planning counts in the run's report and budgets.\n" +
    "Approving or editing the contract leaves it alone.\n" +
    BASELINE_NOTE,
  options: {
    goal: { type: "string", value: "<text>", description: "The goal, as text" },
    "goal-file": { type: "string", value: "<path>", description: "Read the goal from a file" },
    out: { type: "string", value: "<path>", description: "Where to write the contract (default: <repo>/contract.yaml)" },
    workers: { type: "string", value: "<n>", description: "Most workers the planner may use (1 to 16)" },
    "max-cost-usd": { type: "string", value: "<usd>", description: "Spend cap for planning, passed to each planner session (default 1)" },
    yes: { type: "boolean", description: "Approve without asking" },
    ...BASELINE_OPTIONS,
    ...REPO_OPTION,
    ...BACKEND_OPTIONS,
  },
  maxPositionals: 0,
};

/** Planning is one or two read-only sessions; a dollar is far more than either should need. */
const DEFAULT_PLAN_BUDGET_USD = 1;

export interface PlanRun {
  repo: string;
  goal: string;
  contractPath: string;
  maxWorkers?: number;
  /** Spend cap for planning in US dollars. */
  maxCostUsd?: number;
  yes: boolean;
  /** Refuse approval when a check already passes on the base commit. */
  strict?: boolean;
  /** Do not run the baseline review. */
  skipBaseline?: boolean;
  backend: BackendChoice;
}

export interface PlanOutcome {
  contract: Contract;
  contractPath: string;
  approved: boolean;
  planner: PlannerSpend;
}

export async function executePlan(opts: PlanRun, io: Io, out: Output): Promise<PlanOutcome> {
  const { plan } = await import("../core/planner.ts");
  const { createFileTracer } = await import("../trace/writer.ts");
  const { newRunId } = await import("../core/orchestrator.ts");
  const backend = await createBackendFor(opts.backend, io, opts.goal);
  const tracer = createFileTracer(join(opts.repo, ".traces", `plan-${newRunId(io.now())}.jsonl`));
  out.progress(`planning with ${opts.backend.name} backend, model ${opts.backend.model}`);
  let planned;
  try {
    const planOpts: Parameters<typeof plan>[0] = {
      repoDir: opts.repo,
      goal: opts.goal,
      backend,
      tracer,
      model: opts.backend.model,
    };
    if (opts.maxWorkers !== undefined) planOpts.maxWorkers = opts.maxWorkers;
    planOpts.maxBudgetUsd = opts.maxCostUsd ?? DEFAULT_PLAN_BUDGET_USD;
    const { interruptOnSignals } = await import("./common.ts");
    const controller = new AbortController();
    planOpts.signal = controller.signal;
    const removeHandlers = interruptOnSignals(controller, out);
    try {
      planned = await plan(planOpts);
    } finally {
      removeHandlers();
    }
  } finally {
    await tracer.flush();
    await backend.finish();
  }
  await assertOwnershipLayout(planned.contract);
  await saveContract(opts.contractPath, planned.contract);
  const planner: PlannerSpend = {
    costUsd: planned.costUsd,
    inputTokens: planned.inputTokens,
    outputTokens: planned.outputTokens,
    cacheTokens: planned.cacheTokens,
    durationMs: planned.durationMs,
    sessions: planned.sessions,
  };
  await writePlanSidecar(opts.contractPath, {
    ...planner,
    goal: planned.contract.goal,
    model: opts.backend.model,
    createdAt: new Date(io.now()).toISOString(),
  });
  out.progress(`planner done in ${planned.attempts} attempt${planned.attempts === 1 ? "" : "s"} (${planCostText(opts.backend.name, planned.costUsd)})`);
  out.line();
  summariseContract(planned.contract, out);
  out.line(`Draft written to ${opts.contractPath}`);

  let approve = opts.yes;
  if (!approve && io.stdinIsTTY) approve = await io.confirm("Approve this contract? [y/N] ");
  if (!approve) {
    const hint = opts.yes ? "" : io.stdinIsTTY ? "Not approved." : "No terminal to ask on, so it stays a draft.";
    out.line(`${hint} To approve it after reading or editing: longrun approve ${opts.contractPath}`.trim());
    return { contract: planned.contract, contractPath: opts.contractPath, approved: false, planner };
  }
  await reviewBaseline({ repo: opts.repo, contract: planned.contract, out, strict: opts.strict ?? false, skip: opts.skipBaseline ?? false });
  const contract = markApproved(planned.contract, new Date(io.now()));
  await saveContract(opts.contractPath, contract);
  out.line(`Approved. Next: longrun build ${opts.contractPath}`);
  return { contract, contractPath: opts.contractPath, approved: true, planner };
}

export async function run(argv: string[], io: Io): Promise<number> {
  const out = new Output(io);
  try {
    const parsed = parseCommandArgs(spec, argv);
    if (parsed.help) {
      io.stdout(helpText(spec));
      return 0;
    }
    const v = parsed.values;
    const goalText = str(v, "goal");
    const goalFile = str(v, "goal-file");
    if ((goalText === undefined) === (goalFile === undefined)) {
      throw new CliError("give exactly one of --goal <text> or --goal-file <path>", { exitCode: 2 });
    }
    let goal = goalText ?? "";
    if (goalFile !== undefined) {
      const path = resolveFrom(io, goalFile);
      goal = await readFile(path, "utf8").catch(() => {
        throw new CliError(`cannot read goal file: ${path}`, { hint: "Check the path, or pass the goal with --goal <text>." });
      });
    }
    goal = goal.trim();
    if (!goal) throw new CliError("the goal is empty", { exitCode: 2 });
    const repo = await resolveRepo(v, io);
    const maxWorkers = intOption(v, "workers", 1, 16);
    const maxCost = str(v, "max-cost-usd");
    const maxCostUsd = maxCost === undefined ? undefined : Number(maxCost);
    if (maxCostUsd !== undefined && !(Number.isFinite(maxCostUsd) && maxCostUsd > 0 && maxCostUsd <= 100)) {
      throw new CliError(`--max-cost-usd must be a number of dollars above 0 and at most 100, not "${maxCost}"`, { exitCode: 2 });
    }
    const run: PlanRun = {
      repo,
      goal,
      contractPath: str(v, "out") ? resolveFrom(io, str(v, "out") ?? "") : defaultContractPath(repo),
      yes: flag(v, "yes"),
      strict: flag(v, "strict"),
      skipBaseline: flag(v, "skip-baseline"),
      backend: backendChoice(v),
    };
    if (maxWorkers !== undefined) run.maxWorkers = maxWorkers;
    if (maxCostUsd !== undefined) run.maxCostUsd = maxCostUsd;
    await executePlan(run, io, out);
    return 0;
  } catch (err) {
    return reportError(err, out, io);
  }
}

/** Replay calls no model and relay sees no usage, so neither may print a cost of $0.00. */
function planCostText(backend: string, usd: number): string {
  if (backend === "relay") return "cost unreported (relay)";
  if (backend === "replay" || backend === "scripted") return `n/a (${backend})`;
  return formatCost(usd);
}

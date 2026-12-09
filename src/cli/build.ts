import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Contract } from "../contract/schema.ts";
import type { RunSummary } from "../core/types.ts";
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
import {
  createBackendFor,
  defaultContractPath,
  progressReporter,
  readContract,
  readPlanSidecar,
  reportError,
  resolveFrom,
  resolveRepo,
  summariseRun,
  type PlannerSpend,
} from "./common.ts";
import { Output, type Io } from "./output.ts";
import { writeReports, type ReportPaths } from "./report.ts";

export const spec: CommandSpec = {
  name: "build",
  summary: "Run an approved contract: workers build, the evaluator decides",
  usage: "build [contract.yaml] [--parallel <n>] [--memory-dir <dir>] [--keep-worktrees] [options]",
  description:
    "Runs every worker in its own git worktree, checks the merged result, has an independent evaluator judge it and\n" +
    "loops until every check passes or a budget runs out. Refuses a contract that is still a draft.\n" +
    "Writes the trace to <repo>/.traces/<runId>.jsonl and the reports into <repo>/.longrun/runs/<runId>/.\n" +
    "Reads <contract>.plan.json, written by \"longrun plan\", when its goal matches the contract's: the planner's cost\n" +
    "and tokens then appear in the report and count against the contract's cost and token budgets.\n" +
    "Exit code 0 when every check passed, 1 otherwise.",
  options: {
    parallel: { type: "string", value: "<n>", description: "Most workers to run at once (default: all of a level)" },
    "memory-dir": {
      type: "string",
      value: "<dir>",
      description: "mcp-commonplace checkout: read contract.memory.read files for context and append a handback",
    },
    "keep-worktrees": { type: "boolean", description: "Keep worker worktrees after the run, for inspection" },
    ...REPO_OPTION,
    ...BACKEND_OPTIONS,
  },
  maxPositionals: 1,
};

export interface BuildRun {
  repo: string;
  contract: Contract;
  backend: BackendChoice;
  parallel?: number;
  memoryDir?: string;
  keepWorktrees: boolean;
  /** What planning cost, from plan() or the plan sidecar. */
  planner?: PlannerSpend;
}

/**
 * Turns the first SIGINT or SIGTERM into controller.abort(), so the run stops cleanly (running sessions
 * and checks are aborted, worktrees removed, summary written); a second one exits at once with 130.
 * Returns the function that removes the handlers.
 */
export function interruptOnSignals(controller: AbortController, out: Output, exit: (code: number) => void = (code) => process.exit(code)): () => void {
  let received = 0;
  const handler = (signal: NodeJS.Signals): void => {
    received += 1;
    if (received > 1) {
      exit(130);
      return;
    }
    out.warn(`${signal}: stopping once the running sessions and checks end. Send it again to quit at once.`);
    controller.abort();
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => {
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  };
}

export interface BuildOutcome {
  summary: RunSummary;
  runDir: string;
  reports: ReportPaths;
  handbackPath?: string;
}

export async function executeBuild(opts: BuildRun, io: Io, out: Output): Promise<BuildOutcome> {
  if (opts.contract.status !== "approved") {
    throw new CliError("the contract is still a draft, so build will not run it", {
      hint: "Read it, then run: longrun approve <contract.yaml>",
    });
  }
  const { runBuild, newRunId, runDirFor } = await import("../core/orchestrator.ts");
  const { createFileTracer } = await import("../trace/writer.ts");
  const runId = newRunId(io.now());
  const runDir = runDirFor(opts.repo, runId);
  const backend = await createBackendFor(opts.backend, io, opts.contract.goal);
  const tracer = createFileTracer(join(opts.repo, ".traces", `${runId}.jsonl`));

  let memoryContext: string | undefined;
  if (opts.memoryDir) {
    const { loadMemoryContext } = await import("../integrations/memory.ts");
    memoryContext = await loadMemoryContext(opts.memoryDir, opts.contract.memory.read);
  }

  out.progress(`run ${runId}: ${opts.contract.workers.length} worker(s), backend ${opts.backend.name}, model ${opts.backend.model}`);
  let summary: RunSummary;
  const controller = new AbortController();
  const removeHandlers = interruptOnSignals(controller, out);
  try {
    const buildOpts: Parameters<typeof runBuild>[0] & { keepWorktrees?: boolean } = {
      repoDir: opts.repo,
      contract: opts.contract,
      backend,
      tracer,
      defaultModel: opts.backend.model,
      runId,
      signal: controller.signal,
      ...progressReporter(out),
    };
    if (opts.planner) buildOpts.planner = opts.planner;
    if (opts.parallel !== undefined) buildOpts.parallel = opts.parallel;
    if (memoryContext) buildOpts.memoryContext = memoryContext;
    if (opts.keepWorktrees) buildOpts.keepWorktrees = true;
    summary = await runBuild(buildOpts);
  } finally {
    removeHandlers();
    await tracer.flush();
    await backend.finish();
  }

  const reports = await writeReports(runDir);
  const outcome: BuildOutcome = { summary, runDir, reports };
  if (opts.memoryDir) {
    const { buildHandback, appendHandback } = await import("../integrations/handback.ts");
    const record = buildHandback(summary, opts.contract, { model: opts.backend.model, repo: opts.repo });
    outcome.handbackPath = join(opts.memoryDir, await appendHandback(opts.memoryDir, record));
  }
  out.line();
  summariseRun(summary, out);
  out.line(`  trace:    ${join(opts.repo, ".traces", `${runId}.jsonl`)}`);
  out.line(`  report:   ${reports.html}`);
  if (outcome.handbackPath) out.line(`  handback: ${outcome.handbackPath}`);
  return outcome;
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
    const repo = await resolveRepo(v, io);
    const contractPath = parsed.positionals[0] ? resolveFrom(io, parsed.positionals[0]) : defaultContractPath(repo);
    const contract = await readContract(contractPath);
    const memoryDir = str(v, "memory-dir");
    await mkdir(join(repo, ".traces"), { recursive: true });
    const buildRun: BuildRun = { repo, contract, backend: backendChoice(v), keepWorktrees: flag(v, "keep-worktrees") };
    const parallel = intOption(v, "parallel", 1, 64);
    if (parallel !== undefined) buildRun.parallel = parallel;
    if (memoryDir) buildRun.memoryDir = resolveFrom(io, memoryDir);
    const planner = await readPlanSidecar(contractPath, contract.goal);
    if (planner) buildRun.planner = planner;
    const { summary } = await executeBuild(buildRun, io, out);
    if (summary.status === "passed") {
      out.line(`Next: longrun merge --run ${summary.runId}`);
      return 0;
    }
    return summary.stopReason === "interrupted" ? 130 : 1;
  } catch (err) {
    return reportError(err, out, io);
  }
}

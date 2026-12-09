import { join } from "node:path";
import { BACKEND_OPTIONS, backendChoice, helpText, parseCommandArgs, REPO_OPTION, str, type CommandSpec } from "./args.ts";
import { createBackendFor, readContract, reportError, resolveRepo } from "./common.ts";
import { requireRunDir, writeReports } from "./report.ts";
import { Output, type Io } from "./output.ts";

export const spec: CommandSpec = {
  name: "evaluate",
  summary: "Run one more evaluation round on an existing run",
  usage: "evaluate --run <runId> [options]",
  description:
    "Runs the checks and the independent evaluator once more against the run's integration branch, appends the\n" +
    "round to summary.json and re-renders the reports. Exit code 0 when every check passed in that round.",
  options: {
    run: { type: "string", value: "<runId>", description: "The run to evaluate (see: longrun runs)" },
    ...REPO_OPTION,
    ...BACKEND_OPTIONS,
  },
  maxPositionals: 0,
};

export async function run(argv: string[], io: Io): Promise<number> {
  const out = new Output(io);
  try {
    const parsed = parseCommandArgs(spec, argv);
    if (parsed.help) {
      io.stdout(helpText(spec));
      return 0;
    }
    const repo = await resolveRepo(parsed.values, io);
    const runId = str(parsed.values, "run") ?? "";
    const runDir = await requireRunDir(repo, runId);
    const choice = backendChoice(parsed.values);
    const contract = await readContract(join(runDir, "contract.yaml"));
    const { evaluateRun } = await import("../core/orchestrator.ts");
    const { createFileTracer } = await import("../trace/writer.ts");
    const backend = await createBackendFor(choice, io, contract.goal);
    const tracer = createFileTracer(join(repo, ".traces", `${runId}.jsonl`));
    out.progress(`evaluating run ${runId} with ${choice.name} backend`);
    const { interruptOnSignals } = await import("./common.ts");
    const controller = new AbortController();
    const removeHandlers = interruptOnSignals(controller, out);
    let round;
    try {
      round = await evaluateRun({ repoDir: repo, runId, backend, tracer, defaultModel: choice.model, signal: controller.signal });
    } finally {
      removeHandlers();
      await tracer.flush();
      await backend.finish();
    }
    const reports = await writeReports(runDir);
    out.line(`Round ${round.round}: ${round.passed ? out.pass("passed") : out.fail("failed")}`);
    for (const v of round.verdicts) out.line(`  ${v.final === "pass" ? out.pass("pass") : out.fail("FAIL")}  ${v.checkId}`);
    out.line(`Report: ${reports.html}`);
    return round.passed ? 0 : 1;
  } catch (err) {
    return reportError(err, out, io);
  }
}

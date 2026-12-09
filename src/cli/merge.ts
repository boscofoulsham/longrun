import { join } from "node:path";
import type { RunSummary } from "../core/types.ts";
import { flag, helpText, parseCommandArgs, REPO_OPTION, str, type CommandSpec } from "./args.ts";
import { reportError, resolveRepo } from "./common.ts";
import { Output, type Io } from "./output.ts";
import { requireRunDir, writeReports } from "./report.ts";
import { interruptOnSignals } from "./common.ts";

export const spec: CommandSpec = {
  name: "merge",
  summary: "Merge a passed run into a local branch and re-run the checks there",
  usage: "merge --run <runId> [--into <branch>] [--force] [--repo <dir>]",
  description:
    "Creates the target branch (default longrun/<runId>/result) from the run's base commit, merges the integration\n" +
    "branch into it and runs every acceptance check again on the result. Refuses a run that did not pass unless\n" +
    "--force is given. longrun never pushes: publishing the branch is up to you.",
  options: {
    run: { type: "string", value: "<runId>", description: "The run to merge (see: longrun runs)" },
    into: { type: "string", value: "<branch>", description: "Target branch (default: longrun/<runId>/result)" },
    force: { type: "boolean", description: "Merge a run whose status is not passed" },
    ...REPO_OPTION,
  },
  maxPositionals: 0,
};

export async function executeMerge(
  opts: { repo: string; runId: string; into?: string; force: boolean },
  out: Output,
): Promise<RunSummary> {
  const { mergeRun } = await import("../core/orchestrator.ts");
  const { createFileTracer } = await import("../trace/writer.ts");
  // Append to the run's own trace so the merge spans sit beside the build's.
  const tracer = createFileTracer(join(opts.repo, ".traces", `${opts.runId}.jsonl`));
  const controller = new AbortController();
  const mergeOpts: Parameters<typeof mergeRun>[0] = { repoDir: opts.repo, runId: opts.runId, force: opts.force, tracer, signal: controller.signal };
  if (opts.into) mergeOpts.into = opts.into;
  let summary: RunSummary;
  const removeHandlers = interruptOnSignals(controller, out);
  try {
    summary = await mergeRun(mergeOpts);
  } finally {
    removeHandlers();
    await tracer.flush();
  }
  const merge = summary.merge;
  if (!merge) throw new Error("merge finished without recording a result in summary.json");
  out.line(out.style("bold", "Merge"));
  out.line(`  branch: ${merge.into}`);
  out.line(`  commit: ${merge.commit}`);
  out.line("  final checks on the merged result:");
  for (const c of merge.checks) out.line(`    ${c.passed ? out.pass("pass") : out.fail("FAIL")}  ${c.checkId}`);
  out.line(`  ${merge.passed ? out.pass("all checks passed on the merged branch") : out.fail("some checks failed on the merged branch")}`);
  // The verified merge commit and a fully qualified destination: a short name could resolve to a tag.
  if (merge.passed) out.line(`longrun never pushes. To publish it yourself: git push <remote> ${merge.commit}:refs/heads/${merge.into}`);
  else out.line(`Do not publish ${merge.into}: its final checks failed. It is left in place so you can inspect it.`);
  return summary;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const out = new Output(io);
  try {
    const parsed = parseCommandArgs(spec, argv);
    if (parsed.help) {
      io.stdout(helpText(spec));
      return 0;
    }
    const repo = await resolveRepo(parsed.values, io);
    const runDir = await requireRunDir(repo, str(parsed.values, "run"));
    const runId = str(parsed.values, "run") ?? "";
    const opts: { repo: string; runId: string; into?: string; force: boolean } = { repo, runId, force: flag(parsed.values, "force") };
    const into = str(parsed.values, "into");
    if (into) opts.into = into;
    const summary = await executeMerge(opts, out);
    const reports = await writeReports(runDir);
    out.line(`Report: ${reports.html}`);
    return summary.merge?.passed ? 0 : 1;
  } catch (err) {
    return reportError(err, out, io);
  }
}

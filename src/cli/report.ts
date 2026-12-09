import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CliError, helpText, parseCommandArgs, REPO_OPTION, str, type CommandSpec } from "./args.ts";
import { reportError, resolveFrom, resolveRepo } from "./common.ts";
import { Output, type Io } from "./output.ts";

export const spec: CommandSpec = {
  name: "report",
  summary: "Re-render the reports for a run",
  usage: "report --run <runId> [--html <path>] [--md <path>] [--repo <dir>]",
  description:
    "Rebuilds report.html and report.md from the run's summary.json and its trace. By default they are written\n" +
    "into the run directory, replacing the earlier copies.",
  options: {
    run: { type: "string", value: "<runId>", description: "The run to report on (see: longrun runs)" },
    html: { type: "string", value: "<path>", description: "Write the HTML report here" },
    md: { type: "string", value: "<path>", description: "Write the Markdown report here" },
    ...REPO_OPTION,
  },
  maxPositionals: 0,
};

export interface ReportPaths {
  html: string;
  md: string;
}

/** Renders both reports for a run directory. Paths default to the run directory. */
export async function writeReports(runDir: string, paths?: Partial<ReportPaths>): Promise<ReportPaths> {
  const { loadRun } = await import("../report/load.ts");
  const { renderHtml } = await import("../report/html.ts");
  const { renderMarkdown } = await import("../report/markdown.ts");
  const { summary, spans } = await loadRun(runDir);
  const html = paths?.html ?? join(runDir, "report.html");
  const md = paths?.md ?? join(runDir, "report.md");
  for (const [path, text] of [
    [html, renderHtml(summary, spans)],
    [md, renderMarkdown(summary, spans)],
  ] as const) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, "utf8");
  }
  return { html, md };
}

export async function requireRunDir(repo: string, runId: string | undefined): Promise<string> {
  if (!runId) throw new CliError("--run <runId> is required", { hint: "List runs with: longrun runs", exitCode: 2 });
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) throw new CliError(`invalid run id "${runId}"`, { exitCode: 2 });
  const { runDirFor } = await import("../core/orchestrator.ts");
  const dir = runDirFor(repo, runId);
  const { stat } = await import("node:fs/promises");
  if (!(await stat(dir).catch(() => null))?.isDirectory()) {
    throw new CliError(`no run "${runId}" in ${repo}`, { hint: "List runs with: longrun runs" });
  }
  return dir;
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
    const dir = await requireRunDir(repo, str(parsed.values, "run"));
    const paths: Partial<ReportPaths> = {};
    const html = str(parsed.values, "html");
    const md = str(parsed.values, "md");
    if (html) paths.html = resolveFrom(io, html);
    if (md) paths.md = resolveFrom(io, md);
    const written = await writeReports(dir, paths);
    out.line(`HTML report: ${written.html}`);
    out.line(`Markdown report: ${written.md}`);
    return 0;
  } catch (err) {
    return reportError(err, out, io);
  }
}

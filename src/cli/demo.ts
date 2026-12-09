import { cp, mkdir, mkdtemp, readdir, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ManifestSchema, MANIFEST_FILE } from "../recording/format.ts";
import { CliError, flag, helpText, parseCommandArgs, str, type CommandSpec } from "./args.ts";
import { executeBuild } from "./build.ts";
import { reportError, resolveFrom, summariseRun } from "./common.ts";
import { executeMerge } from "./merge.ts";
import { Output, type Io } from "./output.ts";
import { executePlan } from "./plan.ts";
import { writeReports } from "./report.ts";

export const spec: CommandSpec = {
  name: "demo",
  summary: "Try longrun with no API key: replays a recorded run on a sample repo",
  usage: "demo [--dir <path>] [--keep]",
  description:
    "Copies the sample repo from examples/demo-goal into a fresh directory, commits it, then runs plan, approve,\n" +
    "build and merge using the replay backend and the committed recording, and writes the report. Nothing calls a\n" +
    "model and no network or key is needed. The demo directory is always kept so you can open the report.",
  options: {
    dir: { type: "string", value: "<path>", description: "Where to build the demo (default: a new temporary directory)" },
    keep: { type: "boolean", description: "Also keep the build worktrees" },
    help: { type: "boolean", description: "Show this help" },
  },
  maxPositionals: 0,
};

/** src/cli/demo.ts -> the package root, so the demo works from any current directory. */
export function packageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

async function isDir(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

/** Fails before anything is created when --dir already holds files. */
async function assertUsable(requested: string | undefined, io: Io): Promise<void> {
  if (!requested) return;
  const dir = resolveFrom(io, requested);
  if ((await isDir(dir)) && (await readdir(dir)).length > 0) {
    throw new CliError(`${dir} is not empty`, { hint: "Pass an empty or new directory to --dir." });
  }
}

async function prepareDir(requested: string | undefined, io: Io): Promise<string> {
  if (!requested) return mkdtemp(join(tmpdir(), "longrun-demo-"));
  const dir = resolveFrom(io, requested);
  await mkdir(dir, { recursive: true });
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
    await assertUsable(str(parsed.values, "dir"), io);
    const root = packageRoot();
    const sampleRepo = join(root, "examples", "demo-goal", "repo");
    const recording = join(root, "examples", "demo-goal", "recording");
    const haveRecording = await stat(join(recording, MANIFEST_FILE)).then(() => true, () => false);
    if (!(await isDir(sampleRepo)) || !haveRecording) {
      throw new CliError("the demo files are missing from this install", {
        hint: `Expected ${sampleRepo} and ${recording}. Reinstall longrun or run from a full checkout.`,
      });
    }
    const manifest = ManifestSchema.parse(JSON.parse(await readFile(join(recording, MANIFEST_FILE), "utf8")));

    const dir = await prepareDir(str(parsed.values, "dir"), io);
    await cp(sampleRepo, dir, { recursive: true });
    const { gitOk, commitAll } = await import("../core/git.ts");
    await gitOk(["init", "-q", "-b", "main"], { cwd: dir });
    await gitOk(["config", "commit.gpgsign", "false"], { cwd: dir });
    if (!(await commitAll(dir, "demo: sample repository"))) throw new CliError("the sample repository is empty");

    out.line(out.style("bold", "longrun demo"));
    out.line("This demo replays a recording. No model is called, no API key is needed and nothing leaves this machine.");
    out.line(`Recording: ${manifest.name} (${manifest.source}, model ${manifest.model})`);
    out.line(`Demo repository: ${dir}`);
    out.line();

    // The model the recording was made with (for a scripted recording, "scripted"), so the progress lines
    // never name a model that did not run.
    const backend = { name: "replay" as const, model: manifest.model, recording };
    const planned = await executePlan(
      { repo: dir, goal: manifest.goal, contractPath: join(dir, "contract.yaml"), yes: true, backend },
      io,
      out,
    );
    out.line();
    const built = await executeBuild(
      { repo: dir, contract: planned.contract, backend, keepWorktrees: flag(parsed.values, "keep"), planner: planned.planner },
      io,
      out,
    );
    if (built.summary.status !== "passed") {
      out.line();
      out.error(
        `the replayed build ended ${built.summary.status} (${built.summary.stopReason})`,
        "The recording may not match this version of longrun. Report: " + built.reports.html,
      );
      return 1;
    }
    out.line();
    const merged = await executeMerge({ repo: dir, runId: built.summary.runId, force: false }, out);
    const reports = await writeReports(built.runDir);

    out.line();
    out.line(out.style("bold", "Demo finished"));
    out.line(`  contract: ${planned.contractPath}`);
    summariseRun(merged, out, "After merge");
    out.line(`  report:   ${reports.html}`);
    out.line();
    out.line("That run replayed a recording: no model was called. To run longrun on your own repo, from this clone:");
    out.line("node src/cli.ts plan --help");
    return merged.merge?.passed ? 0 : 1;
  } catch (err) {
    return reportError(err, out, io);
  }
}

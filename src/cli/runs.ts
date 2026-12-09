import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunSummary } from "../core/types.ts";
import { helpText, parseCommandArgs, REPO_OPTION, type CommandSpec } from "./args.ts";
import { reportError, resolveRepo } from "./common.ts";
import { formatCost, oneLine, Output, type Io } from "./output.ts";

export const spec: CommandSpec = {
  name: "runs",
  summary: "List the runs in this repository",
  usage: "runs [--repo <dir>]",
  description: "Lists the runs under .longrun/runs with their status, rounds and cost, oldest first.",
  options: { ...REPO_OPTION },
  maxPositionals: 0,
};

export interface RunRow {
  runId: string;
  status: string;
  rounds: string;
  cost: string;
  goal: string;
}

/** Reads every run directory. A directory without a readable summary is listed as "incomplete", not hidden. */
export async function listRuns(repo: string): Promise<RunRow[]> {
  const root = join(repo, ".longrun", "runs");
  const names = await readdir(root).catch(() => [] as string[]);
  const rows: RunRow[] = [];
  for (const name of names.sort()) {
    try {
      const s = JSON.parse(await readFile(join(root, name, "summary.json"), "utf8")) as RunSummary;
      rows.push({
        runId: name,
        status: oneLine(String(s.status), 20),
        rounds: String(Array.isArray(s.rounds) ? s.rounds.length : 0),
        cost: s.backend === "relay" ? "unreported" : formatCost(Number(s.totals?.costUsd ?? 0)),
        goal: oneLine(String(s.goal ?? ""), 60),
      });
    } catch {
      rows.push({ runId: oneLine(name, 60), status: "incomplete", rounds: "-", cost: "-", goal: "" });
    }
  }
  return rows;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const out = new Output(io);
  try {
    const parsed = parseCommandArgs(spec, argv);
    if (parsed.help) {
      io.stdout(helpText(spec));
      return 0;
    }
    const rows = await listRuns(await resolveRepo(parsed.values, io));
    if (rows.length === 0) {
      out.line("No runs yet. Start with: longrun plan --goal <text>");
      return 0;
    }
    const head: RunRow = { runId: "RUN", status: "STATUS", rounds: "ROUNDS", cost: "COST", goal: "GOAL" };
    const all = [head, ...rows];
    const w = (pick: (r: RunRow) => string) => Math.max(...all.map((r) => pick(r).length));
    const [wi, ws, wr, wc] = [w((r) => r.runId), w((r) => r.status), w((r) => r.rounds), w((r) => r.cost)];
    for (const [i, r] of all.entries()) {
      const line = `${r.runId.padEnd(wi)}  ${r.status.padEnd(ws)}  ${r.rounds.padStart(wr)}  ${r.cost.padStart(wc)}  ${r.goal}`.trimEnd();
      out.line(i === 0 ? out.style("bold", line) : line);
    }
    return 0;
  } catch (err) {
    return reportError(err, out, io);
  }
}

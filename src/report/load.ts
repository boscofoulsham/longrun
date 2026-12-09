// Loads a finished run: summary.json plus its trace, which lives beside the run directory tree.
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { RunSummary } from "../core/types.ts";
import type { SpanRecord } from "../trace/types.ts";
import { parseSpanLine } from "../trace/writer.ts";

/** runDir is <repo>/.longrun/runs/<runId>; the trace is <repo>/.traces/<runId>.jsonl. */
export async function loadRun(runDir: string): Promise<{ summary: RunSummary; spans: SpanRecord[] }> {
  const dir = resolve(runDir);
  const summaryPath = join(dir, "summary.json");
  let summary: RunSummary;
  try {
    summary = JSON.parse(await readFile(summaryPath, "utf8")) as RunSummary;
  } catch (err) {
    throw new Error(`cannot read run summary at ${summaryPath}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  if (summary === null || typeof summary !== "object" || summary.format !== "longrun.summary/v1") {
    throw new Error(`${summaryPath} is not a longrun.summary/v1 file`);
  }

  const tracePath = join(dir, "..", "..", "..", ".traces", `${basename(dir)}.jsonl`);
  let text: string;
  try {
    text = await readFile(tracePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { summary, spans: [] };
    throw err;
  }
  const spans: SpanRecord[] = [];
  text.split("\n").forEach((line, i) => {
    if (line.trim() === "") return;
    try {
      spans.push(parseSpanLine(line));
    } catch (err) {
      throw new Error(`${tracePath} line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  });
  return { summary, spans };
}

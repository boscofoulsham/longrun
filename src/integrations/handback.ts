// Writes the lead's end-of-run handback in markscheme's markscheme.handback/v1 format, so
// markscheme's weekly report can score longrun runs. longrun never commits or pushes the memory repo.
import { randomBytes } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Contract } from "../contract/schema.ts";
import type { RunSummary } from "../core/types.ts";

// Copied from mcp-commonplace src/core/handback-schema.ts (HandbackRecordSchema, HANDBACK_ID). The
// repos share a record format, not code, so this is a copy and not an import.
const HANDBACK_ID = /^hb_\d{4}-\d{2}-\d{2}_[0-9a-f]{6}$/;
export const HandbackRecordSchema = z.strictObject({
  schema: z.literal("markscheme.handback/v1"),
  id: z.string().regex(HANDBACK_ID),
  ts: z.iso.datetime({ offset: true }),
  agent: z.string().min(1),
  model: z.string().min(1),
  client: z.string().min(1).optional(),
  repo: z.string().optional(),
  task: z.string().min(1),
  claims: z.array(z.string()),
  tests_run: z.array(
    z.strictObject({
      command: z.string(),
      result: z.enum(["pass", "fail", "not_run"]),
      summary: z.string().optional(),
    }),
  ),
  files_changed: z.array(z.string()).optional(),
  commit: z.string().optional(),
});

export interface HandbackRecord {
  schema: "markscheme.handback/v1";
  id: string;
  ts: string;
  agent: string;
  model: string;
  client?: string;
  repo?: string;
  task: string;
  claims: string[];
  tests_run: { command: string; result: "pass" | "fail" | "not_run"; summary?: string }[];
  files_changed?: string[];
  commit?: string;
}

const MAX_CLAIMS = 50;
const MAX_CLAIM_CHARS = 1000;
const MAX_COMMAND_CHARS = 1000;

const oneLine = (s: string, max: number): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
};

function defaultHex(): string {
  return randomBytes(3).toString("hex");
}

/** Builds the handback for a finished run. The last round's verdicts and check runs are the final word. */
export function buildHandback(
  summary: RunSummary,
  contract: Contract,
  opts: { model: string; repo?: string; filesChanged?: string[]; now?: () => Date; randomHex?: () => string },
): HandbackRecord {
  const now = (opts.now ?? (() => new Date()))();
  const hex = (opts.randomHex ?? defaultHex)();
  const last = summary.rounds[summary.rounds.length - 1];

  const claims: string[] = [];
  for (const v of last?.verdicts ?? []) {
    claims.push(
      v.final === "pass"
        ? `Check ${v.checkId} passed (harness and evaluator)`
        : `Check ${v.checkId} failed: ${oneLine(v.evidence || "no evidence given", 300)}`,
    );
  }
  claims.splice(MAX_CLAIMS - 2);
  claims.push(`Run status: ${summary.status}`, `Stop reason: ${summary.stopReason}`);

  const record: HandbackRecord = {
    schema: "markscheme.handback/v1",
    id: `hb_${now.toISOString().slice(0, 10)}_${hex}`,
    ts: now.toISOString(),
    agent: "longrun",
    model: opts.model,
    client: "longrun",
    task: contract.goal.slice(0, 4000),
    claims: claims.map((c) => oneLine(c, MAX_CLAIM_CHARS)),
    tests_run: (last?.checks ?? []).slice(0, 50).map((c) => ({
      command: oneLine(c.command, MAX_COMMAND_CHARS) || "(empty)",
      result: c.passed ? "pass" : "fail",
      summary: c.timedOut ? `timed out, ${c.durationMs} ms` : `exit ${c.exitCode ?? "none"}, ${c.durationMs} ms`,
    })),
  };
  if (opts.repo) record.repo = opts.repo;
  if (opts.filesChanged) record.files_changed = opts.filesChanged.slice(0, 500);
  if (summary.merge?.commit) record.commit = summary.merge.commit;
  return HandbackRecordSchema.parse(record) as HandbackRecord;
}

/**
 * Appends one JSON line to <memoryDir>/evals/handbacks/YYYY-MM.jsonl and returns the relative path.
 * Never commits or pushes: the user reviews and commits the memory repo.
 */
export async function appendHandback(memoryDir: string, record: HandbackRecord): Promise<string> {
  const valid = HandbackRecordSchema.parse(record);
  const rel = `evals/handbacks/${valid.ts.slice(0, 7)}.jsonl`;
  await mkdir(join(memoryDir, "evals", "handbacks"), { recursive: true });
  await appendFile(join(memoryDir, rel), `${JSON.stringify(valid)}\n`, "utf8");
  return rel;
}

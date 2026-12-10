// Runs the full harness on the demo goal several times with a real model and records everything.
//
//   node scripts/proof-run.ts --runs 3 --backend cli --model claude-sonnet-5-5 --out proof/
//
// Each run starts from a fresh copy of examples/demo-goal/repo, is recorded to <out>/harness-<i>/recording,
// and is then judged by the held-out acceptance tests, which are not given to the agents (they are copied to a temporary directory outside the repo the agents work in). Results are written after
// every run so a crash or a budget stop still leaves the earlier runs behind.
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { AcceptanceResult } from "./acceptance.ts";
import {
  DEFAULT_MODEL,
  authPreflight,
  costByRoleOf,
  requireCredentials,
  runDemoGoal,
  totalCostUsd,
  verdictsOf,
  writeRunFiles,
} from "./make-demo-recording.ts";
import type { FinalVerdict } from "./make-demo-recording.ts";

export interface HarnessRunRecord {
  run: number;
  status: string;
  stopReason: string | null;
  rounds: number;
  verdicts: FinalVerdict[];
  costUsd: number | null;
  costByRole: Record<string, number> | null;
  durationMs: number;
  acceptance: AcceptanceResult | null;
  acceptanceOn: string | null;
  merged: boolean;
  error: string | null;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "3" },
      backend: { type: "string", default: "cli" },
      model: { type: "string", default: DEFAULT_MODEL },
      out: { type: "string", default: "proof" },
      "max-cost-usd": { type: "string", default: "2.5" },
      "relay-dir": { type: "string" },
      "relay-label": { type: "string", default: "claude-sonnet-5-5 (Claude Code subagent via relay)" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(
      "usage: node scripts/proof-run.ts [--runs 3] [--backend cli|sdk|relay] [--model <id>] [--out proof/] [--max-cost-usd 2.5]\n" +
        "         [--relay-dir <dir>] [--relay-label <who answers>]\n" +
        "  --backend relay writes each session as a request under <relay-dir>/harness-<i>/ for another agent to answer;\n" +
        "  cost is unreported and --max-cost-usd is not enforced under it.\n",
    );
    return;
  }
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1 || runs > 10) throw new Error("--runs must be a whole number from 1 to 10");
  if (values.backend !== "cli" && values.backend !== "sdk" && values.backend !== "relay") throw new Error('--backend must be "cli", "sdk" or "relay"');
  const backend = values.backend;
  if (backend === "relay" && !values["relay-dir"]) throw new Error("--backend relay needs --relay-dir <dir>");
  const maxCostUsd = Number(values["max-cost-usd"]);
  if (!(maxCostUsd > 0)) throw new Error("--max-cost-usd must be a positive number");
  // The relay backend uses no key: another agent answers each session (see src/backends/relay.ts).
  let preflight: Awaited<ReturnType<typeof authPreflight>> | null = null;
  if (backend !== "relay") {
    await requireCredentials(backend);
    // One cheap session first: a bad key fails here once, before any run is started.
    preflight = await authPreflight(backend, values.model);
    process.stderr.write(`auth preflight ok (cost ${preflight.costUsd === null ? "unreported" : `$${preflight.costUsd}`})\n`);
  }

  const out = resolve(values.out);
  await mkdir(out, { recursive: true });
  const records: HarnessRunRecord[] = [];
  const startedAt = new Date().toISOString();

  const writeResults = async (): Promise<void> => {
    const done = records.filter((r) => r.error === null);
    const mean = (xs: number[]): number | null => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);
    const results = {
      format: "longrun.proof-results/v1",
      note: "Anecdotal: a handful of runs on one small goal, not a benchmark.",
      kind: "harness",
      startedAt,
      backend,
      // Under the relay the requested model is not what answered: record who did.
      model: backend === "relay" ? values["relay-label"] : values.model,
      preflight,
      maxCostUsdPerRun: maxCostUsd,
      runsRequested: runs,
      runs: records,
      summary: {
        runsCompleted: done.length,
        harnessPassed: done.filter((r) => r.merged).length,
        acceptanceAllPassed: done.filter((r) => r.acceptance !== null && r.acceptance.total > 0 && r.acceptance.failed === 0).length,
        meanCostUsd: mean(done.flatMap((r) => (r.costUsd === null ? [] : [r.costUsd]))),
        meanDurationMs: mean(done.map((r) => r.durationMs)),
      },
    };
    await writeFile(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
  };

  for (let i = 1; i <= runs; i++) {
    const dir = join(out, `harness-${i}`);
    await rm(dir, { recursive: true, force: true });
    process.stderr.write(`harness run ${i} of ${runs}\n`);
    const started = Date.now();
    try {
      const res = await runDemoGoal({
        backend,
        source: "live",
        model: values.model,
        recordingDir: join(dir, "recording"),
        name: `demo-goal-live-${i}`,
        notes: `Live run ${i} of ${runs} on the ${backend} backend with ${values.model}. Contract cost budget $${maxCostUsd}.`,
        maxCostUsd,
        ...(backend === "relay" ? { relayDir: resolve(values["relay-dir"] ?? "", `harness-${i}`), relayLabel: values["relay-label"] } : {}),
        log: (line) => process.stderr.write(`  [${i}] ${line}\n`),
      });
      await writeRunFiles(dir, res, { source: "live", backend, model: backend === "relay" ? values["relay-label"] : values.model, run: i });
      const byRole = costByRoleOf(res.summary);
      records.push({
        run: i,
        status: res.summary.status,
        stopReason: res.summary.stopReason,
        rounds: res.summary.rounds.length,
        verdicts: verdictsOf(res.summary),
        // The relay reports no usage, so its cost is unknown (null), never $0.
        costUsd: backend === "relay" ? null : totalCostUsd(byRole),
        costByRole: backend === "relay" ? null : { planner: byRole.planner.costUsd, worker: byRole.worker.costUsd, evaluator: byRole.evaluator.costUsd },
        durationMs: res.durationMs,
        acceptance: res.acceptance,
        acceptanceOn: res.acceptanceOn,
        merged: res.summary.merge?.passed ?? false,
        error: null,
      });
      if (i === 1) await copyFile(join(dir, "contract.yaml"), join(out, "contract-1.yaml"));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`  [${i}] run failed: ${message}\n`);
      records.push({
        run: i,
        status: "error",
        stopReason: null,
        rounds: 0,
        verdicts: [],
        costUsd: null,
        costByRole: null,
        durationMs: Date.now() - started,
        acceptance: null,
        acceptanceOn: null,
        merged: false,
        error: message.slice(0, 2000),
      });
    }
    await writeResults();
  }
  process.stdout.write(`${JSON.stringify({ out, runs: records.map((r) => ({ run: r.run, status: r.status, acceptance: r.acceptance })) })}\n`);
  if (records.every((r) => r.error !== null)) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

// The comparison arm for the proof run: the same goal, one agent session, no planner and no evaluator.
//
//   node scripts/solo-run.ts --runs 3 --backend cli --model claude-sonnet-5-5 --out proof/
//
// One worker-role session gets goal.md and a plain system prompt in a fresh copy of the starting repo. Its
// result is judged by the same held-out acceptance tests as the harness runs (not given to the agent: they live in a temporary directory outside its repo). Cost and duration are what the
// backend reports for that one session.
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import type { AgentResult } from "../src/backends/types.ts";
import { estimateCostUsd } from "../src/trace/cost.ts";
import type { AcceptanceResult } from "./acceptance.ts";
import { runAcceptance } from "./acceptance.ts";
import { DEFAULT_MODEL, authPreflight, prepareRepo, readGoal, requireCredentials } from "./make-demo-recording.ts";

const execFileAsync = promisify(execFile);

export const SOLO_SYSTEM_PROMPT = "Build this goal in this repo, with tests.";
export const SOLO_MAX_TURNS = 60;
// What the harness's workers can run comes from the contract's checks, which include running the tool itself.
// The solo agent gets the equivalent so it is not the only one unable to try its own program.
export const SOLO_COMMANDS = ["node --test", "npm test", "node src/weekly.mjs"];

export interface SoloRunRecord {
  run: number;
  ok: boolean;
  error: string | null;
  costUsd: number | null;
  costEstimated: boolean;
  durationMs: number;
  numTurns: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  acceptance: AcceptanceResult | null;
  testsInRepo: number | null;
  stoppedBy: string | null;
}

/**
 * `claude -p` takes --max-budget-usd, but the cli backend has no option for extra flags, so this writes a tiny
 * launcher that adds it. Returns the launcher's path.
 */
async function budgetLauncher(dir: string, maxBudgetUsd: number): Promise<string> {
  const path = join(dir, "claude-with-budget.sh");
  await writeFile(path, `#!/bin/sh\nexec claude --max-budget-usd ${maxBudgetUsd} "$@"\n`);
  await chmod(path, 0o755);
  return path;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "3" },
      backend: { type: "string", default: "cli" },
      "relay-dir": { type: "string" },
      "relay-label": { type: "string", default: "claude-sonnet-5-5 (Claude Code subagent via relay)" },
      model: { type: "string", default: DEFAULT_MODEL },
      out: { type: "string", default: "proof" },
      "max-budget-usd": { type: "string", default: "2.5" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(
      "usage: node scripts/solo-run.ts [--runs 3] [--backend cli|sdk|relay] [--model <id>] [--out proof/] [--max-budget-usd 2.5]\n" +
        "         [--relay-dir <dir>] [--relay-label <who answers>]\n" +
        "  --backend relay writes the session as a request under <relay-dir>/ for another agent to answer;\n" +
        "  cost is unreported and --max-budget-usd is not enforced under it.\n",
    );
    return;
  }
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1 || runs > 10) throw new Error("--runs must be a whole number from 1 to 10");
  if (values.backend !== "cli" && values.backend !== "sdk" && values.backend !== "relay") throw new Error('--backend must be "cli", "sdk" or "relay"');
  const backendName = values.backend;
  if (backendName === "relay" && !values["relay-dir"]) throw new Error("--backend relay needs --relay-dir <dir>");
  const maxBudget = Number(values["max-budget-usd"]);
  if (!(maxBudget > 0)) throw new Error("--max-budget-usd must be a positive number");
  // The relay backend uses no key: another agent answers each session (see src/backends/relay.ts).
  let preflight: Awaited<ReturnType<typeof authPreflight>> | null = null;
  if (backendName !== "relay") {
    await requireCredentials(backendName);
    // One cheap session first: a bad key fails here once, before any run is started.
    preflight = await authPreflight(backendName, values.model);
    process.stderr.write(`auth preflight ok (cost ${preflight.costUsd === null ? "unreported" : `$${preflight.costUsd}`})\n`);
  } else {
    const { RELAY_LIMITS_WARNING } = await import("../src/backends/relay.ts");
    process.stderr.write(`warning: ${RELAY_LIMITS_WARNING}\n`);
  }

  const out = resolve(values.out);
  await mkdir(out, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), "longrun-solo-"));
  const goal = await readGoal();
  const { createBackend } = await import("../src/backends/index.ts");
  const spec: Parameters<typeof createBackend>[0] = { name: backendName };
  if (backendName === "cli") spec.claudePath = await budgetLauncher(scratch, maxBudget);
  else if (backendName === "relay") {
    spec.relayDir = resolve(values["relay-dir"] ?? "");
    spec.relayLabel = values["relay-label"];
  } else process.stderr.write("note: --max-budget-usd is only enforced by the cli backend; the sdk backend has no spend cap here.\n");
  const backend = await createBackend(spec);

  const records: SoloRunRecord[] = [];
  const startedAt = new Date().toISOString();
  const writeResults = async (): Promise<void> => {
    const done = records.filter((r) => r.acceptance !== null);
    const mean = (xs: number[]): number | null => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);
    const results = {
      format: "longrun.proof-results/v1",
      note: "Anecdotal: a handful of runs on one small goal, not a benchmark.",
      kind: "solo",
      startedAt,
      backend: backendName,
      // Under the relay the requested model is not what answered: record who did.
      model: backendName === "relay" ? values["relay-label"] : values.model,
      preflight,
      maxBudgetUsdPerRun: backendName === "cli" ? maxBudget : null,
      systemPrompt: SOLO_SYSTEM_PROMPT,
      maxTurns: SOLO_MAX_TURNS,
      allowedCommands: SOLO_COMMANDS,
      runsRequested: runs,
      runs: records,
      summary: {
        runsCompleted: done.length,
        acceptanceAllPassed: done.filter((r) => r.acceptance !== null && r.acceptance.total > 0 && r.acceptance.failed === 0).length,
        meanCostUsd: mean(done.flatMap((r) => (r.costUsd === null ? [] : [r.costUsd]))),
        meanDurationMs: mean(done.map((r) => r.durationMs)),
      },
    };
    await writeFile(join(out, "solo-results.json"), `${JSON.stringify(results, null, 2)}\n`);
  };

  try {
    for (let i = 1; i <= runs; i++) {
      const dir = join(out, `solo-${i}`);
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });
      process.stderr.write(`solo run ${i} of ${runs}\n`);
      const repoDir = await prepareRepo(scratch, `solo-repo-${i}`);
      let result: AgentResult | null = null;
      let failure: string | null = null;
      try {
        result = await backend.run({
          role: "worker",
          agentName: "solo",
          sessionKey: "solo:s1",
          cwd: repoDir,
          systemPrompt: SOLO_SYSTEM_PROMPT,
          prompt: goal,
          model: values.model,
          maxTurns: SOLO_MAX_TURNS,
          tools: "edit",
          allowedCommands: SOLO_COMMANDS,
          timeoutMs: 45 * 60_000,
        });
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      }

      // Judge whatever is in the working tree, even after an error or a budget stop.
      const acceptance = await runAcceptance(repoDir);
      await git(repoDir, ["add", "-A"]);
      await writeFile(join(dir, "changes.patch"), await git(repoDir, ["diff", "--binary", "--cached", "HEAD"]));
      const testsInRepo = Number(/^# tests (\d+)/m.exec(await repoTestOutput(repoDir))?.[1] ?? NaN);
      const reported = result?.costUsd;
      // The relay reports no usage: its cost is unknown (null), never an estimated $0.
      const estimated = result && reported === undefined && backendName !== "relay" ? estimateCostUsd(result.model, result.usage) : undefined;
      const record: SoloRunRecord = {
        run: i,
        ok: result?.ok ?? false,
        error: failure ?? result?.error ?? null,
        costUsd: reported ?? estimated ?? null,
        costEstimated: reported === undefined && estimated !== undefined,
        durationMs: result?.durationMs ?? 0,
        numTurns: result?.numTurns ?? 0,
        inputTokens: result?.usage.inputTokens ?? 0,
        outputTokens: result?.usage.outputTokens ?? 0,
        toolCalls: result?.toolCalls.length ?? 0,
        acceptance,
        testsInRepo: Number.isFinite(testsInRepo) ? testsInRepo : null,
        stoppedBy: result?.error ?? null,
      };
      records.push(record);
      await writeFile(
        join(dir, "result.json"),
        `${JSON.stringify({ ...record, model: result?.model ?? null, finalText: result?.finalText ?? "", toolCallNames: result?.toolCalls.map((c) => c.name) ?? [] }, null, 2)}\n`,
      );
      await writeResults();
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  process.stdout.write(`${JSON.stringify({ out, runs: records.map((r) => ({ run: r.run, acceptance: r.acceptance })) })}\n`);
}

/** Runs the agent's own tests with the TAP reporter so the count of tests it wrote can be reported. */
async function repoTestOutput(repoDir: string): Promise<string> {
  const env = { ...process.env };
  delete env["NODE_TEST_CONTEXT"];
  delete env["ANTHROPIC_API_KEY"];
  return new Promise((resolveOut) => {
    execFile(process.execPath, ["--test", "--test-reporter=tap"], { cwd: repoDir, env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }, (_err, stdout) =>
      resolveOut(String(stdout)),
    );
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

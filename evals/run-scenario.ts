// Runs one scenario through the real orchestrator and prints one JSON line. Only agent behaviour is
// scripted: git, worktrees, ownership enforcement, acceptance checks and traces are all real.
// Usage: node evals/run-scenario.ts <name> | replay:<name>   (also MARKSCHEME_INPUT or stdin)
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createReplayBackend } from "../src/backends/replay.ts";
import { withRecorder } from "../src/backends/recorder.ts";
import { createScriptedBackend } from "../src/backends/scripted.ts";
import type { AgentBackend, AgentRequest, AgentResult } from "../src/backends/types.ts";
import { runBuild } from "../src/core/orchestrator.ts";
import type { OwnershipViolation, RunSummary } from "../src/core/types.ts";
import { createMemoryTracer } from "../src/trace/writer.ts";
import { validateTraceLines } from "../src/trace/validate.ts";
import { loadScenario } from "./scenario-format.ts";
import type { Scenario } from "./scenario-format.ts";

const execFileAsync = promisify(execFile);
const HERE = import.meta.dirname;
const SCENARIOS_DIR = resolve(HERE, "..", "examples", "scenarios");
const RUN_ID = "20261209-120000-e5a1";

export interface ScenarioOutput {
  scenario: string;
  status: RunSummary["status"];
  stopReason: RunSummary["stopReason"];
  rounds: number;
  roundResults: Array<"pass" | "fail">;
  final: Record<string, "pass" | "fail">;
  violations: OwnershipViolation[];
  mergeOrder: string[][];
  sessions: string[];
  unownedFileOnIntegration: boolean;
  costUsd: number;
  trace: { valid: boolean; errors: string[]; spans: number; orphans: number; invokeAgent: number };
  replayMatches?: boolean;
}

/** Thrown for a scenario name that does not exist, so the CLI can exit 2 rather than 1. */
export class UnknownScenarioError extends Error {
  constructor(name: string) {
    super(`unknown scenario "${name}"`);
    this.name = "UnknownScenarioError";
  }
}

export async function listScenarios(): Promise<string[]> {
  const entries = await readdir(SCENARIOS_DIR, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

async function readScenario(name: string): Promise<Scenario> {
  // The name becomes a path, so only plain slugs are accepted.
  if (!/^[a-z][a-z0-9-]*$/.test(name) || !(await listScenarios()).includes(name)) throw new UnknownScenarioError(name);
  return loadScenario(join(SCENARIOS_DIR, name, "scenario.yaml"));
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

/** A fresh repo with the scenario's files committed on main. Returns its path and the base commit. */
async function makeRepo(scenario: Scenario): Promise<{ dir: string; base: string }> {
  const dir = await mkdtemp(join(tmpdir(), "longrun-scenario-"));
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "Scenario"]);
  await git(dir, ["config", "user.email", "scenario@localhost"]);
  await git(dir, ["config", "commit.gpgsign", "false"]);
  for (const [path, content] of Object.entries(scenario.files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content, "utf8");
  }
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "scenario base"]);
  return { dir, base: await git(dir, ["rev-parse", "HEAD"]) };
}

/** Passes every request through and remembers the session keys in call order. */
function withSessionLog(inner: AgentBackend, keys: string[]): AgentBackend {
  return {
    name: inner.name,
    provider: inner.provider,
    run(req: AgentRequest): Promise<AgentResult> {
      keys.push(req.sessionKey);
      return inner.run(req);
    },
  };
}

async function runOnce(name: string, scenario: Scenario, makeBackend: () => AgentBackend): Promise<ScenarioOutput> {
  const { dir, base } = await makeRepo(scenario);
  try {
    const sessions: string[] = [];
    const tracer = createMemoryTracer();
    const summary = await runBuild({
      repoDir: dir,
      contract: scenario.contract,
      backend: withSessionLog(makeBackend(), sessions),
      tracer,
      defaultModel: "scripted",
      runId: RUN_ID,
    });
    await tracer.flush();
    const trace = validateTraceLines(tracer.lines());

    let unowned = false;
    if (scenario.forbidden.length > 0) {
      const changed = await git(dir, ["diff", "--name-only", base, summary.integrationBranch, "--", ...scenario.forbidden]);
      unowned = changed.length > 0;
    }
    const last = summary.rounds.at(-1);
    return {
      scenario: name,
      status: summary.status,
      stopReason: summary.stopReason,
      rounds: summary.rounds.length,
      roundResults: summary.rounds.map((r) => (r.passed ? "pass" : "fail")),
      final: Object.fromEntries((last?.verdicts ?? []).map((v) => [v.checkId, v.final])),
      violations: summary.rounds.flatMap((r) => r.violations),
      mergeOrder: summary.rounds.map((r) => r.mergeOrder),
      sessions,
      unownedFileOnIntegration: unowned,
      costUsd: Math.round(summary.totals.costUsd * 1e6) / 1e6,
      trace: { valid: trace.valid, errors: trace.errors, spans: trace.spans, orphans: trace.orphans, invokeAgent: trace.invokeAgent },
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const COMPARED = ["status", "stopReason", "rounds", "roundResults", "final", "violations", "mergeOrder", "sessions"] as const;

/** Records the scenario with the recorder, then replays the recording in a fresh repo. */
async function runReplay(name: string, scenario: Scenario): Promise<ScenarioOutput> {
  const pkg = JSON.parse(await readFile(resolve(HERE, "..", "package.json"), "utf8")) as { version: string };
  const recordingDir = await mkdtemp(join(tmpdir(), "longrun-recording-"));
  try {
    const recorder = withRecorder(createScriptedBackend(scenario.script), recordingDir, {
      name,
      source: "scripted",
      model: "scripted",
      goal: scenario.contract.goal,
      notes: "Recorded from a hand-written scenario script, not from a model.",
      longrunVersion: pkg.version,
    });
    const recorded = await runOnce(name, scenario, () => recorder);
    await recorder.finish();
    const replayed = await runOnce(name, scenario, () => createReplayBackend(recordingDir));
    const replayMatches = COMPARED.every((k) => JSON.stringify(recorded[k]) === JSON.stringify(replayed[k]));
    return { ...replayed, scenario: `replay:${name}`, replayMatches };
  } finally {
    await rm(recordingDir, { recursive: true, force: true });
  }
}

/** Runs the scenario named by `input`: "<name>" or "replay:<name>". */
export async function runScenario(input: string): Promise<ScenarioOutput> {
  const text = input.trim();
  const replay = text.startsWith("replay:");
  const name = replay ? text.slice("replay:".length) : text;
  const scenario = await readScenario(name);
  if (replay) return runReplay(name, scenario);
  return runOnce(name, scenario, () => createScriptedBackend(scenario.script));
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  let input = process.env["MARKSCHEME_INPUT"]?.trim() ?? "";
  if (!input) input = process.argv[2]?.trim() ?? "";
  if (!input && !process.stdin.isTTY) input = (await readStdin()).trim();
  try {
    const output = await runScenario(input);
    process.stdout.write(JSON.stringify(output) + "\n");
  } catch (err) {
    if (err instanceof UnknownScenarioError) {
      const known = await listScenarios();
      process.stderr.write(`${err.message}. Known scenarios: ${known.join(", ")}\n`);
      process.exitCode = 2;
      return;
    }
    process.stderr.write(`scenario crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) await main();

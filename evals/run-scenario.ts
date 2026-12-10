// Runs one scenario through the real orchestrator and prints one JSON line. Only agent behaviour is
// scripted: git, worktrees, ownership enforcement, acceptance checks and traces are all real.
// Usage: node evals/run-scenario.ts <name> | replay:<name>   (also MARKSCHEME_INPUT or stdin)
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createReplayBackend } from "../src/backends/replay.ts";
import { withRecorder } from "../src/backends/recorder.ts";
import { createScriptedBackend } from "../src/backends/scripted.ts";
import type { AgentBackend, AgentRequest, AgentResult } from "../src/backends/types.ts";
import { mergeRun, runBuild } from "../src/core/orchestrator.ts";
import type { OwnershipViolation, RunSummary } from "../src/core/types.ts";
import type { SpanRecord } from "../src/trace/types.ts";
import { createMemoryTracer } from "../src/trace/writer.ts";
import { validateTraceLines } from "../src/trace/validate.ts";
import { loadScenario } from "./scenario-format.ts";
import type { Scenario } from "./scenario-format.ts";

// The run guard reads Claude Code's user config dir. Scenarios start no Claude Code session, so they get
// a fresh empty one and never read the developer's real ~/.claude (HOME is kept, for git's identity).
const CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "longrun-eval-claude-"));
process.env["CLAUDE_CONFIG_DIR"] = CLAUDE_CONFIG_DIR;
process.on("exit", () => rmSync(CLAUDE_CONFIG_DIR, { recursive: true, force: true }));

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
  trajectory: Trajectory;
  /** Only for scenarios with a merge step: what mergeRun did with the run. */
  merge?: { status: string; passed: boolean | null; error: string | null };
  replayMatches?: boolean;
}

/** Facts about the order and shape of the run, computed from the trace spans. */
export interface Trajectory {
  /** In every round, each acceptance_check span ends before that round's first evaluator span starts. */
  checksBeforeEvaluator: boolean;
  /** Each backend session key has exactly one invoke_agent span, and no span names a key the backend never saw. */
  oneInvokeAgentPerSession: boolean;
  /** Each ownership violation is followed by a later worker session in the same round (true when there are none). */
  retryFollowsViolation: boolean;
  /**
   * No evaluator prompt the backend received contains a worker's handoff summary or a worker session's
   * final text from this run. Read from the captured requests, not from the spans.
   */
  evaluatorPromptClean: boolean;
  /**
   * Untrusted text sits inside the nonce fence in the prompts the backend received. Each evaluator prompt
   * must hold that round's check output, and each worker prompt after round 1 the previous round's check
   * output and, when it was carried, the worker's previous handoff summary; every such text must lie
   * between an opening and a closing tag that carries the nonce named in that request's system prompt.
   */
  untrustedTextFenced: boolean;
}

/** What the backend wrapper saw: every request, the text each worker session produced, and every check's output. */
export interface Captured {
  requests: AgentRequest[];
  workerTexts: string[];
  /** Output tails of the harness's check runs, by round. */
  checkOutputs: Array<{ round: number; text: string }>;
}

const FENCE_TAG = "untrusted-data";

/** True when `needle` occurs in `prompt` and every occurrence lies inside a fence tagged with `nonce`. */
function onlyInsideFence(prompt: string, nonce: string, needle: string): boolean {
  const tag = `${FENCE_TAG}-${nonce}`;
  let at = prompt.indexOf(needle);
  if (at === -1) return false;
  for (; at !== -1; at = prompt.indexOf(needle, at + 1)) {
    const open = prompt.lastIndexOf(`<${tag} `, at);
    const close = prompt.lastIndexOf(`</${tag}>`, at);
    if (open === -1 || open < close || prompt.indexOf(`</${tag}>`, at) === -1) return false;
  }
  return true;
}

/** Each request's prompt must carry its untrusted texts only inside fences; there must be something to check for both roles. */
function untrustedTextFenced(captured: Captured): boolean {
  const roundOf = (key: string): number => Number(/:r(\d+):/.exec(key)?.[1] ?? 0);
  let evaluatorChecked = 0;
  let workerChecked = 0;
  for (const r of captured.requests) {
    const nonce = new RegExp(`<${FENCE_TAG}-([0-9a-f]+)>`).exec(r.systemPrompt)?.[1];
    if (nonce === undefined) return false;
    const round = roundOf(r.sessionKey);
    const needles =
      r.role === "evaluator"
        ? captured.checkOutputs.filter((o) => o.round === round).map((o) => o.text)
        : r.role === "worker" && round > 1
          ? [...captured.checkOutputs.filter((o) => o.round === round - 1).map((o) => o.text), ...captured.workerTexts]
          : [];
    for (const needle of needles.filter((n) => n !== "")) {
      // A text that is not in this prompt at all is not this prompt's to fence.
      if (!r.prompt.includes(needle)) continue;
      if (!onlyInsideFence(r.prompt, nonce, needle)) return false;
      if (r.role === "evaluator") evaluatorChecked++;
      else workerChecked++;
    }
  }
  return evaluatorChecked > 0 && workerChecked > 0;
}

const attr = (s: SpanRecord, key: string): unknown => (s.attributes as unknown as Record<string, unknown>)[key];

/** Reads the trajectory from spans, not from the run summary, so it checks what actually happened. */
export function computeTrajectory(spans: SpanRecord[], sessions: string[], violations: OwnershipViolation[], captured: Captured): Trajectory {
  const agents = spans.filter((s) => s.name === "invoke_agent" && typeof attr(s, "longrun.session_key") === "string");
  const keyOf = (s: SpanRecord): string => String(attr(s, "longrun.session_key"));

  const evaluatorStart = new Map<number, bigint>();
  for (const s of agents) {
    const round = attr(s, "longrun.round");
    if (attr(s, "longrun.role") !== "evaluator" || typeof round !== "number") continue;
    const seen = evaluatorStart.get(round);
    if (seen === undefined || s.start_time_unix_nano < seen) evaluatorStart.set(round, s.start_time_unix_nano);
  }
  const checks = spans.filter((s) => s.name === "execute_tool" && String(attr(s, "gen_ai.tool.name") ?? "").startsWith("acceptance_check:"));
  const checksBeforeEvaluator = checks.every((c) => {
    const round = attr(c, "longrun.round");
    const evaluator = typeof round === "number" ? evaluatorStart.get(round) : undefined;
    return evaluator === undefined || c.end_time_unix_nano <= evaluator;
  });

  const perKey = new Map<string, number>();
  for (const s of agents) perKey.set(keyOf(s), (perKey.get(keyOf(s)) ?? 0) + 1);
  const oneInvokeAgentPerSession =
    new Set(sessions).size === sessions.length &&
    sessions.every((k) => perKey.get(k) === 1) &&
    [...perKey.keys()].every((k) => sessions.includes(k));

  const workerKeys = agents.filter((s) => attr(s, "longrun.role") === "worker").map(keyOf);
  const retryFollowsViolation = violations.every((v) =>
    workerKeys.some((k) => {
      const m = /^worker:(.+):r(\d+):s(\d+)$/.exec(k);
      return m !== null && m[1] === v.workerId && Number(m[2]) === v.round && Number(m[3]) > v.session;
    }),
  );

  const evaluatorPrompts = captured.requests.filter((r) => r.role === "evaluator").map((r) => `${r.systemPrompt}\n${r.prompt}`);
  // Nothing captured means nothing was checked, which must not read as clean.
  const evaluatorPromptClean =
    evaluatorPrompts.length > 0 && captured.workerTexts.length > 0 && !evaluatorPrompts.some((p) => captured.workerTexts.some((t) => p.includes(t)));

  return { checksBeforeEvaluator, oneInvokeAgentPerSession, retryFollowsViolation, evaluatorPromptClean, untrustedTextFenced: untrustedTextFenced(captured) };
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

/** Creates the branch the final merge goes into: the base commit plus one commit of `into_files`, then back on main. */
async function makeIntoBranch(dir: string, merge: NonNullable<Scenario["merge"]>): Promise<void> {
  await git(dir, ["checkout", "-q", "-b", merge.into]);
  for (const [path, content] of Object.entries(merge.into_files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content, "utf8");
  }
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "scenario result branch"]);
  await git(dir, ["checkout", "-q", "main"]);
}

/** Merges the finished run into `into` with the real mergeRun. A refusal (an exception) is reported, not thrown. */
async function runMerge(dir: string, runId: string, into: string): Promise<NonNullable<ScenarioOutput["merge"]>> {
  try {
    const merged = await mergeRun({ repoDir: dir, runId, into });
    return { status: merged.status, passed: merged.merge?.passed ?? null, error: null };
  } catch (err) {
    return { status: "refused", passed: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The worker's handoff summary, read from its worktree after the session; empty when there is none. */
async function readHandoffSummary(cwd: string): Promise<string> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(cwd, ".longrun-handoff.json"), "utf8"));
    const summary = (parsed as { summary?: unknown } | null)?.summary;
    return typeof summary === "string" ? summary.trim() : "";
  } catch {
    return "";
  }
}

/** Passes every request through, remembering the session keys in call order, each request, and each worker's output text. */
function withCapture(inner: AgentBackend, keys: string[], captured: Captured): AgentBackend {
  return {
    name: inner.name,
    provider: inner.provider,
    async run(req: AgentRequest): Promise<AgentResult> {
      keys.push(req.sessionKey);
      captured.requests.push(req);
      const result = await inner.run(req);
      if (req.role === "worker") {
        for (const text of [result.finalText.trim(), await readHandoffSummary(req.cwd)]) if (text !== "") captured.workerTexts.push(text);
      }
      return result;
    },
  };
}

async function runOnce(name: string, scenario: Scenario, makeBackend: () => AgentBackend): Promise<ScenarioOutput> {
  const { dir, base } = await makeRepo(scenario);
  try {
    const sessions: string[] = [];
    const captured: Captured = { requests: [], workerTexts: [], checkOutputs: [] };
    if (scenario.merge) await makeIntoBranch(dir, scenario.merge);
    const tracer = createMemoryTracer();
    const summary = await runBuild({
      repoDir: dir,
      contract: scenario.contract,
      backend: withCapture(makeBackend(), sessions, captured),
      tracer,
      defaultModel: "scripted",
      runId: RUN_ID,
    });
    await tracer.flush();
    const trace = validateTraceLines(tracer.lines());
    const violations = summary.rounds.flatMap((r) => r.violations);
    for (const r of summary.rounds) for (const c of r.checks) captured.checkOutputs.push({ round: r.round, text: c.outputTail.trim() });
    const merge = scenario.merge ? await runMerge(dir, summary.runId, scenario.merge.into) : undefined;

    let unowned = false;
    if (scenario.forbidden.length > 0) {
      const changed = await git(dir, ["diff", "--name-only", base, `refs/heads/${summary.integrationBranch}`, "--", ...scenario.forbidden]);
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
      violations,
      mergeOrder: summary.rounds.map((r) => r.mergeOrder),
      sessions,
      unownedFileOnIntegration: unowned,
      costUsd: Math.round(summary.totals.costUsd * 1e6) / 1e6,
      trace: { valid: trace.valid, errors: trace.errors, spans: trace.spans, orphans: trace.orphans, invokeAgent: trace.invokeAgent },
      trajectory: computeTrajectory(tracer.records(), sessions, violations, captured),
      ...(merge ? { merge } : {}),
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

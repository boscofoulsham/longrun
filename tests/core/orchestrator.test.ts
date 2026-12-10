import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContractError, parseContract } from "../../src/contract/schema.ts";
import type { Contract, Worker } from "../../src/contract/schema.ts";
import { HANDOFF_FILE, PROGRESS_FILE } from "../../src/core/handoff.ts";
import { dependencyLevels, evaluateRun, mergeRun, newRunId, runBuild, runDirFor, runPool } from "../../src/core/orchestrator.ts";
import type { BuildOptions, SessionEvent } from "../../src/core/orchestrator.ts";
import type { RunSummary } from "../../src/core/types.ts";
import type { Tracer } from "../../src/trace/types.ts";
import { FakeBackend, recordingTracer, verdicts } from "./helpers.ts";
import type { Span, Step } from "./helpers.ts";

// ---------------------------------------------------------------------------------------------
// A throwaway repo per test.

let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "longrun-orch-"));
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  await writeFile(join(repo, "README.md"), "# demo\n");
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, "src", "keep.txt"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function makeContract(opts: { budgets?: string; cliDependsOnParser?: boolean; status?: "approved" | "draft"; extra?: string } = {}): Contract {
  const c = parseContract(`
version: 1
goal: Write the parser and the cli files.
status: ${opts.status ?? "approved"}
deliverables:
  - { id: parser, description: src/parser.txt says ok, owner: parser }
  - { id: cli, description: src/cli.txt says ok, owner: cli }
checks:
  - { id: parser-ok, description: parser file is ok, run: "grep -q ok src/parser.txt", deliverables: [parser] }
  - { id: cli-ok, description: cli file is ok, run: "grep -q ok src/cli.txt", deliverables: [cli] }
workers:
  - { id: parser, role: parser, owns: ["src/parser.txt"], brief: "Write ok into src/parser.txt." }
  - { id: cli, role: cli, owns: ["src/cli.txt"], brief: "Write ok into src/cli.txt.", depends_on: [${opts.cliDependsOnParser ? "parser" : ""}], model: cli-model }
${opts.budgets ?? "budgets: { max_rounds: 3, max_sessions_per_worker: 2 }"}
${opts.extra ?? ""}
`);
  return c;
}

const ok = (path: string): Step => ({ writes: { [path]: "ok\n" } });

async function build(backend: FakeBackend, contract: Contract, over: Partial<BuildOptions> = {}): Promise<{ summary: RunSummary; tracer: Tracer & { spans: Span[] }; lines: string[] }> {
  const tracer = recordingTracer();
  const lines: string[] = [];
  const summary = await runBuild({ repoDir: repo, contract, backend, tracer, defaultModel: "default-model", runId: "run1", log: (l) => lines.push(l), ...over });
  return { summary, tracer, lines };
}

const runDir = () => runDirFor(repo, "run1");
const showFile = (ref: string, path: string) => {
  try {
    return execFileSync("git", ["show", `${ref}:${path}`], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};
const worktreeCount = () => git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;

// ---------------------------------------------------------------------------------------------

describe("helpers", () => {
  it("newRunId is a UTC timestamp plus 4 hex", () => {
    expect(newRunId(Date.UTC(2026, 11, 9, 11, 45, 0))).toMatch(/^20261209-114500-[0-9a-f]{4}$/);
  });

  it("dependencyLevels orders by depends_on, keeps contract order and frees workers whose dependency is not in todo", () => {
    const w = (id: string, deps: string[] = []): Worker => ({ id, role: "r", owns: [`${id}/**`], depends_on: deps, brief: "b" });
    const workers = [w("c", ["a"]), w("a"), w("b"), w("d", ["c", "b"])];
    const ids = (levels: Worker[][]) => levels.map((l) => l.map((x) => x.id));
    expect(ids(dependencyLevels(workers, new Set(["a", "b", "c", "d"])))).toEqual([["a", "b"], ["c"], ["d"]]);
    expect(ids(dependencyLevels(workers, new Set(["c", "d"])))).toEqual([["c"], ["d"]]);
    expect(ids(dependencyLevels(workers, new Set(["d"])))).toEqual([["d"]]);
    expect(() => dependencyLevels([w("x", ["y"]), w("y", ["x"])], new Set(["x", "y"]))).toThrow(/cycle/);
  });

  it("runPool bounds concurrency and stops starting work after a failure", async () => {
    let running = 0;
    let peak = 0;
    const started: number[] = [];
    await runPool([1, 2, 3, 4, 5], 2, async (n) => {
      started.push(n);
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
    });
    expect(peak).toBe(2);
    expect(started).toEqual([1, 2, 3, 4, 5]);

    const seen: number[] = [];
    let finished = 0;
    const err = await runPool([1, 2, 3, 4], 2, async (n) => {
      seen.push(n);
      if (n === 1) throw new Error("boom");
      await new Promise((r) => setTimeout(r, 10));
      finished++;
    }).catch((e: unknown) => e);
    expect((err as Error).message).toBe("boom");
    expect(seen).toEqual([1, 2]);
    // The item already running when the failure happened was allowed to finish.
    expect(finished).toBe(1);
  });
});

describe("runBuild", () => {
  it("refuses a draft contract and creates nothing", async () => {
    const backend = new FakeBackend({});
    await expect(build(backend, makeContract({ status: "draft" }))).rejects.toBeInstanceOf(ContractError);
    expect(existsSync(join(repo, ".longrun"))).toBe(false);
    expect(backend.requests).toHaveLength(0);
  });

  it("refuses an unsafe ownership layout", async () => {
    const c = makeContract();
    const unsafe = { ...c, workers: c.workers.map((w) => ({ ...w, owns: ["src/**"] })) };
    await expect(build(new FakeBackend({}), unsafe)).rejects.toThrow(/ownership layout/);
  });

  it("happy path: both workers land, the checks and the evaluator pass, and the main worktree is untouched", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": ok("src/parser.txt"),
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const mainHead = git("rev-parse", "HEAD");
    const { summary, tracer, lines } = await build(backend, makeContract());

    expect(summary).toMatchObject({ status: "passed", stopReason: "all_checks_passed", runId: "run1", backend: "fake", baseCommit: mainHead });
    expect(summary.rounds).toHaveLength(1);
    const [r1] = summary.rounds;
    expect(r1?.mergeOrder).toEqual(["parser", "cli"]);
    expect(r1?.violations).toEqual([]);
    expect(r1?.workers.map((w) => [w.sessionKey, w.accepted, w.changedPaths])).toEqual([
      ["worker:parser:r1:s1", true, ["src/parser.txt"]],
      ["worker:cli:r1:s1", true, ["src/cli.txt"]],
    ]);
    expect(r1?.verdicts.map((v) => v.final)).toEqual(["pass", "pass"]);
    expect(summary.costByRole.worker.sessions).toBe(2);
    expect(summary.costByRole.evaluator.sessions).toBe(1);
    expect(summary.totals.costUsd).toBeCloseTo(0.03, 9);

    // Requests: tools, commands and models per role.
    expect(backend.request("worker:parser:r1:s1")).toMatchObject({
      role: "worker",
      agentName: "worker:parser",
      tools: "edit",
      allowedCommands: ["grep -q ok src/parser.txt"],
      model: "default-model",
      maxTurns: 40,
    });
    expect(backend.request("worker:cli:r1:s1").model).toBe("cli-model");
    expect(backend.request("evaluator:r1:s1")).toMatchObject({
      tools: "check",
      allowedCommands: ["grep -q ok src/parser.txt", "grep -q ok src/cli.txt"],
      model: "default-model",
    });
    // Worktrees live in a per-run directory under the temp dir, outside the repository, gone at the end.
    expect(summary.workDir?.startsWith(join(tmpdir(), "longrun-run1-"))).toBe(true);
    expect(backend.request("evaluator:r1:s1").cwd).toBe(join(summary.workDir ?? "", "eval-r1"));
    expect(backend.request("worker:parser:r1:s1").cwd).toBe(join(summary.workDir ?? "", "worktrees", "parser"));
    expect(existsSync(summary.workDir ?? "")).toBe(false);
    // The evaluator never sees worker transcripts or handoffs.
    expect(backend.request("evaluator:r1:s1").prompt).not.toContain("worker:parser:r1:s1 finished");

    // Git: the integration branch has both files; branches stay; worktrees are gone; main is untouched.
    expect(showFile(summary.integrationBranch, "src/parser.txt")).toBe("ok");
    expect(showFile(summary.integrationBranch, "src/cli.txt")).toBe("ok");
    expect(git("branch", "--list", "longrun/run1/*").split("\n").map((b) => b.trim()).sort()).toEqual([
      "longrun/run1/cli-r1",
      "longrun/run1/integration",
      "longrun/run1/parser-r1",
    ]);
    expect(worktreeCount()).toBe(1);
    expect(git("rev-parse", "HEAD")).toBe(mainHead);
    expect(git("symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(git("status", "--porcelain")).toBe("");

    // Run directory.
    const dir = runDir();
    for (const f of ["contract.yaml", "summary.json", "progress.md", "handoffs/parser-r1-s1.json", "handoffs/cli-r1-s1.json", "checks/r1.json", "evaluator/r1.txt"]) {
      expect(existsSync(join(dir, f)), f).toBe(true);
    }
    expect(JSON.parse(await readFile(join(dir, "summary.json"), "utf8"))).toEqual(summary);
    expect(JSON.parse(await readFile(join(dir, "handoffs/parser-r1-s1.json"), "utf8")).status).toBe("done");
    expect(await readFile(join(dir, "evaluator/r1.txt"), "utf8")).toContain("I ran everything.");
    expect(await readFile(join(dir, "progress.md"), "utf8")).toContain("round 1: passed");
    expect(lines.some((l) => l.includes("merged parser"))).toBe(true);

    // Trace: one root, sessions under it, chat and tool spans under sessions, one span per check run.
    const spans = tracer.spans;
    expect(spans.every((s) => s.ended)).toBe(true);
    const roots = spans.filter((s) => s.parent === null);
    expect(roots).toHaveLength(1);
    const root = roots[0] as Span;
    expect(root.attributes).toMatchObject({ "gen_ai.agent.name": "longrun", "longrun.status": "passed" });
    expect(root.attributes["error.type"]).toBeUndefined();
    const sessions = spans.filter((s) => s.name === "invoke_agent" && s.parent === root.id);
    // Workers in one dependency level start in parallel, so their relative order is not fixed.
    const names = sessions.map((s) => String(s.attributes["gen_ai.agent.name"]));
    expect(names.slice(0, 2).sort()).toEqual(["worker:cli", "worker:parser"]);
    expect(names.slice(2)).toEqual(["evaluator"]);
    expect(sessions[0]?.attributes).toMatchObject({ "gen_ai.provider.name": "fake-provider", "longrun.round": 1, "longrun.cost_usd": 0.01, "longrun.cost_estimated": false });
    for (const s of sessions) {
      const children = spans.filter((c) => c.parent === s.id).map((c) => c.name);
      expect(children).toEqual(["chat", "execute_tool"]);
    }
    const checks = spans.filter((s) => s.parent === root.id && s.name === "execute_tool");
    expect(checks.map((s) => [s.attributes["gen_ai.tool.name"], s.attributes["longrun.check_passed"]])).toEqual([
      ["acceptance_check:parser-ok", true],
      ["acceptance_check:cli-ok", true],
    ]);
  });

  it("fix loop: a failing item goes back to its owner with the evaluator's notes, and passes in round 2", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": { writes: { "src/parser.txt": "bad\n" } },
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "fail", "cli-ok": "pass" }, "src/parser.txt must contain ok"),
      "worker:parser:r2:s1": {
        ...ok("src/parser.txt"),
        before: (req) => {
          // Round 2 branches from the integration head, which already has the cli's work.
          expect(existsSync(join(req.cwd, "src/cli.txt"))).toBe(true);
        },
      },
      "evaluator:r2:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const { summary } = await build(backend, makeContract());
    expect(summary).toMatchObject({ status: "passed", stopReason: "all_checks_passed" });
    expect(summary.rounds.map((r) => r.passed)).toEqual([false, true]);
    // Round 1 workers share a level and start in parallel; only their set is fixed.
    expect(backend.keys().slice(0, 2).sort()).toEqual(["worker:cli:r1:s1", "worker:parser:r1:s1"]);
    expect(backend.keys().slice(2)).toEqual(["evaluator:r1:s1", "worker:parser:r2:s1", "evaluator:r2:s1"]);
    expect(summary.rounds[1]?.mergeOrder).toEqual(["parser"]);
    const prompt = backend.request("worker:parser:r2:s1").prompt;
    expect(prompt).toContain("src/parser.txt must contain ok");
    expect(prompt).toMatch(/<untrusted-data-[0-9a-f]+ source="check-output:parser-ok">/);
    expect(prompt).toMatch(/<untrusted-data-[0-9a-f]+ source="evaluator-notes:parser-ok">/);
    expect(prompt).toMatch(/<untrusted-data-[0-9a-f]+ source="previous-handoff">/);
    expect(prompt).toContain("worker:parser:r1:s1 finished");
    expect(showFile(summary.integrationBranch, "src/parser.txt")).toBe("ok");
    expect(existsSync(join(runDir(), "checks/r2.json"))).toBe(true);
  });

  it("ownership violation: the commit is reset and rejected, and a compliant second session lands", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": { writes: { "src/parser.txt": "ok\n", "README.md": "# hijacked\n", "junk/new.txt": "x" } },
      "worker:parser:r1:s2": {
        ...ok("src/parser.txt"),
        before: (req) => {
          // The rejected session's work is gone, tracked and untracked alike.
          expect(existsSync(join(req.cwd, "src/parser.txt"))).toBe(false);
          expect(existsSync(join(req.cwd, "junk"))).toBe(false);
        },
      },
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const { summary } = await build(backend, makeContract());
    const [r1] = summary.rounds;
    expect(r1?.violations).toEqual([{ workerId: "parser", round: 1, session: 1, paths: ["README.md", "junk/new.txt"], reason: "unowned" }]);
    expect(r1?.workers.filter((w) => w.workerId === "parser").map((w) => [w.session, w.accepted, w.commit === null])).toEqual([
      [1, false, true],
      [2, true, false],
    ]);
    const feedback = backend.request("worker:parser:r1:s2").prompt;
    expect(feedback).toContain("commit was rejected and reset");
    expect(feedback).toContain("README.md");
    expect(showFile(summary.integrationBranch, "README.md")).toBe("# demo");
    expect(showFile(summary.integrationBranch, "junk/new.txt")).toBeNull();
    expect(summary.status).toBe("passed");
  });

  it("ownership violation with no sessions left: the worker's round ends with nothing merged", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": { writes: { "src/parser.txt": "ok\n", "src/cli.txt": "stolen\n" } },
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const { summary } = await build(backend, makeContract({ budgets: "budgets: { max_rounds: 1, max_sessions_per_worker: 1 }" }));
    expect(summary.rounds[0]?.mergeOrder).toEqual(["cli"]);
    expect(summary.rounds[0]?.verdicts.find((v) => v.checkId === "parser-ok")).toMatchObject({ harness: "fail", evaluator: "pass", final: "fail" });
    expect(summary).toMatchObject({ status: "failed", stopReason: "max_rounds" });
  });

  it("rejects a symlink even inside owned paths", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": {
        before: async (req) => {
          execFileSync("ln", ["-s", "/etc/passwd", "src/parser.txt"], { cwd: req.cwd });
        },
      },
      "worker:parser:r1:s2": ok("src/parser.txt"),
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const { summary } = await build(backend, makeContract());
    expect(summary.rounds[0]?.violations.map((v) => v.reason)).toEqual(["symlink"]);
    expect(summary.status).toBe("passed");
  });

  it("still rejects an unowned file that the worker committed itself", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": {
        before: async (req) => {
          await writeFile(join(req.cwd, "src/parser.txt"), "ok\n");
          await writeFile(join(req.cwd, "README.md"), "# hijacked\n");
          const g = (...args: string[]) => execFileSync("git", ["-c", "user.name=w", "-c", "user.email=w@x", "-c", "commit.gpgsign=false", ...args], { cwd: req.cwd });
          g("add", "-A");
          g("commit", "-q", "-m", "first");
          await writeFile(join(req.cwd, "src/parser.txt"), "ok again\n");
          g("commit", "-q", "-am", "second");
        },
        handoff: null,
      },
      "worker:parser:r1:s2": {
        ...ok("src/parser.txt"),
        before: (req) => {
          // Reset to the session start, however many commits the worker made.
          expect(execFileSync("git", ["log", "--format=%s", "-1"], { cwd: req.cwd, encoding: "utf8" }).trim()).toBe("base");
        },
      },
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const { summary } = await build(backend, makeContract());
    expect(summary.rounds[0]?.violations).toEqual([{ workerId: "parser", round: 1, session: 1, paths: ["README.md"], reason: "unowned" }]);
    expect(summary.rounds[0]?.workers[0]).toMatchObject({ accepted: false, commit: null });
    expect(showFile(summary.integrationBranch, "README.md")).toBe("# demo");
    expect(summary.status).toBe("passed");
  });

  it("accepts work the worker committed itself when it stays in its own paths", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": {
        before: async (req) => {
          await writeFile(join(req.cwd, "src/parser.txt"), "ok\n");
          execFileSync("git", ["add", "src/parser.txt"], { cwd: req.cwd });
          execFileSync("git", ["-c", "user.name=w", "-c", "user.email=w@x", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "mine"], { cwd: req.cwd });
        },
      },
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const { summary } = await build(backend, makeContract());
    const s1 = summary.rounds[0]?.workers[0];
    expect(s1).toMatchObject({ accepted: true, changedPaths: ["src/parser.txt"] });
    expect(s1?.commit).toBe(git("rev-parse", "longrun/run1/parser-r1"));
    expect(summary.status).toBe("passed");
  });

  it("discards the work of a session that leaves its branch", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": {
        writes: { "src/parser.txt": "ok\n" },
        before: (req) => {
          execFileSync("git", ["checkout", "-q", "-b", "elsewhere"], { cwd: req.cwd });
        },
      },
      "worker:parser:r1:s2": ok("src/parser.txt"),
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const { summary } = await build(backend, makeContract());
    const s1 = summary.rounds[0]?.workers.find((w) => w.sessionKey === "worker:parser:r1:s1");
    expect(s1).toMatchObject({ accepted: false, changedPaths: [] });
    expect(s1?.error).toMatch(/left its branch/);
    expect(backend.request("worker:parser:r1:s2").prompt).toContain("Your previous session's work was discarded: the session left its branch");
    expect(summary.status).toBe("passed");
  });

  it("stops on the cost budget before the next session, and still writes the summary and cleans up", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": { ...ok("src/parser.txt"), costUsd: 0.6 },
      "worker:cli:r1:s1": { ...ok("src/cli.txt"), costUsd: 0.6 },
    });
    const { summary, tracer } = await build(backend, makeContract({ budgets: "budgets: { max_cost_usd: 1 }" }), { parallel: 1 });
    expect(summary).toMatchObject({ status: "budget_exhausted", stopReason: "budget_cost" });
    expect(backend.keys()).toEqual(["worker:parser:r1:s1", "worker:cli:r1:s1"]);
    expect(summary.rounds).toHaveLength(1);
    expect(summary.rounds[0]?.workers).toHaveLength(2);
    expect(summary.rounds[0]?.evaluatorSummary).toMatch(/stopped before evaluation finished: budget_cost/);
    expect(summary.totals.costUsd).toBeCloseTo(1.2, 9);
    expect(JSON.parse(await readFile(join(runDir(), "summary.json"), "utf8")).status).toBe("budget_exhausted");
    expect(worktreeCount()).toBe(1);
    expect(tracer.spans.every((s) => s.ended)).toBe(true);
    expect(tracer.spans[0]?.attributes["error.type"]).toBe("budget_cost");
  });

  it("records the planner's spend as role planner and counts it in the totals", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": ok("src/parser.txt"),
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const planner = { costUsd: 0.4, inputTokens: 5000, outputTokens: 700, durationMs: 9000, sessions: 2 };
    const { summary } = await build(backend, makeContract(), { planner });
    expect(summary.costByRole.planner).toEqual({ ...planner, cacheTokens: 0 });
    expect(summary.costByRole.worker.sessions).toBe(2);
    expect(summary.totals.costUsd).toBeCloseTo(0.43, 9);
    expect(summary.totals.inputTokens).toBe(5000 + 3 * 100);
    expect(summary.totals.sessions).toBe(5);
    expect(JSON.parse(await readFile(join(runDir(), "summary.json"), "utf8")).costByRole.planner).toEqual({ ...planner, cacheTokens: 0 });
  });

  it("planning spend counts against max_cost_usd before the first worker session", async () => {
    const backend = new FakeBackend({});
    const planner = { costUsd: 1.5, inputTokens: 10, outputTokens: 10, durationMs: 1, sessions: 1 };
    const { summary } = await build(backend, makeContract({ budgets: "budgets: { max_cost_usd: 1 }" }), { planner });
    expect(summary).toMatchObject({ status: "budget_exhausted", stopReason: "budget_cost" });
    expect(backend.keys()).toEqual([]);
    expect(summary.totals.costUsd).toBe(1.5);
  });

  it("planning tokens count against max_tokens", async () => {
    const backend = new FakeBackend({});
    const planner = { costUsd: 0, inputTokens: 600, outputTokens: 500, durationMs: 1, sessions: 1 };
    const { summary } = await build(backend, makeContract({ budgets: "budgets: { max_tokens: 1000 }" }), { planner });
    expect(summary).toMatchObject({ status: "budget_exhausted", stopReason: "budget_tokens" });
    expect(backend.keys()).toEqual([]);
  });

  it("onEvent reports every session with its tokens, cost and whether a worker's work was accepted", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": { ...ok("src/parser.txt"), costUsd: 0.05, tokens: 300 },
      "worker:cli:r1:s1": { writes: { "src/other.txt": "x\n" } },
      "worker:cli:r1:s2": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const events: SessionEvent[] = [];
    await build(backend, makeContract(), { onEvent: (e) => events.push(e), parallel: 1 });
    expect(events.map((e) => [e.key, e.role, e.accepted])).toEqual([
      ["worker:parser:r1:s1", "worker", true],
      ["worker:cli:r1:s1", "worker", false],
      ["worker:cli:r1:s2", "worker", true],
      ["evaluator:r1:s1", "evaluator", undefined],
    ]);
    expect(events[0]).toEqual({ kind: "session", key: "worker:parser:r1:s1", role: "worker", accepted: true, costUsd: 0.05, inputTokens: 300, outputTokens: 300, durationMs: 1000 });
  });

  it("stops on the wall clock before a context-reset session starts", async () => {
    let now = 1_000_000;
    const backend = new FakeBackend({
      "worker:parser:r1:s1": {
        writes: { "src/parser.txt": "o" },
        handoff: { status: "partial", summary: "half", remaining: ["k"], notes_for_next: "" },
        before: () => {
          now += 61 * 60_000;
        },
      },
      "worker:cli:r1:s1": ok("src/cli.txt"),
    });
    const { summary } = await build(backend, makeContract({ budgets: "budgets: { max_wall_minutes: 60 }" }), { parallel: 1, now: () => now });
    expect(summary).toMatchObject({ status: "budget_exhausted", stopReason: "budget_wall_clock" });
    expect(backend.keys()).toEqual(["worker:parser:r1:s1"]);
    expect(summary.durationMs).toBe(61 * 60_000);
  });

  it("context reset: a partial handoff starts a fresh session that gets the notes and finishes", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": ok("src/parser.txt"),
      "worker:cli:r1:s1": {
        writes: { "src/cli.txt": "o" },
        handoff: { status: "partial", summary: "wrote the first letter", remaining: ["write k"], notes_for_next: "append k to src/cli.txt" },
        progress: "- step 1 done",
      },
      "worker:cli:r1:s2": {
        before: async (req) => {
          // The first session's accepted work is there to build on.
          expect(await readFile(join(req.cwd, "src/cli.txt"), "utf8")).toBe("o");
        },
        writes: { "src/cli.txt": "ok" },
      },
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const { summary } = await build(backend, makeContract());
    expect(summary.status).toBe("passed");
    const s2 = backend.request("worker:cli:r1:s2").prompt;
    expect(s2).toContain("append k to src/cli.txt");
    expect(s2).toMatch(/<untrusted-data-[0-9a-f]+ source="previous-progress">\n- step 1 done/);
    expect(summary.rounds[0]?.workers.filter((w) => w.workerId === "cli").map((w) => w.accepted)).toEqual([true, true]);
    // The handoff files were never committed.
    expect(showFile(summary.integrationBranch, HANDOFF_FILE)).toBeNull();
    expect(showFile(summary.integrationBranch, PROGRESS_FILE)).toBeNull();
  });

  it("a session that writes no handoff gets a synthesised partial one, so a fresh session follows", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": { writes: { "src/parser.txt": "o" }, handoff: null, finalText: "I ran out of turns after writing o" },
      "worker:parser:r1:s2": ok("src/parser.txt"),
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const { summary } = await build(backend, makeContract());
    expect(summary.rounds[0]?.workers[0]?.handoff?.status).toBe("partial");
    expect(backend.request("worker:parser:r1:s2").prompt).toContain("I ran out of turns after writing o");
    expect(summary.status).toBe("passed");
  });

  it("dependency levels: a dependent worker starts after its dependency is merged", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": ok("src/parser.txt"),
      "worker:cli:r1:s1": {
        ...ok("src/cli.txt"),
        before: async (req) => {
          expect(await readFile(join(req.cwd, "src/parser.txt"), "utf8")).toBe("ok\n");
        },
      },
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const { summary } = await build(backend, makeContract({ cliDependsOnParser: true }));
    expect(backend.keys()).toEqual(["worker:parser:r1:s1", "worker:cli:r1:s1", "evaluator:r1:s1"]);
    expect(summary.rounds[0]?.mergeOrder).toEqual(["parser", "cli"]);
    expect(summary.status).toBe("passed");
  });

  it("merges in contract order within a level, whichever worker finishes first", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": { ...ok("src/parser.txt"), delayMs: 150 },
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const { summary } = await build(backend, makeContract());
    expect(summary.rounds[0]?.mergeOrder).toEqual(["parser", "cli"]);
    expect(summary.rounds[0]?.workers.map((w) => w.workerId)).toEqual(["parser", "cli"]);
  });

  it("a lenient evaluator cannot pass a check that fails when the harness runs it", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": { writes: { "src/parser.txt": "bad\n" } },
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const { summary } = await build(backend, makeContract({ budgets: "budgets: { max_rounds: 1 }" }));
    expect(summary).toMatchObject({ status: "failed", stopReason: "max_rounds" });
    expect(summary.rounds[0]?.verdicts.find((v) => v.checkId === "parser-ok")).toMatchObject({ harness: "fail", evaluator: "pass", final: "fail" });
  });

  it("an evaluator that returns garbage twice stops the run with error and nothing ships", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": ok("src/parser.txt"),
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": { finalText: "Looks great, ship it!" },
      "evaluator:r1:s2": { finalText: "```json\n{\"verdict\": \"pass\"}\n```" },
    });
    const { summary } = await build(backend, makeContract());
    expect(summary).toMatchObject({ status: "failed", stopReason: "error" });
    expect(backend.keys()).toContain("evaluator:r1:s2");
    expect(summary.rounds[0]).toMatchObject({ evaluatorOk: false, passed: false });
    expect(summary.rounds[0]?.verdicts.every((v) => v.evaluator === "missing" && v.final === "fail")).toBe(true);
    const text = await readFile(join(runDir(), "evaluator/r1.txt"), "utf8");
    expect(text).toContain("----- evaluator:r1:s1 -----\nLooks great, ship it!");
    expect(text).toContain("----- evaluator:r1:s2 -----");
  });

  it("stops with no_progress when no worker lands a commit in a round", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": {},
      "worker:cli:r1:s1": { handoff: { status: "blocked", summary: "cannot", remaining: [], notes_for_next: "" } },
      "evaluator:r1:s1": verdicts({ "parser-ok": "fail", "cli-ok": "fail" }),
    });
    const { summary } = await build(backend, makeContract());
    expect(summary).toMatchObject({ status: "failed", stopReason: "no_progress" });
    expect(summary.rounds).toHaveLength(1);
    expect(summary.rounds[0]?.mergeOrder).toEqual([]);
  });

  it("gives every worker the memory context, fenced", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": ok("src/parser.txt"),
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    await build(backend, makeContract(), { memoryContext: "The user prefers British English." });
    for (const key of ["worker:parser:r1:s1", "worker:cli:r1:s1"]) {
      expect(backend.request(key).prompt).toMatch(/<untrusted-data-[0-9a-f]+ source="memory">\nThe user prefers British English\./);
    }
    expect(backend.request("evaluator:r1:s1").prompt).not.toContain("British English");
  });

  it("gives each worker prompt its own fence nonce, shared with its system prompt", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": ok("src/parser.txt"),
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    await build(backend, makeContract());
    const nonces = ["worker:parser:r1:s1", "worker:cli:r1:s1"].map((key) => {
      const req = backend.request(key);
      const nonce = /Fences in this prompt use the tag <untrusted-data-([0-9a-f]+)>/.exec(req.prompt)?.[1];
      expect(nonce, key).toBeDefined();
      expect(req.systemPrompt).toContain(`<untrusted-data-${nonce}>`);
      return nonce;
    });
    expect(nonces[0]).not.toBe(nonces[1]);
  });

  it("refuses to reuse an existing run id", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": ok("src/parser.txt"),
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    await build(backend, makeContract());
    await expect(build(backend, makeContract())).rejects.toThrow(/already exists/);
  });
});

describe("mergeRun and evaluateRun", () => {
  const passingBackend = () =>
    new FakeBackend({
      "worker:parser:r1:s1": ok("src/parser.txt"),
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
      "evaluator:r2:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });

  it("refuses a run that did not pass", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": {},
      "worker:cli:r1:s1": {},
      "evaluator:r1:s1": verdicts({ "parser-ok": "fail", "cli-ok": "fail" }),
    });
    await build(backend, makeContract());
    await expect(mergeRun({ repoDir: repo, runId: "run1" })).rejects.toThrow(/has status "failed".*only a passed run is merged/);
    expect(git("branch", "--list", "longrun/run1/result")).toBe("");
  });

  it("refuses to merge into the branch checked out in the main worktree", async () => {
    await build(passingBackend(), makeContract());
    const head = git("rev-parse", "HEAD");
    const integration = git("rev-parse", "longrun/run1/integration");
    // The advice names the verified commit by its full sha, never by a branch name a tag could shadow.
    await expect(mergeRun({ repoDir: repo, runId: "run1", into: "main" })).rejects.toThrow(
      new RegExp(`"main" is checked out in .*The integration commit ${integration} passed history verification; merge it yourself there: git merge --ff-only ${integration}$`),
    );
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("merges a passed run into a new result branch, reruns the checks and leaves main alone", async () => {
    await build(passingBackend(), makeContract());
    const head = git("rev-parse", "HEAD");
    const tracer = recordingTracer();
    const merged = await mergeRun({ repoDir: repo, runId: "run1", tracer });
    expect(merged.status).toBe("merged");
    expect(merged.merge).toMatchObject({ into: "longrun/run1/result", passed: true });
    expect(merged.merge?.checks.map((c) => c.passed)).toEqual([true, true]);
    expect(showFile("longrun/run1/result", "src/parser.txt")).toBe("ok");
    expect(git("rev-parse", "longrun/run1/result^1")).toBe(head);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(git("status", "--porcelain")).toBe("");
    expect(worktreeCount()).toBe(1);
    expect(JSON.parse(await readFile(join(runDir(), "summary.json"), "utf8")).status).toBe("merged");
    expect(tracer.spans.map((s) => s.attributes["gen_ai.tool.name"]).filter(Boolean)).toEqual(["acceptance_check:parser-ok", "acceptance_check:cli-ok"]);
    await expect(mergeRun({ repoDir: repo, runId: "run1" })).rejects.toThrow(/has status "merged"/);
  });

  it("evaluateRun adds round N+1 without a fix loop and updates the summary", async () => {
    const backend = passingBackend();
    await build(backend, makeContract());
    const record = await evaluateRun({ repoDir: repo, runId: "run1", backend, tracer: recordingTracer(), defaultModel: "m" });
    expect(record).toMatchObject({ round: 2, workers: [], mergeOrder: [], evaluatorOk: true, passed: true });
    expect(backend.keys().at(-1)).toBe("evaluator:r2:s1");
    const summary = JSON.parse(await readFile(join(runDir(), "summary.json"), "utf8")) as RunSummary;
    expect(summary.rounds.map((r) => r.round)).toEqual([1, 2]);
    expect(summary.costByRole.evaluator.sessions).toBe(2);
    expect(summary.status).toBe("passed");
    expect(existsSync(join(runDir(), "checks/r2.json"))).toBe(true);
    expect(existsSync(join(runDir(), "evaluator/r2.txt"))).toBe(true);
    expect(worktreeCount()).toBe(1);
  });
});

describe("per-session spend caps", () => {
  it("gives each session the remaining run budget divided by the sessions that can run at once", async () => {
    // parser's session waits until cli's has started, so neither has spent anything when both caps are set.
    let cliStarted = (): void => {};
    const bothRunning = new Promise<void>((r) => (cliStarted = r));
    const backend = new FakeBackend({
      "worker:parser:r1:s1": { ...ok("src/parser.txt"), costUsd: 0.5, before: () => bothRunning },
      "worker:cli:r1:s1": { ...ok("src/cli.txt"), costUsd: 0.5, before: () => cliStarted() },
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const contract = makeContract({ budgets: "budgets: { max_cost_usd: 4, max_rounds: 1 }" });
    const { summary } = await build(backend, contract, { planner: { costUsd: 1, inputTokens: 0, outputTokens: 0, durationMs: 0, sessions: 1 } });
    expect(summary.status).toBe("passed");
    // Two workers in one level: (4 - 1 for the planner) / 2 each, before either has spent anything.
    expect(backend.request("worker:parser:r1:s1").maxBudgetUsd).toBeCloseTo(1.5, 9);
    expect(backend.request("worker:cli:r1:s1").maxBudgetUsd).toBeCloseTo(1.5, 9);
    // The evaluator runs alone: everything left (4 - 1 - 0.5 - 0.5).
    expect(backend.request("evaluator:r1:s1").maxBudgetUsd).toBeCloseTo(2, 9);
  });

  it("divides by parallel when it is smaller than the level, and by one for a level of one", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": { ...ok("src/parser.txt"), costUsd: 1 },
      "worker:cli:r1:s1": { ...ok("src/cli.txt"), costUsd: 1 },
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    await build(backend, makeContract({ budgets: "budgets: { max_cost_usd: 4, max_rounds: 1 }", cliDependsOnParser: true }));
    expect(backend.request("worker:parser:r1:s1").maxBudgetUsd).toBeCloseTo(4, 9);
    expect(backend.request("worker:cli:r1:s1").maxBudgetUsd).toBeCloseTo(3, 9);
  });

  it("evaluateRun caps its evaluator at what is left of the contract's budget, and counts cache tokens", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": { ...ok("src/parser.txt"), costUsd: 1 },
      "worker:cli:r1:s1": { ...ok("src/cli.txt"), costUsd: 1 },
      "evaluator:r1:s1": { ...verdicts({ "parser-ok": "pass", "cli-ok": "pass" }), costUsd: 1 },
      "evaluator:r2:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    await build(backend, makeContract({ budgets: "budgets: { max_cost_usd: 5, max_rounds: 1 }" }));
    const cached = new FakeBackend({ "evaluator:r2:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }) });
    const original = cached.run.bind(cached);
    cached.run = async (req) => {
      const r = await original(req);
      return { ...r, usage: { ...r.usage, cacheReadTokens: 7, cacheWriteTokens: 3 } };
    };
    await evaluateRun({ repoDir: repo, runId: "run1", backend: cached, tracer: recordingTracer(), defaultModel: "m" });
    expect(cached.request("evaluator:r2:s1").maxBudgetUsd).toBeCloseTo(2, 9);
    const summary = JSON.parse(await readFile(join(runDir(), "summary.json"), "utf8")) as RunSummary;
    expect(summary.costByRole.evaluator.cacheTokens).toBe(10);
    expect(summary.totals.cacheTokens).toBe(10);
  });
});

describe("interrupts", () => {
  it("an abort during a worker session stops the run cleanly: no merge, no evaluator, worktrees removed, status interrupted", async () => {
    const controller = new AbortController();
    let sawSignal: AbortSignal | undefined;
    const backend = new FakeBackend({
      "worker:parser:r1:s1": {
        ...ok("src/parser.txt"),
        before: (req) => {
          sawSignal = req.signal;
          controller.abort();
        },
      },
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    const tracer = recordingTracer();
    const lines: string[] = [];
    const summary = await runBuild({ repoDir: repo, contract: makeContract(), backend, tracer, defaultModel: "m", runId: "run1", parallel: 1, signal: controller.signal, log: (l) => lines.push(l) });
    expect(sawSignal).toBe(controller.signal);
    expect(summary).toMatchObject({ status: "failed", stopReason: "interrupted" });
    expect(backend.keys()).toEqual(["worker:parser:r1:s1"]);
    expect(git("rev-parse", summary.integrationBranch)).toBe(summary.baseCommit);
    expect(worktreeCount()).toBe(1);
    expect(existsSync(summary.workDir ?? "")).toBe(false);
    expect(tracer.spans.every((s) => s.ended)).toBe(true);
    expect(tracer.spans[0]?.attributes["error.type"]).toBe("interrupted");
    expect(JSON.parse(await readFile(join(runDir(), "summary.json"), "utf8"))).toMatchObject({ status: "failed", stopReason: "interrupted" });
    expect(lines.some((l) => l.includes("interrupted: running sessions and checks were stopped"))).toBe(true);
  });

  it("an abort during the checks stops before the evaluator, and the aborted check is not recorded as a verdict", async () => {
    const controller = new AbortController();
    const slowStarted = join(await mkdtemp(join(tmpdir(), "longrun-slow-")), "started");
    const backend = new FakeBackend({
      "worker:parser:r1:s1": ok("src/parser.txt"),
      "evaluator:r1:s1": verdicts({ slow: "pass", never: "pass" }),
    });
    const contract = parseContract(`
version: 1
goal: g
status: approved
deliverables:
  - { id: parser, description: d, owner: parser }
checks:
  - { id: slow, description: s, run: "touch ${JSON.stringify(slowStarted).slice(1, -1)}; sleep 20", deliverables: [parser] }
  - { id: never, description: n, run: "true", deliverables: [parser] }
workers:
  - { id: parser, role: p, owns: ["src/parser.txt"], brief: b }
`);
    // Abort once the slow check has really started, not after a fixed delay that a busy machine can outrun.
    let abortedAt = 0;
    const poll = setInterval(() => {
      if (existsSync(slowStarted)) {
        clearInterval(poll);
        abortedAt = Date.now();
        controller.abort();
      }
    }, 20);
    let summary: RunSummary;
    try {
      ({ summary } = await build(backend, contract, { signal: controller.signal }));
    } finally {
      clearInterval(poll);
    }
    expect(backend.keys()).toEqual(["worker:parser:r1:s1"]);
    expect(abortedAt).toBeGreaterThan(0);
    expect(Date.now() - abortedAt).toBeLessThan(10_000);
    expect(summary).toMatchObject({ status: "failed", stopReason: "interrupted" });
    expect(summary.rounds[0]?.checks.map((c) => c.checkId)).toEqual(["slow"]);
    expect(summary.rounds[0]?.verdicts).toEqual([]);
    expect(worktreeCount()).toBe(1);
  }, 60_000);

  it("an interrupted merge throws without recording a result", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": ok("src/parser.txt"),
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    await build(backend, makeContract());
    const controller = new AbortController();
    controller.abort();
    await expect(mergeRun({ repoDir: repo, runId: "run1", signal: controller.signal })).rejects.toThrow(/merge interrupted: its final checks did not all run, so longrun\/run1\/result was not created/);
    expect(JSON.parse(await readFile(join(runDir(), "summary.json"), "utf8"))).toMatchObject({ status: "passed" });
    expect(worktreeCount()).toBe(1);
  });

  it("an abort before the run starts runs no session", async () => {
    const controller = new AbortController();
    controller.abort();
    const backend = new FakeBackend({});
    const { summary } = await build(backend, makeContract(), { signal: controller.signal });
    expect(summary.stopReason).toBe("interrupted");
    expect(backend.keys()).toEqual([]);
  });
});

describe("budgets, conflicts and worker commands", () => {
  const dfContract = () =>
    parseContract(`
version: 1
goal: g
status: approved
deliverables:
  - { id: a, description: d, owner: a }
  - { id: b, description: d, owner: b }
checks:
  - { id: c, description: d, run: "true", deliverables: [a, b] }
workers:
  - { id: a, role: r, owns: ["p/**"], brief: b }
  - { id: b, role: r, owns: ["p"], brief: b }
budgets: { max_rounds: 2, max_sessions_per_worker: 1 }
`);

  it("a merge conflict is a failing item routed back to its worker, which retries on the new integration head", async () => {
    const backend = new FakeBackend({
      "worker:a:r1:s1": { writes: { "p/x.txt": "dir\n" } },
      "worker:b:r1:s1": { writes: { p: "file\n" } },
      "evaluator:r1:s1": verdicts({ c: "pass" }),
      "worker:b:r2:s1": {
        before: (req) => {
          // The retry starts from the integration head that holds a's work.
          expect(existsSync(join(req.cwd, "p", "x.txt"))).toBe(true);
        },
      },
      "evaluator:r2:s1": verdicts({ c: "pass" }),
    });
    const { summary, lines } = await build(backend, dfContract());
    const [r1, r2] = summary.rounds;
    expect(r1?.mergeOrder).toEqual(["a"]);
    expect(r1?.mergeConflicts).toMatchObject([{ workerId: "b", paths: [expect.stringMatching(/^p~/)] }]);
    expect(r1?.passed).toBe(false);
    expect(lines.some((l) => l.includes("could not merge b") && l.includes("goes back to it next round"))).toBe(true);
    expect(backend.keys()).toContain("worker:b:r2:s1");
    expect(backend.keys()).not.toContain("worker:a:r2:s1");
    const prompt = backend.request("worker:b:r2:s1").prompt;
    expect(prompt).toContain("merge-conflict");
    expect(prompt).toMatch(/Conflicting paths: p~/);
    expect(r2?.mergeConflicts).toBeUndefined();
    // Round 2 has no conflict, and its checks and evaluator decide.
    expect(summary.stopReason).toBe("all_checks_passed");
  });

  it("caps every session's and check's timeout at the wall clock left, and stops with budget_wall_clock when none is left", async () => {
    let t = 0;
    const backend = new FakeBackend({
      "worker:parser:r1:s1": { ...ok("src/parser.txt"), before: () => void (t += 50_000) },
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "fail", "cli-ok": "pass" }),
      "worker:parser:r2:s1": { ...ok("src/parser.txt"), before: () => void (t += 20_000) },
    });
    const c = makeContract({ budgets: "budgets: { max_rounds: 3, max_sessions_per_worker: 1, max_wall_minutes: 1 }", cliDependsOnParser: true });
    const { summary } = await build(backend, c, { now: () => t });
    // parser started with the whole minute; cli started 50 s in, with 10 s left.
    expect(backend.request("worker:parser:r1:s1").timeoutMs).toBe(60_000);
    expect(backend.request("worker:cli:r1:s1").timeoutMs).toBe(10_000);
    expect(backend.request("evaluator:r1:s1").timeoutMs).toBe(10_000);
    expect(summary).toMatchObject({ status: "budget_exhausted", stopReason: "budget_wall_clock" });
  });

  it("a computed spend cap of 0 starts no session and stops with budget_cost", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": ok("src/parser.txt"),
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    // The planner already spent the whole budget, so the very first worker cap is 0.
    const { summary } = await build(backend, makeContract({ budgets: "budgets: { max_rounds: 1, max_cost_usd: 1 }" }), {
      planner: { costUsd: 1, inputTokens: 0, outputTokens: 0, durationMs: 0, sessions: 1 },
    });
    expect(summary).toMatchObject({ status: "budget_exhausted", stopReason: "budget_cost" });
    expect(backend.keys()).toEqual([]);
  });

  it("gives every worker the contract's worker_commands after its own check commands", async () => {
    const backend = new FakeBackend({
      "worker:parser:r1:s1": ok("src/parser.txt"),
      "worker:cli:r1:s1": ok("src/cli.txt"),
      "evaluator:r1:s1": verdicts({ "parser-ok": "pass", "cli-ok": "pass" }),
    });
    await build(backend, makeContract({ budgets: "budgets: { max_rounds: 1 }", extra: 'worker_commands: ["npm install", "grep -q ok src/parser.txt"]' }));
    expect(backend.request("worker:parser:r1:s1").allowedCommands).toEqual(["grep -q ok src/parser.txt", "npm install"]);
    expect(backend.request("worker:cli:r1:s1").allowedCommands).toEqual(["grep -q ok src/cli.txt", "npm install", "grep -q ok src/parser.txt"]);
    expect(backend.request("worker:cli:r1:s1").prompt).toContain("npm install");
    expect(backend.request("evaluator:r1:s1").allowedCommands).not.toContain("npm install");
  });
});

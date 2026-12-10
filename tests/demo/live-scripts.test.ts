// The live scripts spend money, so they must refuse to start without credentials, and their wiring must work.
// These tests use a fake `claude` executable: no model is called.
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
}

async function runScript(script: string, args: string[], env: Record<string, string>): Promise<Outcome> {
  // Only what the test passes in: no real key and no real login can leak in from the machine running it.
  const base: Record<string, string> = { PATH: emptyBin, HOME: env["HOME"] ?? "/nonexistent" };
  return execFileAsync(process.execPath, [join(root, "scripts", script), ...args], { env: { ...base, ...env }, cwd: root, timeout: 120_000 }).then(
    (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
    (err: { code?: number; stdout?: string; stderr?: string }) => ({ code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" }),
  );
}

let tmp: string;
let emptyBin = "";
let fakeBin: string;
let argvLog: string;
let authFailFlag: string;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "demo-live-test-"));
  fakeBin = join(tmp, "bin");
  argvLog = join(tmp, "argv.log");
  // The cli backend passes the fake a filtered environment, so the failure switch is a file.
  authFailFlag = join(tmp, "auth-fail.flag");
  await mkdir(fakeBin);
  emptyBin = join(tmp, "empty-bin");
  await mkdir(emptyBin);
  // Logs its arguments, then prints a stream-json result like `claude -p` does. It writes no files.
  await writeFile(
    join(fakeBin, "claude"),
    `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("0.0.0-fake"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (fs.existsSync(${JSON.stringify(authFailFlag)})) { console.error("Invalid API key. Please run /login"); process.exit(1); }
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "I did nothing.", total_cost_usd: 0.25, num_turns: 2, duration_ms: 1500, session_id: "fake", usage: { input_tokens: 100, output_tokens: 20 } }));
});
`,
  );
  await chmod(join(fakeBin, "claude"), 0o755);
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("refusing to start without credentials", () => {
  for (const script of ["proof-run.ts", "solo-run.ts"]) {
    it(`${script} refuses with the sdk backend and no ANTHROPIC_API_KEY`, async () => {
      const r = await runScript(script, ["--backend", "sdk", "--out", join(tmp, "refused")], { HOME: tmp });
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/Refusing to start/);
      expect(r.stderr).toMatch(/ANTHROPIC_API_KEY/);
    });

    it(`${script} refuses with the cli backend when claude is not installed and there is no key`, async () => {
      const r = await runScript(script, ["--backend", "cli", "--out", join(tmp, "refused")], { HOME: tmp });
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/Refusing to start/);
      expect(r.stderr).toMatch(/claude command was not found/);
    });

    it(`${script} refuses with the cli backend when claude exists but there is no key and no login`, async () => {
      const r = await runScript(script, ["--backend", "cli", "--out", join(tmp, "refused")], { HOME: tmp, PATH: `${fakeBin}:${process.env["PATH"] ?? ""}` });
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/no Claude login/i);
    });
  }

  it("rejects bad numbers before doing anything", async () => {
    const r = await runScript("proof-run.ts", ["--runs", "0"], {});
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/--runs/);
  });
});

describe("with a fake claude on the path", () => {
  it("solo-run passes the spend cap, records what the backend reported and scores the untouched repo", async () => {
    const out = join(tmp, "solo-out");
    const r = await runScript("solo-run.ts", ["--runs", "1", "--backend", "cli", "--out", out, "--max-budget-usd", "1.5"], {
      HOME: tmp,
      ANTHROPIC_API_KEY: "test-key-not-real",
      PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
    });
    expect(r.code, r.stderr).toBe(0);
    const results = JSON.parse(await readFile(join(out, "solo-results.json"), "utf8")) as {
      kind: string;
      maxTurns: number;
      systemPrompt: string;
      allowedCommands: string[];
      runs: { costUsd: number; durationMs: number; numTurns: number; acceptance: { passed: number; failed: number; total: number } }[];
    };
    expect(results.kind).toBe("solo");
    expect(results.maxTurns).toBe(60);
    expect(results.systemPrompt).toBe("Build this goal in this repo, with tests.");
    expect(results.allowedCommands).toContain("node --test");
    expect(results.runs).toHaveLength(1);
    expect(results.runs[0]).toMatchObject({ costUsd: 0.25, durationMs: 1500, numTurns: 2 });
    expect(results.runs[0]?.acceptance.passed).toBe(0);
    expect(results.runs[0]?.acceptance.total).toBeGreaterThanOrEqual(25);

    const argv = (await readFile(argvLog, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as string[]);
    // The first call is the auth preflight: one turn, a small cap, then the real session.
    const preflightCall = argv[0] ?? [];
    expect(preflightCall[preflightCall.indexOf("--max-turns") + 1]).toBe("1");
    expect(preflightCall[preflightCall.indexOf("--max-budget-usd") + 1]).toBe("0.05");
    expect(argv).toHaveLength(2);
    const call = argv[1] ?? [];
    expect(call).toContain("--max-budget-usd");
    expect(call[call.indexOf("--max-budget-usd") + 1]).toBe("1.5");
    expect(call[call.indexOf("--max-turns") + 1]).toBe("60");
    expect(call[call.indexOf("--model") + 1]).toBe("claude-sonnet-5-5");
  }, 180_000);

  it("solo-run records the preflight cost in its results", async () => {
    const out = join(tmp, "solo-preflight");
    const r = await runScript("solo-run.ts", ["--runs", "1", "--backend", "cli", "--out", out], {
      HOME: tmp,
      ANTHROPIC_API_KEY: "test-key-not-real",
      PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
    });
    expect(r.code, r.stderr).toBe(0);
    const results = JSON.parse(await readFile(join(out, "solo-results.json"), "utf8")) as { preflight: { ok: boolean; costUsd: number | null } };
    expect(results.preflight).toMatchObject({ ok: true, costUsd: 0.25 });
  }, 180_000);

  for (const script of ["proof-run.ts", "solo-run.ts"]) {
    it(`${script} fails once on a bad key and starts no runs`, async () => {
      const out = join(tmp, `auth-${script}`);
      await writeFile(argvLog, "");
      await writeFile(authFailFlag, "");
      const r = await runScript(script, ["--runs", "3", "--backend", "cli", "--out", out], {
        HOME: tmp,
        ANTHROPIC_API_KEY: "bad-key",
        PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
      });
      await rm(authFailFlag, { force: true });
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/Authentication preflight failed/);
      expect(r.stderr).toMatch(/No run was started/);
      expect(r.stderr).not.toMatch(/run 1 of/);
      expect((r.stderr.match(/Authentication preflight failed/g) ?? []).length).toBe(1);
      const calls = (await readFile(argvLog, "utf8")).trim().split("\n").filter(Boolean);
      expect(calls).toHaveLength(1);
      await expect(readFile(join(out, script === "proof-run.ts" ? "results.json" : "solo-results.json"), "utf8")).rejects.toThrow();
    }, 180_000);
  }

  it("proof-run records a failed run instead of crashing when the planner produces no contract", async () => {
    const out = join(tmp, "proof-out");
    await writeFile(argvLog, "");
    const r = await runScript("proof-run.ts", ["--runs", "1", "--backend", "cli", "--out", out, "--max-cost-usd", "2.5"], {
      HOME: tmp,
      ANTHROPIC_API_KEY: "test-key-not-real",
      PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
    });
    expect(r.code).toBe(1);
    const results = JSON.parse(await readFile(join(out, "results.json"), "utf8")) as {
      kind: string;
      note: string;
      runs: { status: string; error: string | null }[];
      summary: { runsCompleted: number };
    };
    expect(results.kind).toBe("harness");
    expect((results as unknown as { preflight: { ok: boolean } }).preflight.ok).toBe(true);
    expect(results.note).toMatch(/anecdotal/i);
    expect(results.runs[0]?.status).toBe("error");
    expect(results.runs[0]?.error).toBeTruthy();
    // The planner's sessions are capped by the run's budget, like every other session.
    const planner = (await readFile(argvLog, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as string[])[1] ?? [];
    expect(planner[planner.indexOf("--max-budget-usd") + 1]).toBe("2.5");
    expect(results.summary.runsCompleted).toBe(0);
  }, 180_000);
});

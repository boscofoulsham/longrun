// Acceptance checks. The commands come from the human-approved contract and run with the system
// shell by design; that is the one place longrun uses a shell. Each check runs in its own process
// group so a timeout or abort kills everything it started, not just the shell.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { Check } from "../contract/schema.ts";
import type { CheckRun } from "./types.ts";

const TAIL_CHARS = 4000;
/** How long to wait for output pipes to close once the shell has exited and its group is killed. */
const CLOSE_GRACE_MS = 1000;

const SECRET_NAMES = new Set(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GH_TOKEN", "GITHUB_TOKEN"]);
const SECRET_SUFFIXES = ["_TOKEN", "_KEY", "_SECRET", "_PASSWORD"];

/** True for environment variable names that must not reach a check. Case-insensitive. */
export function isSecretEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return SECRET_NAMES.has(upper) || SECRET_SUFFIXES.some((s) => upper.endsWith(s));
}

/** process.env minus secrets, plus CI=1. */
export function checkEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !isSecretEnvName(name)) env[name] = value;
  }
  env.CI = "1";
  return env;
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // ESRCH: the group is already gone.
  }
}

/** Runs check.run with the system shell in cwd, kills the process group on timeout. The environment is process.env minus secrets (ANTHROPIC_API_KEY, OPENAI_API_KEY, GH_TOKEN, GITHUB_TOKEN and any name ending in _TOKEN, _KEY, _SECRET or _PASSWORD), plus CI=1. Never rejects. */
export function runCheck(check: Check, cwd: string, opts: { signal?: AbortSignal } = {}): Promise<CheckRun> {
  const started = performance.now();
  const timeoutMs = check.timeout_ms;
  const { signal } = opts;
  return new Promise<CheckRun>((resolvePromise) => {
    let output = "";
    let timedOut = false;
    let aborted = false;
    let exited = false;
    let exitCode: number | null = null;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];

    const append = (chunk: string) => {
      output += chunk;
      // Trim now and then rather than on every chunk.
      if (output.length > TAIL_CHARS * 4) output = output.slice(-TAIL_CHARS);
    };

    const finish = (note?: string) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      signal?.removeEventListener("abort", onAbort);
      if (note) append(`${output.length > 0 && !output.endsWith("\n") ? "\n" : ""}[longrun] ${note}\n`);
      resolvePromise({
        checkId: check.id,
        command: check.run,
        exitCode,
        passed: !timedOut && !aborted && exitCode === 0,
        timedOut,
        durationMs: Math.round(performance.now() - started),
        outputTail: output.slice(-TAIL_CHARS),
      });
    };

    const proc = startShell(check.run, cwd, signal);
    function onAbort(): void {
      if (exited) return;
      aborted = true;
      killGroup(proc instanceof Error ? undefined : proc.pid);
    }
    if (proc instanceof Error) {
      aborted = signal?.aborted ?? false;
      finish(proc.message);
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    proc.stdout?.setEncoding("utf8");
    proc.stderr?.setEncoding("utf8");
    proc.stdout?.on("data", append);
    proc.stderr?.on("data", append);

    const timeout = setTimeout(() => {
      timedOut = true;
      killGroup(proc.pid);
    }, timeoutMs);
    timers.push(timeout);

    const note = () =>
      timedOut ? `timed out after ${timeoutMs} ms; process group killed` : aborted ? "aborted; process group killed" : undefined;

    proc.on("error", (err) => {
      killGroup(proc.pid);
      finish(`check could not run: ${err.message}`);
    });
    proc.on("exit", (code) => {
      clearTimeout(timeout);
      exited = true;
      exitCode = code;
      // Background processes the check left behind belong to its group: kill them too, so they
      // neither outlive the check nor hold its output pipes open.
      killGroup(proc.pid);
      timers.push(
        setTimeout(() => {
          proc.stdout?.destroy();
          proc.stderr?.destroy();
          finish(note());
        }, CLOSE_GRACE_MS),
      );
    });
    proc.on("close", () => finish(note()));
  });
}

/** Spawns the shell in its own process group, or returns why it was not started. */
function startShell(command: string, cwd: string, signal: AbortSignal | undefined): ChildProcess | Error {
  if (signal?.aborted) return new Error("check not run: aborted before it started");
  try {
    return spawn(command, {
      shell: true,
      cwd,
      detached: true,
      env: checkEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    return new Error(`check could not start: ${(err as Error).message}`);
  }
}

export async function runChecks(checks: Check[], cwd: string, opts: { signal?: AbortSignal } = {}): Promise<CheckRun[]> {
  const runs: CheckRun[] = [];
  for (const check of checks) runs.push(await runCheck(check, cwd, opts));
  return runs;
}

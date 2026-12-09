// Acceptance checks. The commands come from the human-approved contract and run with the system
// shell by design; that is the one place longrun uses a shell. Each check runs in its own process
// group so a timeout or abort kills everything it started, not just the shell. A process that leaves
// the group (setsid) escapes that kill; only a container or cgroup stops it (DESIGN.md section 6).
// Checks run code the workers wrote, and their output goes into run files and agent prompts, so they
// get an allowlisted environment and their output is scrubbed of anything shaped like a credential.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { Check } from "../contract/schema.ts";
import type { CheckRun } from "./types.ts";
import { scrubSecrets } from "../backends/tools.ts";

const TAIL_CHARS = 4000;
/** How long to wait for output pipes to close once the shell has exited and its group is killed. */
const CLOSE_GRACE_MS = 1000;

// Passed to every check: what a shell and common toolchains need, plus network plumbing (the same
// pass-through list agents get, see backends/tools.ts). Nothing else unless the contract names it in
// check_env. SSH_AUTH_SOCK in particular is absent, so check code cannot push over SSH with the
// user's agent unless the contract says so.
const CHECK_ENV_ALLOWLIST = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "TMPDIR",
  "TZ",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
]);

/** Values shorter than this are not redacted from output: they would match ordinary words. */
const MIN_REDACTED_VALUE = 8;

/**
 * The environment of a check: the allowlist above and LC_* from `base`, the variables `extra` names
 * (the contract's check_env, passed as they are), and CI=1. Nothing else.
 */
export function checkEnv(base: NodeJS.ProcessEnv = process.env, extra: readonly string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (CHECK_ENV_ALLOWLIST.has(name) || name.startsWith("LC_") || extra.includes(name)) env[name] = value;
  }
  env.CI = "1";
  return env;
}

/**
 * Check output as it may be stored and shown to agents: anything shaped like a credential is replaced
 * (scrubSecrets), and so is the value of every variable the contract passed in with check_env, since
 * check output goes into summary.json, the evaluator's prompt and the workers' feedback.
 */
export function scrubCheckOutput(text: string, env: NodeJS.ProcessEnv, extra: readonly string[]): string {
  let out = text;
  for (const name of extra) {
    const value = env[name];
    if (value !== undefined && value.length >= MIN_REDACTED_VALUE) out = out.split(value).join(`[redacted ${name}]`);
  }
  return scrubSecrets(out);
}

export interface RunCheckOptions {
  signal?: AbortSignal;
  /** Extra environment variable names to pass through (the contract's check_env). */
  env?: readonly string[];
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // ESRCH: the group is already gone.
  }
}

/** Runs check.run with the system shell in cwd, kills the process group on timeout. The environment is checkEnv (an allowlist, the contract's check_env and CI=1) and the output tail is scrubbed (scrubCheckOutput). Never rejects. */
export function runCheck(check: Check, cwd: string, opts: RunCheckOptions = {}): Promise<CheckRun> {
  const started = performance.now();
  const timeoutMs = check.timeout_ms;
  const { signal } = opts;
  const extra = opts.env ?? [];
  const env = checkEnv(process.env, extra);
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
        // Scrubbed before trimming, so a value cut in half at the start of the tail is still caught.
        outputTail: scrubCheckOutput(output, env, extra).slice(-TAIL_CHARS),
      });
    };

    const proc = startShell(check.run, cwd, env, signal);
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
function startShell(command: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal | undefined): ChildProcess | Error {
  if (signal?.aborted) return new Error("check not run: aborted before it started");
  try {
    return spawn(command, {
      shell: true,
      cwd,
      detached: true,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    return new Error(`check could not start: ${(err as Error).message}`);
  }
}

export async function runChecks(checks: Check[], cwd: string, opts: RunCheckOptions = {}): Promise<CheckRun[]> {
  const runs: CheckRun[] = [];
  for (const check of checks) runs.push(await runCheck(check, cwd, opts));
  return runs;
}

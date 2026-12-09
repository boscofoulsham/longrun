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
import { trackGroup, untrackGroup } from "./children.ts";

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
 * Output is scrubbed while it streams, a chunk at a time, keeping at least this much unscrubbed text back
 * (or the longest check_env value, if longer) so that a credential split across two chunks is still seen
 * whole. Credential patterns longer than this can still be cut: best effort.
 */
const SECRET_CARRY_CHARS = 512;

/**
 * The environment of a check: the allowlist above and LC_* from `base`, the variables `extra` names
 * (the contract's check_env, passed as they are), and CI=1. Nothing else.
 */
function checkEnv(base: NodeJS.ProcessEnv = process.env, extra: readonly string[] = []): NodeJS.ProcessEnv {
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
function scrubCheckOutput(text: string, env: NodeJS.ProcessEnv, extra: readonly string[]): string {
  let out = text;
  for (const name of extra) {
    const value = env[name];
    if (value !== undefined && value.length >= MIN_REDACTED_VALUE) out = out.split(value).join(`[redacted ${name}]`);
  }
  return scrubSecrets(out);
}

/** Characters that never occur inside a credential pattern: a cut there splits nothing scrubSecrets would match. */
const BOUNDARY = /[^A-Za-z0-9_.~+/=:-]/g;

/**
 * Scrubs check output as it streams (best effort). Text is held back until at least `carry` characters
 * follow it, then scrubbed up to a cut point where scrubbing the two halves apart gives the same result
 * as scrubbing them together, so no credential or check_env value straddling the cut is missed. Only the
 * scrubbed tail is kept. Encodings are not caught: a value printed in base64 or reversed passes.
 */
class StreamingScrubber {
  readonly #scrub: (text: string) => string;
  readonly #carry: number;
  #pending = "";
  #done = "";

  constructor(scrub: (text: string) => string, carry: number) {
    this.#scrub = scrub;
    this.#carry = carry;
  }

  push(chunk: string): void {
    this.#pending += chunk;
    if (this.#pending.length < this.#carry * 2) return;
    const cut = this.#safeCut();
    if (cut <= 0) return;
    this.#done += this.#scrub(this.#pending.slice(0, cut));
    this.#pending = this.#pending.slice(cut);
    if (this.#done.length > TAIL_CHARS * 4) this.#done = this.#done.slice(-TAIL_CHARS);
  }

  /** Everything, scrubbed, then trimmed to the tail. */
  finish(note: string): string {
    return `${this.#done}${this.#scrub(this.#pending)}${note}`.slice(-TAIL_CHARS);
  }

  /**
   * A cut at least `carry` characters before the end that splits no match; 0 if none is found yet. Only
   * a match that crosses the cut matters, and one no longer than the carry lies within `carry` characters
   * of it, so each candidate is tested on that window alone.
   */
  #safeCut(): number {
    const text = this.#pending;
    const limit = text.length - this.#carry;
    const candidates = [limit];
    for (const m of text.slice(Math.max(0, limit - this.#carry), limit).matchAll(BOUNDARY)) candidates.push(Math.max(0, limit - this.#carry) + m.index + 1);
    // Latest first; a few tries, then wait for more output (bounded below).
    const tries = [limit, ...candidates.slice(1).reverse()].slice(0, 16);
    for (const cut of tries) {
      const from = Math.max(0, cut - this.#carry);
      const window = text.slice(from, cut + this.#carry);
      const k = cut - from;
      if (this.#scrub(window.slice(0, k)) + this.#scrub(window.slice(k)) === this.#scrub(window)) return cut;
    }
    // Nothing safe within reach: hold on, unless the held text has grown far past the carry.
    return text.length > this.#carry * 8 ? limit : 0;
  }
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
  const longestValue = Math.max(0, ...extra.map((name) => env[name]?.length ?? 0));
  const scrubber = new StreamingScrubber((text) => scrubCheckOutput(text, env, extra), Math.max(SECRET_CARRY_CHARS, longestValue));
  return new Promise<CheckRun>((resolvePromise) => {
    let timedOut = false;
    let aborted = false;
    let exited = false;
    let exitCode: number | null = null;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];

    let lastChar = "";
    const append = (chunk: string) => {
      if (chunk.length > 0) lastChar = chunk.slice(-1);
      scrubber.push(chunk);
    };

    const finish = (note?: string) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      signal?.removeEventListener("abort", onAbort);
      if (!(proc instanceof Error) && proc.pid !== undefined) untrackGroup(proc.pid);
      resolvePromise({
        checkId: check.id,
        command: check.run,
        exitCode,
        passed: !timedOut && !aborted && exitCode === 0,
        timedOut,
        durationMs: Math.round(performance.now() - started),
        // Scrubbed as it streamed and before any trimming (StreamingScrubber); the note is the harness's own.
        outputTail: scrubber.finish(note ? `${lastChar !== "" && lastChar !== "\n" ? "\n" : ""}[longrun] ${note}\n` : ""),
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
    // Killed if longrun exits while the check runs (children.ts).
    if (proc.pid !== undefined) trackGroup(proc.pid);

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

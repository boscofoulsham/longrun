// Running a lab's CLI safely: a small environment, its own process group, bounded output, no secrets on disk.
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, type WriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { startedAt } from "../store/log.ts";
import type { FailureKind, Usage } from "../types.ts";

export interface SpawnSpec {
  argv: string[];
  cwd: string;
  stdin?: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  logFile?: string;
  /** Where to note the process while it runs, so that a later resume can stop it. Default: beside the log. */
  pidFile?: string;
  onLine?: (line: string) => void;
}
export interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  spawnError?: string;
}

const CAP = 32 * 1024 * 1024;
const GRACE_MS = 2_000; // between SIGTERM and SIGKILL
const DRAIN_MS = 1_000; // for pipes still held open after the child has gone

const live = new Set<number>();
let hooked = false;

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // the group has already gone
  }
}
function killAll(): void {
  for (const pid of live) killGroup(pid, "SIGKILL");
}

/** Notes a session's process on disk, so a resume can stop it if longrun is killed and the session is not. */
async function notePid(file: string | undefined, pid: number): Promise<string | null> {
  if (!file) return null;
  const start = await startedAt(pid);
  if (start === null || !live.has(pid)) return null;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ pid, start }));
    return file;
  } catch {
    return null;
  }
}

/** Stops sessions that outlived the longrun that started them. Returns how many. */
export async function stopOrphans(logDir: string): Promise<number> {
  let names: string[];
  try {
    names = readdirSync(logDir).filter((n) => n.endsWith(".pid"));
  } catch {
    return 0;
  }
  let stopped = 0;
  for (const name of names) {
    try {
      const { pid, start } = JSON.parse(readFileSync(join(logDir, name), "utf8")) as { pid: number; start: string };
      // The start time shows it is the same process and not a newer one with the same number.
      if (!live.has(pid) && (await startedAt(pid)) === start) {
        killGroup(pid, "SIGKILL");
        stopped++;
      }
    } catch {
      // half written: the process it was for is unknown
    }
    rmSync(join(logDir, name), { force: true });
  }
  return stopped;
}

/** Children are detached, so nothing else would stop them when longrun itself is stopped. */
function hookExit(): void {
  if (hooked) return;
  hooked = true;
  process.on("exit", killAll);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const onSignal = (): void => {
      // Someone else is handling it (and will abort cleanly): stay out of the way.
      if (process.listenerCount(sig) > 0) {
        process.once(sig, onSignal);
        return;
      }
      killAll();
      process.kill(process.pid, sig);
    };
    process.once(sig, onSignal);
  }
}

/** Keeps the newest output: the lines that carry the result and the error come last. */
class Tail {
  private chunks: string[] = [];
  private size = 0;
  push(chunk: string): void {
    this.chunks.push(chunk.length > CAP ? chunk.slice(-CAP) : chunk);
    this.size += Math.min(chunk.length, CAP);
    while (this.size > CAP && this.chunks.length > 1) this.size -= this.chunks.shift()!.length;
  }
  text(): string {
    return this.chunks.join("");
  }
}

/** Splits a stream into lines, so a secret cut in two by a chunk boundary is still whole when scrubbed. */
class Lines {
  private rest: string[] = [];
  private size = 0;
  private readonly emit: (line: string) => void;
  constructor(emit: (line: string) => void) {
    this.emit = emit;
  }
  push(chunk: string): void {
    let start = 0;
    for (let nl = chunk.indexOf("\n"); nl >= 0; nl = chunk.indexOf("\n", start)) {
      this.rest.push(chunk.slice(start, nl));
      this.flush();
      start = nl + 1;
    }
    const left = chunk.slice(start);
    if (!left) return;
    this.rest.push(left);
    this.size += left.length;
    if (this.size > CAP) this.flush();
  }
  end(): void {
    if (this.rest.length) this.flush();
  }
  private flush(): void {
    const line = this.rest.join("");
    this.rest = [];
    this.size = 0;
    this.emit(line);
  }
}

function openLog(file: string | undefined): WriteStream | undefined {
  if (!file) return undefined;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const stream = createWriteStream(file, { mode: 0o600 });
    stream.on("error", () => {}); // a full disk must not lose the session itself
    return stream;
  } catch {
    return undefined;
  }
}

export function runProcess(spec: SpawnSpec): Promise<SpawnResult> {
  const started = Date.now();
  const out = new Tail();
  const err = new Tail();
  const done = (code: number | null, timedOut: boolean, aborted: boolean, spawnError?: string): SpawnResult => ({
    code,
    stdout: out.text(),
    stderr: err.text(),
    timedOut,
    aborted,
    durationMs: Date.now() - started,
    ...(spawnError === undefined ? {} : { spawnError }),
  });
  if (spec.signal?.aborted) return Promise.resolve(done(null, false, true));

  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      const [bin = "", ...args] = spec.argv;
      child = spawn(bin, args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      resolve(done(null, false, false, (e as Error).message));
      return;
    }
    const pid = child.pid;
    if (pid !== undefined) {
      hookExit();
      live.add(pid);
    }
    const noted = pid === undefined ? Promise.resolve(null) : notePid(spec.pidFile ?? (spec.logFile && `${spec.logFile}.pid`), pid);

    const log = openLog(spec.logFile);
    const secrets = secretValues(spec.env);
    let logged = 0;
    let inKey = false;
    const toLog = (line: string): void => {
      if (!log || logged > CAP) return;
      // A private key spans lines, so the per-line rules cannot see it whole.
      if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line)) inKey = !/-----END [A-Z ]*PRIVATE KEY-----/.test(line);
      else if (inKey) {
        inKey = !/-----END [A-Z ]*PRIVATE KEY-----/.test(line);
        return;
      }
      const safe = redact(scrubSecrets(line), secrets) + "\n";
      logged += safe.length;
      log.write(safe);
    };
    const outLines = new Lines((line) => {
      toLog(line);
      try {
        spec.onLine?.(line);
      } catch {
        // a parser slip must not take the whole run down
      }
    });
    const errLines = new Lines(toLog);
    child.stdout!.setEncoding("utf8").on("data", (c: string) => {
      out.push(c);
      outLines.push(c);
    });
    child.stderr!.setEncoding("utf8").on("data", (c: string) => {
      err.push(c);
      errLines.push(c);
    });
    child.stdin!.on("error", () => {}); // a CLI may exit without reading the prompt
    child.stdin!.end(spec.stdin ?? "");

    let timedOut = false;
    let aborted = false;
    let settled = false;
    let spawnError: string | undefined;
    let hard: NodeJS.Timeout | undefined;
    let drain: NodeJS.Timeout | undefined;
    const stop = (): void => {
      if (pid === undefined || hard) return;
      killGroup(pid, "SIGTERM");
      hard = setTimeout(() => killGroup(pid, "SIGKILL"), GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, spec.timeoutMs);
    const onAbort = (): void => {
      aborted = true;
      stop();
    };
    spec.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hard);
      clearTimeout(drain);
      spec.signal?.removeEventListener("abort", onAbort);
      if (pid !== undefined) {
        killGroup(pid, "SIGKILL"); // anything left in the background ends with the session
        live.delete(pid);
        void noted.then((file) => { if (file) rmSync(file, { force: true }); });
      }
      outLines.end();
      errLines.end();
      const result = done(code, timedOut, aborted, spawnError);
      if (log) log.end(() => resolve(result));
      else resolve(result);
      log?.once("error", () => resolve(result));
    };
    child.on("error", (e) => {
      spawnError = e.message;
      if (pid === undefined) finish(null);
    });
    child.on("exit", (code) => {
      // A grandchild holding the pipes open would otherwise keep "close" from ever firing.
      drain = setTimeout(() => {
        if (pid !== undefined) killGroup(pid, "SIGKILL");
        child.stdout!.destroy();
        child.stderr!.destroy();
        finish(code);
      }, DRAIN_MS);
    });
    child.on("close", (code) => finish(code));
  });
}

const PASS = new Set(
  [
    "PATH HOME USER SHELL LANG TERM TMPDIR TZ",
    "HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY http_proxy https_proxy no_proxy all_proxy",
    "SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS REQUESTS_CA_BUNDLE CURL_CA_BUNDLE GIT_SSL_CAINFO PIP_CERT",
  ].join(" ").split(" "),
);

/** An allowlist, so a token nobody thought about cannot reach a session. */
export function baseEnv(extraNames: string[] = []): Record<string, string> {
  const extra = new Set(extraNames);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && (PASS.has(name) || extra.has(name) || name.startsWith("LC_"))) env[name] = value;
  }
  return env;
}

const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)S?$/i;
function secretValues(env: Record<string, string | undefined>): string[] {
  return Object.entries(env).flatMap(([k, v]) => (SECRET_NAME.test(k) && v && v.length >= 8 ? [v] : []));
}
function redact(text: string, values: string[]): string {
  return values.reduce((t, v) => t.split(v).join("[redacted]"), text);
}

const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted]"],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "[redacted]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, "[redacted]"],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, "[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, "$1[redacted]"],
  [/(:\/\/[^\s/:@"']{1,100}:)[^\s/@"']{1,200}@/g, "$1[redacted]@"],
  // The digit is required so that ordinary code such as `password: passwordField` survives.
  [/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)\\?["']?\s{0,3}[:=]\s{0,3}\\?["']?)(?=[A-Za-z_+/.=-]{0,200}\d)[A-Za-z0-9_+/.=-]{12,}/gi, "$1[redacted]"],
];

/** Removes known secret shapes, and the exact values of secrets longrun itself can see. */
export function scrubSecrets(text: string): string {
  const shaped = PATTERNS.reduce((t, [re, to]) => t.replace(re, to), text);
  return redact(shaped, secretValues(process.env));
}

export function noUsage(): Usage {
  return { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: null, known: false };
}

// Order matters: a busy server often says "rate limit", and that must not rest a whole lab.
const RULES: [FailureKind, RegExp][] = [
  ["transient", /temporarily limiting requests|not your usage limit|at capacity/i],
  [
    "limit",
    /usage limit|(hit|reached) your [\w ]{0,20}limit|(session|weekly|daily|monthly|spend) limit|quota exceeded|daily quota|QUOTA_EXHAUSTED|PerDay|limit: 0\b|quota will reset after \d+h/i,
  ],
  [
    "auth",
    /not logged in|not signed in|please (log|sign) ?in|run \/login|unauthori[sz]ed|\b401\b|invalid (x-)?api[ _-]?key|API key not valid|authentication[_ ](error|failed)|credit balance is too low|credits_required|set an auth method/i,
  ],
  [
    "transient",
    /rate.?limit|\b(429|500|502|503|529)\b|overloaded|too many requests|capacity|RESOURCE_EXHAUSTED|service unavailable|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|fetch failed|network error|stream (disconnected|closed)|connection (reset|error|closed)/i,
  ],
];

export function classifyFailure(text: string): { kind: FailureKind } {
  return { kind: RULES.find(([, re]) => re.test(text))?.[0] ?? "error" };
}

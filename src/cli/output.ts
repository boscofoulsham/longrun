// Terminal output: elapsed-time progress lines, optional colour, and a sanitiser for untrusted text.

/** Everything the commands touch in the outside world, so tests can drive them without a terminal. */
export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** True when stdout is a terminal: gates colour. */
  stdoutIsTTY: boolean;
  /** True when stdin is a terminal: gates the approval prompt. */
  stdinIsTTY: boolean;
  env: Record<string, string | undefined>;
  cwd: string;
  now: () => number;
  /** Asks a yes/no question. Only called when stdinIsTTY is true. */
  confirm: (question: string) => Promise<boolean>;
}

/** Removes control characters (including escape sequences) so agent or repo text cannot drive the terminal. */
export function sanitise(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

export function oneLine(text: string, max = 120): string {
  const flat = sanitise(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m < 60 ? `${m}m ${s}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function formatCost(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

export type Style = "bold" | "dim" | "green" | "red" | "yellow";
const CODES: Record<Style, [number, number]> = { bold: [1, 22], dim: [2, 22], green: [32, 39], red: [31, 39], yellow: [33, 39] };

export function colourEnabled(io: Pick<Io, "stdoutIsTTY" | "env">): boolean {
  const noColor = io.env["NO_COLOR"];
  return io.stdoutIsTTY && (noColor === undefined || noColor === "");
}

export class Output {
  private readonly io: Io;
  private readonly colour: boolean;
  private readonly startedAt: number;

  constructor(io: Io) {
    this.io = io;
    this.colour = colourEnabled(io);
    this.startedAt = io.now();
  }

  style(style: Style, text: string): string {
    if (!this.colour) return text;
    const [open, close] = CODES[style];
    return `\u001b[${open}m${text}\u001b[${close}m`;
  }

  line(text = ""): void {
    this.io.stdout(`${text}\n`);
  }

  /** One progress line prefixed with the time since this Output was created, e.g. "[02:14] ...". */
  progress(text: string): void {
    // The orchestrator stamps its own lines with a wall-clock time; the elapsed prefix replaces it.
    const body = sanitise(text).replace(/^\d{2}:\d{2}:\d{2} /, "");
    this.io.stdout(`${this.style("dim", `[${formatElapsed(this.io.now() - this.startedAt)}]`)} ${body}\n`);
  }

  warn(text: string): void {
    this.io.stderr(`${this.style("yellow", "warning:")} ${text}\n`);
  }

  /** One clear line plus a hint. Stack traces only with LONGRUN_DEBUG=1 (handled by the caller). */
  error(message: string, hint?: string, details: string[] = []): void {
    this.io.stderr(`${this.style("red", "error:")} ${message}\n`);
    for (const d of details) this.io.stderr(`  ${d}\n`);
    if (hint) this.io.stderr(`${this.style("dim", "hint:")} ${hint}\n`);
  }

  pass(text: string): string {
    return this.style("green", text);
  }

  fail(text: string): string {
    return this.style("red", text);
  }
}

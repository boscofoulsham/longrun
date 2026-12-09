// Argument parsing shared by every command: one spec per command drives parsing and the help text.
import { parseArgs } from "node:util";

/** A user-facing failure: one clear line plus an optional hint. exitCode 2 means a usage mistake. */
export class CliError extends Error {
  readonly hint: string | undefined;
  readonly exitCode: number;
  readonly details: string[];
  constructor(message: string, opts: { hint?: string; exitCode?: number; details?: string[] } = {}) {
    super(message);
    this.name = "CliError";
    this.hint = opts.hint;
    this.exitCode = opts.exitCode ?? 1;
    this.details = opts.details ?? [];
  }
}

export interface OptionSpec {
  type: "string" | "boolean";
  /** Placeholder shown in help, e.g. "<dir>". */
  value?: string;
  description: string;
}

export interface CommandSpec {
  name: string;
  /** One line for the top-level help. */
  summary: string;
  /** Usage line without the leading "longrun ". */
  usage: string;
  /** Longer explanation for `longrun <command> --help`. */
  description: string;
  options: Record<string, OptionSpec>;
  /** Maximum positional arguments the command takes. */
  maxPositionals: number;
}

export type Values = Record<string, string | boolean | undefined>;

export const REPO_OPTION: Record<string, OptionSpec> = {
  repo: { type: "string", value: "<dir>", description: "Repository directory (default: the current directory)" },
  help: { type: "boolean", description: "Show this help" },
};

export const BACKEND_NAMES = ["sdk", "cli", "replay", "scripted", "relay"] as const;
export type BackendName = (typeof BACKEND_NAMES)[number];
export const DEFAULT_MODEL = "claude-sonnet-5-5";

export const BACKEND_OPTIONS: Record<string, OptionSpec> = {
  backend: { type: "string", value: "sdk|cli|replay|scripted|relay", description: "Agent backend (default: cli)" },
  model: { type: "string", value: "<id>", description: `Model id (default: ${DEFAULT_MODEL})` },
  recording: { type: "string", value: "<dir>", description: "Recording directory to replay (--backend replay)" },
  script: { type: "string", value: "<file>", description: "Scripted session file (--backend scripted)" },
  record: { type: "string", value: "<dir>", description: "Record this run's sessions into <dir> for replay" },
  "claude-path": { type: "string", value: "<path>", description: "Path to the claude binary (--backend cli)" },
  "relay-dir": {
    type: "string",
    value: "<dir>",
    description: "Where relay requests are written and results read (--backend relay; another agent answers them)",
  },
  "mcp-config": {
    type: "string",
    value: "<path>",
    description: "MCP config passed to claude so agents can use MCP servers (--backend cli)",
  },
};

export interface ParsedCommand {
  values: Values;
  positionals: string[];
  help: boolean;
}

export function parseCommandArgs(spec: CommandSpec, argv: string[]): ParsedCommand {
  const options: Record<string, { type: "string" | "boolean" }> = {};
  for (const [name, o] of Object.entries(spec.options)) options[name] = { type: o.type };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: spec.maxPositionals > 0, strict: true });
  } catch (err) {
    throw new CliError((err as Error).message.split("\n")[0] ?? "invalid arguments", {
      hint: `Run "longrun ${spec.name} --help" to see the options.`,
      exitCode: 2,
    });
  }
  const values = parsed.values as Values;
  if (values["help"] === true) return { values, positionals: [], help: true };
  if (parsed.positionals.length > spec.maxPositionals) {
    throw new CliError(`unexpected argument "${parsed.positionals[spec.maxPositionals]}"`, {
      hint: `Usage: longrun ${spec.usage}`,
      exitCode: 2,
    });
  }
  return { values, positionals: parsed.positionals, help: false };
}

export function helpText(spec: CommandSpec): string {
  const rows = Object.entries(spec.options).map(([name, o]) => {
    const flag = o.type === "string" ? `--${name} ${o.value ?? "<value>"}` : `--${name}`;
    return [flag, o.description] as const;
  });
  const width = Math.max(0, ...rows.map(([f]) => f.length));
  const lines = [
    `Usage: longrun ${spec.usage}`,
    "",
    spec.description,
    "",
    "Options:",
    ...rows.map(([f, d]) => `  ${f.padEnd(width)}  ${d}`),
  ];
  return `${lines.join("\n")}\n`;
}

export function str(values: Values, name: string): string | undefined {
  const v = values[name];
  return typeof v === "string" ? v : undefined;
}

export function flag(values: Values, name: string): boolean {
  return values[name] === true;
}

/** Parses a whole number option within [min, max]. */
export function intOption(values: Values, name: string, min: number, max: number): number | undefined {
  const raw = str(values, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < min || n > max) {
    throw new CliError(`--${name} must be a whole number from ${min} to ${max}, got "${raw}"`, { exitCode: 2 });
  }
  return n;
}

export interface BackendChoice {
  name: BackendName;
  model: string;
  recording?: string;
  script?: string;
  record?: string;
  claudePath?: string;
  mcpConfig?: string;
  relayDir?: string;
}

/** Reads and cross-checks the backend options. Paths are returned as given; the caller resolves them. */
export function backendChoice(values: Values): BackendChoice {
  const name = str(values, "backend") ?? "cli";
  if (!(BACKEND_NAMES as readonly string[]).includes(name)) {
    throw new CliError(`unknown backend "${name}"`, { hint: `Choose one of: ${BACKEND_NAMES.join(", ")}.`, exitCode: 2 });
  }
  const choice: BackendChoice = { name: name as BackendName, model: str(values, "model") ?? DEFAULT_MODEL };
  const recording = str(values, "recording");
  const script = str(values, "script");
  const record = str(values, "record");
  const claudePath = str(values, "claude-path");
  const mcpConfig = str(values, "mcp-config");
  if (recording !== undefined) choice.recording = recording;
  if (script !== undefined) choice.script = script;
  if (record !== undefined) choice.record = record;
  if (claudePath !== undefined) choice.claudePath = claudePath;
  if (mcpConfig !== undefined) choice.mcpConfig = mcpConfig;
  const relayDir = str(values, "relay-dir");
  if (relayDir !== undefined) choice.relayDir = relayDir;
  if (choice.name === "relay" && !relayDir) {
    throw new CliError("--backend relay needs --relay-dir <dir>", { exitCode: 2 });
  }
  if (relayDir && choice.name !== "relay") {
    throw new CliError("--relay-dir only applies to --backend relay", { exitCode: 2 });
  }
  if (choice.name === "replay" && !recording) {
    throw new CliError("--backend replay needs --recording <dir>", { exitCode: 2 });
  }
  if (choice.name === "scripted" && !script) {
    throw new CliError("--backend scripted needs --script <file>", { exitCode: 2 });
  }
  if (recording && choice.name !== "replay") {
    throw new CliError("--recording only applies to --backend replay", { hint: "Use --record <dir> to save a run.", exitCode: 2 });
  }
  if (script && choice.name !== "scripted") {
    throw new CliError("--script only applies to --backend scripted", { exitCode: 2 });
  }
  if (choice.name === "replay" && record) {
    throw new CliError("--record cannot be combined with --backend replay", { exitCode: 2 });
  }
  return choice;
}

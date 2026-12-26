// longrun.yaml, the built-in models and how command line flags win over files.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import type { Config, ModelRef, Part } from "./types.ts";

// No model versions here: each CLI's own default ages better than anything we could write down.
export const BUILT_IN: ModelRef[] = [
  { id: "claude", adapter: "claude", lab: "anthropic" },
  { id: "codex", adapter: "codex", lab: "openai" },
  { id: "gemini", adapter: "gemini", lab: "google" }, // an API key or a company licence
  { id: "antigravity", adapter: "antigravity", lab: "google" }, // a personal Google plan
];

export interface ConfigFlags {
  model?: string;
  checker?: string;
  planner?: string;
  minutes?: number;
  tokens?: number;
  sessions?: number;
  parallel?: number;
  push?: boolean;
  off?: Part[];
  configFile?: string;
}

const EFFORT = /@(none|minimal|low|medium|high|xhigh|max)$/;
const name = z.string().trim().min(1);
const count = z.number().int().positive();
const part = z.enum(["planner", "checker", "parallel", "governor", "memory", "router"]);

const modelEntry = z.strictObject({
  id: name,
  adapter: name.optional(),
  lab: name.optional(),
  model: name.optional(),
  effort: name.optional(),
  command: z.array(z.string()).min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  bin: name.optional(),
});
type ModelEntry = z.infer<typeof modelEntry>;

const fileSchema = z.strictObject({
  model: name.optional(),
  checker: name.optional(),
  planner: name.optional(),
  models: z.array(z.union([name, modelEntry])).optional(),
  budget: z.strictObject({ minutes: z.number().positive().optional(), tokens: count.optional(), sessions: count.optional() }).optional(),
  sessionMinutes: z.number().positive().optional(),
  parallel: count.optional(),
  push: z.boolean().optional(),
  markscheme: z.array(z.string()).min(1).nullable().optional(),
  results: name.optional(),
  commonplace: z.strictObject({ url: z.url(), tokenEnv: name.default("COMMONPLACE_TOKEN") }).nullable().optional(),
  off: z.array(part).optional(),
});
type FileConfig = z.infer<typeof fileSchema>;

// A cloned repository must not choose what runs, what is sent where, which file is written or whether work is checked.
const OWNER_ONLY = ["markscheme", "commonplace", "results", "push", "off"] as const;
const OWNER_ONLY_MODEL = ["command", "bin", "args", "env"] as const;

function check<T>(schema: z.ZodType<T>, value: unknown, where: string): T {
  const out = schema.safeParse(value);
  if (out.success) return out.data;
  const problems = out.error.issues.map((i) => `${i.path.join(".") || "(top level)"}: ${i.message}`);
  throw new Error(`${where} is not valid. ${problems.join("; ")}`);
}

function readFile(path: string): FileConfig {
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`Could not read ${path}: ${(err as Error).message}`, { cause: err });
  }
  return check(fileSchema, raw ?? {}, path);
}

// Refuse rather than drop: silently ignoring "args" could send a local model's work to a paid service.
function refuseOwnerOnly(file: FileConfig, path: string): void {
  const found: string[] = OWNER_ONLY.filter((key) => file[key] !== undefined);
  for (const entry of file.models ?? []) {
    if (typeof entry === "string") continue;
    found.push(...OWNER_ONLY_MODEL.filter((key) => entry[key] !== undefined).map((key) => `${key} (model ${entry.id})`));
  }
  if (found.length > 0) {
    throw new Error(`${path} may not set ${found.join(", ")}: a repository must not choose that for you. Move it to ~/.longrun/config.yaml or pass a file with --config.`);
  }
}

/** "claude", "claude:haiku" (model haiku through claude), "claude:haiku@low" (with effort). */
function lookup(models: ModelRef[], id: string): ModelRef | null {
  const exact = models.find((m) => m.id === id);
  if (exact) return exact;
  const effort = EFFORT.exec(id)?.[1];
  const bare = id.replace(EFFORT, "");
  // Split at the first colon only: local model tags often contain one.
  const colon = bare.indexOf(":");
  const base = models.find((m) => m.id === (colon < 0 ? bare : bare.slice(0, colon)));
  if (!base || (colon >= 0 && colon === bare.length - 1)) return null;
  const ref: ModelRef = { ...base, id };
  if (colon >= 0) ref.model = bare.slice(colon + 1);
  if (effort) ref.effort = effort;
  return ref;
}

export function resolveModel(config: Config, id: string): ModelRef {
  const ref = lookup(config.models, id);
  if (ref) return ref;
  const known = config.models.map((m) => m.id).join(", ");
  throw new Error(`Unknown model "${id}". Use one of: ${known}, or one of those followed by ":model".`);
}

function addModel(models: ModelRef[], entry: string | ModelEntry, where: string): void {
  const given: ModelEntry = typeof entry === "string" ? { id: entry } : entry;
  const at = models.findIndex((m) => m.id === given.id);
  const base = models[at] ?? lookup(models, given.id);
  const ref = { ...base, ...given };
  if (!ref.adapter || !ref.lab) throw new Error(`${where}: model "${given.id}" needs both "adapter" and "lab".`);
  if (ref.adapter === "generic" && !ref.command) throw new Error(`${where}: model "${given.id}" uses the generic adapter, so it needs "command".`);
  const full: ModelRef = { ...ref, adapter: ref.adapter, lab: ref.lab };
  if (at < 0) models.push(full);
  else models[at] = full;
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

export function loadConfig(repo: string, flags: ConfigFlags = {}): Config {
  const config: Config = {
    model: "auto",
    checker: "auto",
    planner: "auto",
    models: BUILT_IN.map((m) => ({ ...m })),
    budget: { minutes: 120, tokens: 3_000_000, sessions: 40 },
    sessionMinutes: 30,
    parallel: 3,
    push: false,
    markscheme: null,
    results: "~/.longrun/results.jsonl",
    commonplace: null,
    off: [],
  };
  const url = process.env["COMMONPLACE_URL"];
  if (url) config.commonplace = { url, tokenEnv: "COMMONPLACE_TOKEN" };

  // Later files win. Only the repository's own file is untrusted.
  const sources = [
    { path: join(homedir(), ".longrun", "config.yaml"), trusted: true, required: false },
    { path: join(repo, "longrun.yaml"), trusted: false, required: false },
    ...(flags.configFile ? [{ path: resolve(flags.configFile), trusted: true, required: true }] : []),
  ];
  for (const { path, trusted, required } of sources) {
    if (!required && !existsSync(path)) continue;
    const file = readFile(path);
    if (!trusted) refuseOwnerOnly(file, path);
    const { models, budget, off, ...rest } = file;
    Object.assign(config, rest);
    Object.assign(config.budget, budget);
    if (off) config.off = off;
    for (const entry of models ?? []) addModel(config.models, entry, path);
  }

  const { model, checker, planner, minutes, tokens, sessions, parallel, push, off } = flags;
  const given = JSON.parse(JSON.stringify({ model, checker, planner, parallel, push, off, budget: { minutes, tokens, sessions } })) as unknown;
  const { budget, off: moreOff, ...rest } = check(fileSchema, given, "The command line");
  // The flags have no "models" key, so this cannot replace the list.
  Object.assign(config, rest);
  Object.assign(config.budget, budget);
  config.off = [...new Set([...config.off, ...(moreOff ?? [])])];

  config.results = resolve(repo, expandHome(config.results));
  // A typo in a model name should stop the run now, not after planning.
  for (const id of [config.model, config.checker, config.planner]) if (id !== "auto") resolveModel(config, id);
  return config;
}

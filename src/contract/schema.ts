// The sprint contract: the single source of truth for what "done" means in a run.
// Written by the planner (or by hand), approved by a human, then read by every other phase.
// Shared contract file: builders import it and never edit it.
import { readFile, writeFile } from "node:fs/promises";
import { parse, stringify } from "yaml";
import { z } from "zod";

export const CONTRACT_VERSION = 1;

/** Ids for workers, deliverables and checks: short, lowercase, safe in branch names and file names. */
export const IdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/, "ids are lowercase letters, digits and hyphens, starting with a letter, at most 32 characters");

/**
 * An ownership pattern, relative to the repo root, using forward slashes.
 * Supported glob syntax: `*` (any characters except /), `**` (any number of path segments), `?` (one character except /).
 * No absolute paths, no `..`, no backslashes.
 */
export const OwnPatternSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => !p.startsWith("/") && !p.includes("\\") && !p.split("/").includes(".."), {
    message: "ownership patterns are relative to the repo root, use forward slashes and never contain ..",
  });

export const DeliverableSchema = z.strictObject({
  id: IdSchema,
  description: z.string().min(1).max(2000),
  /** The worker responsible for this deliverable. Failing checks for it are routed back to this worker. */
  owner: IdSchema,
});

export const CheckSchema = z.strictObject({
  id: IdSchema,
  description: z.string().min(1).max(2000),
  /** A shell command run from the repo root of the merged result. Exit code 0 means pass. */
  run: z.string().min(1).max(2000),
  /** Deliverables this check covers. A failure is routed to their owners. */
  deliverables: z.array(IdSchema).min(1),
  timeout_ms: z.number().int().positive().max(30 * 60_000).default(120_000),
});

export const WorkerSchema = z.strictObject({
  id: IdSchema,
  /** One line on what this worker is for, e.g. "CSV parser and its tests". */
  role: z.string().min(1).max(200),
  /** Paths this worker may create, edit or delete. Anything else in its diff is rejected. */
  owns: z.array(OwnPatternSchema).min(1).max(100),
  /** Workers whose accepted work must be merged before this one starts. */
  depends_on: z.array(IdSchema).default([]),
  /** The worker's brief: what to build, constraints, which checks prove it. */
  brief: z.string().min(1).max(8000),
  /** Optional model override for this worker (SHOULD S2: per-role routing). */
  model: z.string().min(1).max(100).optional(),
});

export const BudgetsSchema = z.strictObject({
  /** Total estimated spend across every agent session in the run, in US dollars. */
  max_cost_usd: z.number().positive().max(1000).default(5),
  /** Total tokens across every session: input, output, and cache reads and writes. */
  max_tokens: z.number().int().positive().default(5_000_000),
  /** Wall-clock limit for the whole run. */
  max_wall_minutes: z.number().positive().max(24 * 60).default(60),
  /** Build-then-evaluate rounds. Round 1 is the first build; each failed evaluation can start one more. */
  max_rounds: z.number().int().min(1).max(10).default(3),
  /** Turn limit passed to the backend for one agent session. */
  max_turns_per_session: z.number().int().min(1).max(500).default(40),
  /** Context resets: fresh sessions a worker may start from its own handoff within one round. */
  max_sessions_per_worker: z.number().int().min(1).max(10).default(2),
});

export const ModelsSchema = z.strictObject({
  planner: z.string().min(1).max(100).optional(),
  worker: z.string().min(1).max(100).optional(),
  evaluator: z.string().min(1).max(100).optional(),
});

export const ContractSchema = z
  .strictObject({
    version: z.literal(CONTRACT_VERSION),
    goal: z.string().min(1).max(4000),
    /** draft until a human approves it (or `--yes` is passed). `build` refuses a draft. */
    status: z.enum(["draft", "approved"]).default("draft"),
    approved_at: z.iso.datetime({ offset: true }).optional(),
    /** Branch (or commit) the run starts from. Never written to by the harness. */
    base: z.string().min(1).max(200).default("HEAD"),
    deliverables: z.array(DeliverableSchema).min(1).max(50),
    checks: z.array(CheckSchema).min(1).max(50),
    workers: z.array(WorkerSchema).min(1).max(16),
    /**
     * Environment variables passed to acceptance checks as they are, on top of a short allowlist (PATH,
     * HOME, locale, proxy and CA settings). They reach worker code, because checks run it. Default none.
     */
    check_env: z
      .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "check_env names are environment variable names: letters, digits and _, not starting with a digit"))
      .max(50)
      .default([]),
    /**
     * Command prefixes every worker may run on top of the commands of the checks covering its
     * deliverables, for ordinary work such as installing dependencies or a one-off script (e.g.
     * "npm install", "node scripts/gen.mjs"). Like check commands, this is code an agent runs on the
     * host with the user's permissions, so the same caveats apply. Default none.
     */
    worker_commands: z.array(z.string().min(1).max(2000)).max(50).default([]),
    budgets: BudgetsSchema.default(BudgetsSchema.parse({})),
    models: ModelsSchema.default({}),
    /** Optional memory files (mcp-commonplace layout) given to every worker as read-only context. */
    memory: z
      .strictObject({ read: z.array(z.string().min(1).max(300)).max(20).default([]) })
      .default({ read: [] }),
  })
  .superRefine((c, ctx) => {
    for (const issue of crossCheck(c)) ctx.addIssue({ code: "custom", message: issue });
  });

export type Contract = z.infer<typeof ContractSchema>;
export type ContractInput = z.input<typeof ContractSchema>;
export type Worker = z.infer<typeof WorkerSchema>;
export type Check = z.infer<typeof CheckSchema>;
export type Deliverable = z.infer<typeof DeliverableSchema>;
export type Budgets = z.infer<typeof BudgetsSchema>;

/** Paths the harness owns. No worker may own or touch them, whatever its patterns say. */
export const RESERVED_PATHS = [".git", ".longrun", ".traces", ".longrun-handoff.json", ".longrun-progress.md"] as const;

/** Referential checks zod cannot express field by field. Ownership overlap is checked in core/ownership.ts. */
function crossCheck(c: { deliverables: Deliverable[]; checks: Check[]; workers: Worker[] }): string[] {
  const issues: string[] = [];
  const dupes = (kind: string, ids: string[]) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) issues.push(`duplicate ${kind} id "${id}"`);
      seen.add(id);
    }
  };
  dupes("worker", c.workers.map((w) => w.id));
  dupes("deliverable", c.deliverables.map((d) => d.id));
  dupes("check", c.checks.map((k) => k.id));
  const workers = new Set(c.workers.map((w) => w.id));
  const deliverables = new Set(c.deliverables.map((d) => d.id));
  for (const d of c.deliverables) {
    if (!workers.has(d.owner)) issues.push(`deliverable "${d.id}" is owned by unknown worker "${d.owner}"`);
  }
  for (const k of c.checks) {
    for (const d of k.deliverables) {
      if (!deliverables.has(d)) issues.push(`check "${k.id}" covers unknown deliverable "${d}"`);
    }
  }
  for (const d of c.deliverables) {
    if (!c.checks.some((k) => k.deliverables.includes(d.id))) {
      issues.push(`deliverable "${d.id}" has no acceptance check, so nothing can prove it is done`);
    }
  }
  for (const w of c.workers) {
    for (const dep of w.depends_on) {
      if (!workers.has(dep)) issues.push(`worker "${w.id}" depends on unknown worker "${dep}"`);
      if (dep === w.id) issues.push(`worker "${w.id}" depends on itself`);
    }
    for (const p of w.owns) {
      const first = p.split("/")[0] ?? "";
      if ((RESERVED_PATHS as readonly string[]).includes(first) || (RESERVED_PATHS as readonly string[]).includes(p)) {
        issues.push(`worker "${w.id}" claims reserved path "${p}"`);
      }
    }
  }
  if (hasCycle(c.workers)) issues.push("workers have a dependency cycle");
  return issues;
}

function hasCycle(workers: Worker[]): boolean {
  const deps = new Map(workers.map((w) => [w.id, w.depends_on]));
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 2) return false;
    if (state.get(id) === 1) return true;
    state.set(id, 1);
    for (const d of deps.get(id) ?? []) if (deps.has(d) && visit(d)) return true;
    state.set(id, 2);
    return false;
  };
  return workers.some((w) => visit(w.id));
}

export class ContractError extends Error {
  readonly issues: string[];
  constructor(message: string, issues: string[]) {
    super(`${message}\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ContractError";
    this.issues = issues;
  }
}

/** Parses and validates a contract from YAML text. Throws ContractError with every issue listed. */
export function parseContract(yamlText: string): Contract {
  let raw: unknown;
  try {
    raw = parse(yamlText);
  } catch (err) {
    throw new ContractError("contract is not valid YAML", [(err as Error).message]);
  }
  const result = ContractSchema.safeParse(raw);
  if (!result.success) {
    throw new ContractError(
      "contract is invalid",
      result.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)),
    );
  }
  return result.data;
}

export async function loadContract(path: string): Promise<Contract> {
  return parseContract(await readFile(path, "utf8"));
}

export function stringifyContract(c: Contract): string {
  return stringify(c, { lineWidth: 100 });
}

export async function saveContract(path: string, c: Contract): Promise<void> {
  await writeFile(path, stringifyContract(c), "utf8");
}

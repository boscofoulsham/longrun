// Which model does this job, and where to go when a lab is out of usage.
// Deliberately plain: routers have not been shown to beat the best single model on success.
import { readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { resolveModel } from "./config.ts";
import type { Adapter, Choice, Config, Difficulty, Measured, ModelRef, Role } from "./types.ts";

export interface PickInput {
  role: Role;
  type: string;
  difficulty: Difficulty;
  avoidLab?: string;
  builder?: string | undefined; // id of the model that built it, so a checker can be another one
  exclude?: string[];
  limited: Map<string, string>;
  now: number;
}

const MIN_RUNS = 3; // fewer results than this do not move a model up or down
const CLOSE = 0.05; // pass rates this near are a tie, so the cheaper one wins
const PRIOR = 0.5; // what an unmeasured model scores: (0 + 1) / (0 + 2)

interface Probe {
  ref: ModelRef;
  ok: boolean;
  reason: string;
}
interface Score {
  ref: ModelRef;
  n: number;
  passed: number;
  rate: number;
  tokensPerPass: number;
}

export function sameModel(a: ModelRef, b: ModelRef): boolean {
  // Effort is left out: the same model thinking harder still shares its own blind spots.
  const what = (m: ModelRef) => JSON.stringify([m.adapter, m.lab, m.model ?? null, m.command ?? null, m.args ?? null, m.env ?? null]);
  return what(a) === what(b);
}

function isLimited(limited: Map<string, string>, lab: string, now: number): boolean {
  return Date.parse(limited.get(lab) ?? "") > now;
}

export class Router {
  private readonly config: Config;
  private readonly probes: Probe[];
  private readonly measured: Measured[];

  private constructor(config: Config, probes: Probe[], measured: Measured[]) {
    this.config = config;
    this.probes = probes;
    this.measured = measured;
  }

  static async create(config: Config, adapters?: (name: string) => Adapter): Promise<Router> {
    const get = adapters ?? (await import("./adapters/index.ts")).getAdapter;
    const refs = [...config.models];
    for (const id of [config.model, config.checker, config.planner]) {
      if (id !== "auto" && !refs.some((r) => r.id === id)) refs.push(resolveModel(config, id));
    }
    const probes = await Promise.all(
      refs.map(async (ref): Promise<Probe> => {
        try {
          return { ref, ...(await get(ref.adapter).available(ref)) };
        } catch (err) {
          return { ref, ok: false, reason: (err as Error).message };
        }
      }),
    );
    return new Router(config, probes, readResults(config.results, refs));
  }

  availability(): { ref: ModelRef; ok: boolean; reason: string }[] {
    return this.probes.map((p) => ({ ...p }));
  }

  /** What to tell a person whose chosen model cannot be used: their files may go to a lab they did not pick. */
  replaced(): string[] {
    const { model, checker, planner } = this.config;
    return this.probes.filter((p) => !p.ok && [model, checker, planner].includes(p.ref.id)).map((p) => `You chose ${p.ref.id}, but it cannot be used: ${p.reason.replace(/\.$/, "")}.${this.probes.some((o) => o.ok) ? " Another model takes its place." : ""}`);
  }

  pick(input: PickInput): Choice | null {
    const usable = this.probes.filter((p) => p.ok && !isLimited(input.limited, p.ref.lab, input.now)).map((p) => p.ref);
    if (usable.length === 0) return null;
    let pool = usable.filter((r) => !input.exclude?.includes(r.id));
    let ignored = "";
    if (pool.length === 0) {
      pool = usable;
      ignored = "; every usable model was excluded, so the exclusion is ignored";
    }
    const choice = input.role === "checker" ? this.pickChecker(input, pool) : this.pickDoer(input, pool);
    return { ref: choice.ref, reason: choice.reason + ignored };
  }

  /** Builder, or planner: an automatic planner is whatever would build. */
  private pickDoer(input: PickInput, pool: ModelRef[]): Choice {
    const ownPlanner = input.role === "planner" && this.config.planner !== "auto";
    const pinned = ownPlanner ? this.config.planner : this.config.model;
    const role: Role = ownPlanner ? "planner" : "builder";
    let choice: Choice;
    const wanted = pool.find((r) => r.id === pinned);
    if (wanted) {
      choice = { ref: wanted, reason: `${pinned} is set in config` };
    } else {
      const best = this.best(pool, role, input.type);
      choice = pinned === "auto" ? best : { ref: best.ref, reason: `${pinned} ${this.whyNot(pinned, input)}, so moved to ${best.ref.id}: ${best.reason}` };
    }
    return choice;
  }

  private pickChecker(input: PickInput, pool: ModelRef[]): Choice {
    const set = this.config.checker;
    const wanted = pool.find((r) => r.id === set);
    if (wanted) return { ref: wanted, reason: `${set} is set as checker in config` };
    const moved = set === "auto" ? "" : `${set} ${this.whyNot(set, input)}; `;
    const say = (c: Choice, how: string): Choice => ({ ref: c.ref, reason: `${moved}${how}: ${c.reason}` });

    const lab = input.avoidLab;
    if (!lab) return say(this.best(pool, "checker", input.type), "no builder lab to avoid");
    const others = pool.filter((r) => r.lab !== lab);
    if (others.length > 0) return say(this.best(others, "checker", input.type), "a different lab from the builder");

    // Only the builder's lab is left.
    const builder = pool.find((r) => r.id === input.builder);
    const different = pool.filter((r) => !builder || !sameModel(r, builder));
    if (different.length > 0) return say(this.best(different, "checker", input.type), "no other lab is usable, so another model of the builder's lab");
    return say(this.best(pool, "checker", input.type), "no other model is usable, so the same model in a fresh session");
  }

  private whyNot(id: string, input: PickInput): string {
    const probe = this.probes.find((p) => p.ref.id === id);
    if (!probe) return "is not a known model";
    if (!probe.ok) return `is unavailable (${probe.reason})`;
    if (isLimited(input.limited, probe.ref.lab, input.now)) return `is out of usage until ${input.limited.get(probe.ref.lab)}`;
    return "is set aside for this step";
  }

  private score(ref: ModelRef, role: Role, type: string): Score {
    const rows = this.measured.filter((m) => m.model === ref.id && m.role === role && m.type === type);
    const passed = rows.filter((m) => m.passed).length;
    // Zero tokens means nobody counted, which must not look free.
    const counted = rows.filter((m) => m.tokens > 0);
    const wins = counted.filter((m) => m.passed).length;
    const tokensPerPass = wins > 0 ? counted.reduce((sum, m) => sum + m.tokens, 0) / wins : Infinity;
    const rate = rows.length >= MIN_RUNS ? (passed + 1) / (rows.length + 2) : PRIOR;
    return { ref, n: rows.length, passed, rate, tokensPerPass };
  }

  /** `pool` is in config order and never empty. */
  private best(pool: ModelRef[], role: Role, type: string): Choice {
    const first = pool[0] as ModelRef;
    if (this.config.off.includes("router")) return { ref: first, reason: "router is off, so first usable in config order" };
    const scores = pool.map((ref) => this.score(ref, role, type));
    const top = Math.max(...scores.map((s) => s.rate));
    const tied = scores.filter((s) => top - s.rate <= CLOSE);
    let winner = tied[0] as Score;
    if (tied.every((s) => s.n >= MIN_RUNS)) winner = tied.reduce((a, b) => (b.tokensPerPass < a.tokensPerPass ? b : a));
    if (winner.n >= MIN_RUNS) {
      return { ref: winner.ref, reason: `measured: ${winner.passed} of ${winner.n} ${type} jobs passed as ${role}` };
    }
    const worse = scores.some((s) => s.n >= MIN_RUNS && s.rate < winner.rate);
    const note = worse ? ", passing over models that measured worse" : "";
    return { ref: winner.ref, reason: `default config order, not measured for ${type}${note}` };
  }

  nextReset(limited: Map<string, string>, now: number): number | null {
    const times = this.probes
      .filter((p) => p.ok)
      .map((p) => Date.parse(limited.get(p.ref.lab) ?? ""))
      .filter((t) => t > now);
    return times.length > 0 ? Math.min(...times) : null;
  }

  async record(m: Measured): Promise<void> {
    this.measured.push(m);
    const path = ownFile(this.config.results);
    try {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, JSON.stringify(m) + "\n");
    } catch (err) {
      // Losing one measurement is not worth losing the run.
      process.emitWarning(`Could not record a result in ${path}: ${(err as Error).message}`);
    }
  }
}

// A .json results file is someone else's bench output, so our lines go in a .jsonl beside it.
function ownFile(path: string): string {
  return path.endsWith(".json") ? `${path}l` : path;
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isMeasured(v: unknown): v is Measured {
  const m = v as Partial<Measured> | null | undefined;
  return (
    typeof m?.model === "string" &&
    typeof m.type === "string" &&
    (m.role === "planner" || m.role === "builder" || m.role === "checker") &&
    typeof m.passed === "boolean" &&
    typeof m.tokens === "number"
  );
}

function readResults(path: string, refs: ModelRef[]): Measured[] {
  const lines = readText(ownFile(path)).split("\n").map(parseJson).filter(isMeasured);
  return path.endsWith(".json") ? [...fromBench(parseJson(readText(path)), refs), ...lines] : lines;
}

// The bench format is not final, so take any object, at any depth, that says enough and skip the rest.
function fromBench(node: unknown, refs: ModelRef[]): Measured[] {
  if (typeof node !== "object" || node === null) return [];
  const e = node as Record<string, unknown>;
  const text = (key: string) => (typeof e[key] === "string" ? (e[key] as string) : undefined);
  const adapter = text("adapter");
  const model = text("model");
  const type = text("kind") ?? text("type");
  const { passed, total } = e;
  if (!(adapter ?? model) || !type || !Number.isInteger(passed) || !Number.isInteger(total)) {
    return Object.values(e).flatMap((child) => fromBench(child, refs));
  }
  const ref = refs.find((r) =>
    model ? (r.id === model || r.model === model) && (!adapter || r.adapter === adapter) : r.adapter === adapter && !r.model,
  );
  const runs = Math.min(total as number, 1000);
  const tokens = typeof e["tokens"] === "number" ? e["tokens"] / (total as number) : 0;
  const role = text("role");
  return Array.from({ length: Math.max(runs, 0) }, (_, i) => ({
    model: ref?.id ?? model ?? (adapter as string),
    type,
    role: role === "planner" || role === "checker" ? role : "builder",
    passed: i < (passed as number),
    tokens,
    ms: 0,
    at: text("at") ?? "",
    source: "markscheme",
  }));
}

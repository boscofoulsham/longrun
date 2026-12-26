// The plan: reading it from a model's reply, checking it makes sense, and showing it to a person.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import { z } from "zod";
import type { Plan, PlanNode, RunState } from "./types.ts";

const MAX_NODES = 12;

export class PlanError extends Error {
  problems: string[];
  constructor(problems: string[]) {
    super(`The plan cannot be used:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    this.name = "PlanError";
    this.problems = problems;
  }
}

// ---------- reading what a model wrote ----------

const TEXT_LINE = /^(\s*(?:- )?)(goal|title|task|summary|setup|claim|run|reason):[ \t]+(\S.*)$/;

/**
 * Quotes one-line values before YAML sees them. Unquoted, YAML would read `run: ! grep x f` as a tag and drop the "!",
 * which turns the check into its opposite, cut `claim: closes #3` at the hash, and reject any value with ": " in it.
 */
function quoteText(yaml: string): string {
  const lines = yaml.split("\n");
  const indentOf = (line: string): number => line.length - line.trimStart().length;
  let block = -1; // indent of the key whose block text we are inside
  let section = "";
  return lines
    .map((line, i) => {
      if (block >= 0 && (line.trim() === "" || indentOf(line) > block)) return line;
      block = -1;
      section = /^(\w+):/.exec(line)?.[1] ?? section;
      const keyIndent = indentOf(line.replace(/^(\s*)- /, "$1  "));
      if (/(:|^\s*-)[ \t]+[|>][-+0-9]*[ \t]*(#.*)?$/.test(line)) {
        block = /^\s*-[ \t]+[|>]/.test(line) ? indentOf(line) : keyIndent;
        return line;
      }
      const match = TEXT_LINE.exec(line) ?? (section === "assumptions" || section === "left_out" ? /^(\s*-)( )(\S.*)$/.exec(line) : null);
      const next = lines[i + 1] ?? "";
      if (!match || (next.trim() !== "" && indentOf(next) > keyIndent)) return line; // a value that carries on below is left alone
      const [, lead = "", name = "", raw = ""] = match;
      const key = name === " " ? "" : `${name}:`;
      const value = raw.trim();
      if (/^(null|~|""|'')(\s+#.*)?$/.test(value) || /^'(?:[^']|'')*'$/.test(value)) return line;
      if (/^"(?:[^"\\]|\\.)*"$/.test(value)) {
        try {
          parse(value);
          return line;
        } catch {
          // Shell escapes such as "\." are not YAML escapes: keep them as written.
          return `${lead}${key} ${JSON.stringify(value.slice(1, -1).replace(/\\"/g, '"'))}`;
        }
      }
      return `${lead}${key} ${JSON.stringify(value)}`;
    })
    .join("\n");
}

type Fields = Record<string, unknown>;
const isFields = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);

/** The last yaml block that holds one of `keys`; without a fence, everything from the first line that looks like a key. */
function readYaml(text: string, keys: string[]): Fields {
  const clean = text.replace(/\r\n/g, "\n");
  const blocks = [...clean.matchAll(/^```(?:ya?ml)?[ \t]*\n([\s\S]*?)(?:^```[ \t]*$|$(?![\s\S]))/gim)].map((m) => m[1] ?? "");
  const start = clean.search(/^(version|goal|type|summary|reason|nodes|steps|drop):/m);
  const candidates = [...blocks.reverse(), ...(start >= 0 ? [clean.slice(start)] : [])];
  let problem = "no yaml block was found in the reply";
  for (const candidate of candidates) {
    try {
      const value: unknown = parse(quoteText(candidate), { logLevel: "error" });
      if (isFields(value) && keys.some((k) => k in value)) return value;
    } catch (error) {
      problem = `the yaml cannot be read: ${(error as Error).message.split("\n")[0]}`;
    }
  }
  throw new PlanError([problem]);
}

const slug = (v: unknown): unknown =>
  typeof v === "string" || typeof v === "number" ? String(v).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") : v;

/** A list, however it was written: missing, one string, or a comma-separated string. */
const list = (v: unknown): unknown => {
  if (v === undefined || v === null) return [];
  return typeof v === "string" ? v.split(",").map((s) => s.trim()).filter((s) => s !== "" && s !== "none") : v;
};
const optional = (v: unknown): unknown => (v === null || (typeof v === "string" && v.trim() === "") ? undefined : v);

const text = z.preprocess((v) => (typeof v === "number" ? String(v) : (v ?? "")), z.string().trim().min(1, "is missing"));
const id = z.preprocess(slug, z.string("is missing").regex(/^[a-z0-9][a-z0-9-]*$/, "needs a short kebab-case name").max(60));
const ids = z.preprocess((v) => list(typeof v === "number" ? String(v) : v), z.array(id));
const strings = z.preprocess(list, z.array(z.string()));
const sentences = z.preprocess((v) => {
  const all = typeof v === "string" ? [v] : (v ?? []);
  return Array.isArray(all) ? all.filter((x) => !(typeof x === "string" && /^(none|n\/a|nothing)?\.?$/i.test(x.trim()))) : all;
}, z.array(text));
const command = z.preprocess((v) => optional(Array.isArray(v) ? v.join(" && ") : v), z.string().trim().optional());

const WhenSchema = z.preprocess(
  (v) => {
    // "is: found" can only mean an outcome.
    if (isFields(v) && typeof v.is === "string" && v.is !== "done" && v.is !== "failed") return { node: v.node, outcome: v.outcome ?? v.is };
    return optional(v);
  },
  z.object({ node: id, is: z.enum(["done", "failed"]).optional(), outcome: z.preprocess(optional, z.coerce.string().trim().optional()) }).optional(),
);

const NodeSchema = z.preprocess(
  (v) => (isFields(v) ? { ...v, needs: v.needs ?? v.depends_on ?? v.dependsOn, title: v.title ?? v.id, task: v.task ?? v.title } : v),
  z.object({
    id,
    title: text,
    task: text,
    needs: ids,
    when: WhenSchema,
    difficulty: z.enum(["easy", "normal", "hard"]).catch("normal"),
    writes: strings,
  }),
);

const PlanSchema = z.object({
  version: z.unknown().transform((): 2 => 2),
  goal: text,
  type: id,
  summary: text,
  assumptions: sentences,
  left_out: sentences,
  setup: command,
  protect: strings,
  nodes: z.array(NodeSchema, "needs a list of steps"),
  done: z.preprocess(
    (v) => (Array.isArray(v) ? v.map((d: unknown, i) => (isFields(d) ? { ...d, id: d.id ?? `d${i + 1}` } : { id: `d${i + 1}`, claim: d })) : v),
    z.array(z.object({ id, claim: text, run: command }), "needs a list of claims"),
  ),
});

const ReplanSchema = z.object({ reason: text, drop: ids, nodes: z.preprocess((v) => v ?? [], z.array(NodeSchema)) });

function check<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new PlanError(result.error.issues.map((i) => `${i.path.join(".") || "plan"}: ${i.message}`));
}

export function parsePlan(reply: string): Plan {
  const raw = readYaml(reply, ["nodes", "steps", "done"]);
  const plan: Plan = check(PlanSchema, { ...raw, version: 2, nodes: raw.nodes ?? raw.steps });
  const problems = validatePlan(plan);
  if (problems.length > 0) throw new PlanError(problems);
  return plan;
}

/** `stuck` steps can never run any more, so they are dropped too. A replan may add steps and drop unfinished ones. Anything it says about "done" is ignored: that was approved. */
export function parseReplan(reply: string, state: RunState, stuck: string[] = []): { nodes: PlanNode[]; drop: string[]; reason: string } {
  const raw = readYaml(reply, ["reason", "nodes", "steps", "drop"]);
  const change = check(ReplanSchema, { ...raw, nodes: raw.nodes ?? raw.steps });
  change.drop = [...new Set([...change.drop, ...stuck])];
  const problems = repeated(change.nodes.map((n) => n.id)).map((n) => `step id "${n}" is used twice`);
  if (change.nodes.length === 0 && change.drop.length === 0) problems.push("the replan changes nothing");
  if (change.nodes.length > MAX_NODES) problems.push(`the replan adds ${change.nodes.length} steps; the most is ${MAX_NODES}`);
  for (const d of change.drop) {
    const status = state.nodes.get(d)?.status;
    if (!status) problems.push(`drop names "${d}", which is not a step`);
    if (status === "done") problems.push(`"${d}" is finished and cannot be dropped`);
  }
  for (const n of change.nodes) {
    if (state.nodes.has(n.id)) problems.push(`step id "${n.id}" is already used`);
    for (const need of n.needs) {
      const status = state.nodes.get(need)?.status;
      if (status === "failed" || status === "skipped") problems.push(`"${n.id}" needs "${need}", which ${status === "failed" ? "failed" : "was skipped"}, so it could never start`);
    }
  }
  // Only steps still to run have to make sense: a finished step may point at anything.
  const open = [...state.nodes.values()].filter((n) => n.status === "pending" || n.status === "running").map((n) => n.node);
  const known = [...state.nodes.keys()].filter((k) => !change.drop.includes(k));
  problems.push(...graphProblems([...open.filter((n) => !change.drop.includes(n.id)), ...change.nodes], known));
  if (problems.length > 0) throw new PlanError([...new Set(problems)]);
  return change;
}

// ---------- checking the graph ----------

function graphProblems(nodes: PlanNode[], alsoKnown: string[] = []): string[] {
  const problems: string[] = [];
  const known = new Set([...alsoKnown, ...nodes.map((n) => n.id)]);
  const waitsFor = (n: PlanNode): string[] => [...n.needs, ...(n.when ? [n.when.node] : [])];
  for (const n of nodes) {
    for (const need of n.needs) if (!known.has(need)) problems.push(`step "${n.id}" needs "${need}", which is not a step`);
    if (n.when && !known.has(n.when.node)) problems.push(`step "${n.id}" depends on how "${n.when.node}" ends, which is not a step`);
    if (n.when?.outcome && !/^[a-z0-9][\w-]*$/i.test(n.when.outcome)) problems.push(`step "${n.id}" waits for the outcome "${n.when.outcome}", but an outcome is one word`);
  }
  // Take away steps that wait for nothing left; whatever remains waits for itself.
  let left = nodes;
  for (;;) {
    const names = new Set(left.map((n) => n.id));
    const blocked = left.filter((n) => waitsFor(n).some((w) => names.has(w)));
    if (blocked.length === left.length) break;
    left = blocked;
  }
  if (left.length > 0) problems.push(`these steps wait for each other: ${left.map((n) => n.id).join(", ")}`);
  return problems;
}

const repeated = (names: string[]): string[] => [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];

export function validatePlan(plan: Plan): string[] {
  const problems: string[] = [];
  if (plan.nodes.length === 0) problems.push("the plan has no steps");
  if (plan.nodes.length > MAX_NODES) problems.push(`the plan has ${plan.nodes.length} steps; the most is ${MAX_NODES}`);
  if (plan.done.length === 0) problems.push('"done" is empty, so nothing could show the job is finished');
  for (const n of repeated(plan.nodes.map((x) => x.id))) problems.push(`step id "${n}" is used twice`);
  for (const d of repeated(plan.done.map((x) => x.id))) problems.push(`done id "${d}" is used twice`);
  if (plan.done.some((d) => d.id === "task")) problems.push('the done id "task" is taken: it stands for the job as a whole');
  return [...problems, ...graphProblems(plan.nodes)];
}

// ---------- checks that can be trusted ----------

/**
 * Why a failure could go unseen in this check, or null when it is one plain line. Shell has too many ways to lose a
 * failure (several lines, loops, `;`, `||`, shell inside shell) to judge them one by one, so only that shape is used.
 */
export function hides(run: string): string | null {
  if (run.trim().includes("\n")) return "it has more than one line";
  // What is inside quotes, or escaped, is not shell to look at, unless it is run as shell.
  const bare = run.replace(/\\.|'[^']*'|"(?:[^"\\]|\\.)*"/g, "_").replace(/(^|\s)#.*$/, "");
  if (/['"\\]|<</.test(bare)) return "it has more than one line";
  if (/\beval\b|sh\s+(-\S+\s+)*-\w*c\b/.test(bare) || /\$\(|`|[<>]\(/.test(/\[\[/.test(run) ? run : run.replace(/\$\(wc -[a-z] < [\w./-]+\)/g, ""))) return "it runs shell inside shell";
  // Here a missing file looks the same as a clean one, unless the exit code can be looked at on its own.
  if (/&&/.test(bare) && /(^|&&)\s*!/.test(bare)) return "a ! test has to stand alone";
  if (/^\s*(for|while|until|if|case|function|select)\b|^\s*[({]|;|\|\|/.test(bare)) return "it uses a loop, a condition, ; or ||";
  if (/&/.test(bare.replace(/&&|\d*>&[\d-]?|&>/g, ""))) return "it runs something in the background";
  const read = spawnSync("bash", ["-n", "-c", run], { env: { PATH: process.env["PATH"] ?? "", LC_ALL: "C" }, encoding: "utf8" });
  return read.status === 0 && !read.stderr ? null : "it is not valid shell";
}

/** Hands claims whose command could hide a failure to the checker instead. Returns what to tell the person. */
export function onlyPlainChecks(plan: Plan, checker: boolean): string[] {
  return plan.done.flatMap((d) => {
    const why = d.run ? hides(d.run) : null;
    if (!why) return [];
    delete d.run;
    return [`The command for ${d.id} could hide a failure (${why}), so it is not used${checker ? " and the checker decides" : ", and with the checker off nothing else can settle this claim"}.`];
  });
}

// ---------- approving ----------

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isFields(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
}

export function planHash(plan: Plan): string {
  return createHash("sha256").update(JSON.stringify(canonical(plan))).digest("hex");
}

const indent = (s: string): string => s.trim().replace(/\n/g, "\n     ");

export function renderPlan(plan: Plan, notes: string[]): string {
  const steps = plan.nodes.flatMap((n, i) => {
    const facts = [
      ...(n.needs.length > 0 ? [`after ${n.needs.join(", ")}`] : []),
      ...(n.when ? [`only if ${n.when.node} ${n.when.outcome ? `reports "${n.when.outcome}"` : n.when.is === "failed" ? "fails" : "succeeds"}`] : []),
      ...(n.difficulty === "normal" ? [] : [n.difficulty]),
    ];
    return [`${String(i + 1).padStart(2)}. ${n.title} [${n.id}]${facts.length > 0 ? ` (${facts.join("; ")})` : ""}`];
  });
  const section = (title: string, lines: string[]): string[] => (lines.length > 0 ? ["", title, ...lines] : []);
  const out = [
    `Goal: ${plan.goal}`,
    `Type: ${plan.type}`,
    "",
    plan.summary,
    ...section("NOT INCLUDED, although the goal asks for it", (plan.left_out ?? []).map((l) => `  - ${l}`)),
    ...section("Steps", steps),
    ...section("Done when", plan.done.flatMap((d) => [`  - ${d.claim}`, d.run ? `     $ ${indent(d.run)}` : "     (a separate checker decides)"])),
    ...section("Assumed", plan.assumptions.map((a) => `  - ${a}`)),
    ...section("Set-up command", plan.setup ? [`     $ ${indent(plan.setup)}`] : []),
    ...section("Builders may not change", plan.protect.map((p) => `  - ${p}`)),
    ...(plan.setup || plan.done.some((d) => d.run) ? ["", "The $ commands have already been tried once, in a throwaway copy of your files."] : []),
    ...section("Look at these before you approve", notes.map((n) => `  - ${n}`)),
  ];
  // Control and text-direction characters could hide a command from the person approving it.
  return `${out.join("\n").replace(/[^\P{Cc}\n\t]|[\u202a-\u202e\u2066-\u2069]/gu, "")}\n`;
}

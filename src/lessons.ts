// What this run should teach the next one. Drawn only from recorded events, and never from what a session or a
// command printed: these lines go to a memory every agent reads, so they must not carry file contents or secrets.
import { scrubSecrets } from "./adapters/process.ts";
import type { ClaimResult, RunEvent, RunState } from "./types.ts";

const LIMIT = 3;
type Of<K extends RunEvent["kind"]> = Extract<RunEvent, { kind: K }>;

/** The words, if they are safe to share; otherwise the id. Two capitalised words in a row may be someone's name. */
function label(text: string, id: string): string {
  const personal = /@|https?:|\d[\d ()-]{7,}\d|\p{Lu}\p{Ll}+ \p{Lu}\p{Ll}+/u.test(text) || scrubSecrets(text) !== text;
  const words = text.replace(/\s+/g, " ").trim();
  return `"${personal || !words ? id : words.length > 100 ? `${words.slice(0, 97)}...` : words}"`;
}
const isBroken = (c: ClaimResult): boolean => c.checker === "command" && c.evidence.startsWith("cannot start");
const isFailure = (c: ClaimResult): boolean => c.verdict === "refuted" || (c.verdict === "unproven" && !isBroken(c));

export function lessonsFrom(state: RunState, events: RunEvent[], repoName: string, date: string): string[] {
  const of = <K extends RunEvent["kind"]>(kind: K): Of<K>[] => events.filter((e): e is Of<K> => e.kind === kind);
  const gates = of("gate");
  const sessions = of("session");
  const broken: string[] = [];
  const repeated: string[] = [];
  const limits: string[] = [];

  for (const id of new Set(gates.flatMap((g) => g.claims.map((c) => c.id)))) {
    const seen = gates.flatMap((g) => g.claims.filter((c) => c.id === id).map((claim) => ({ claim, seq: g.seq })));
    const last = seen.at(-1);
    if (!last) continue;
    const name = label(last.claim.claim, id);
    if (seen.some((s) => isBroken(s.claim))) {
      const end = last.claim.verdict === "verified" ? "It started and passed in a later round." : "It never passed.";
      broken.push(`the done command for ${name} could not start, so it proved nothing. ${end} Check that its tool is installed before approving a plan.`);
      continue;
    }
    const failures = seen.filter((s) => isFailure(s.claim));
    const lastFailure = failures.at(-1);
    if (failures.length < 2 || !lastFailure) continue;
    if (last.claim.verdict !== "verified") {
      const tried = [...new Set(of("governor").map((g) => g.decision).filter((d) => d !== "stop" && d !== "ask"))];
      repeated.push(`the check ${name} failed in ${failures.length} rounds and never passed${tried.length > 0 ? ` (tried: ${tried.join(", ")})` : ""}.`);
      continue;
    }
    // What changed between the last failure and the pass is what fixed it.
    const between = <T extends { seq: number }>(e: T): boolean => e.seq > lastFailure.seq && e.seq < last.seq;
    const how = of("governor").filter(between).at(-1)?.decision;
    const model = sessions.filter((s) => between(s) && s.role === "builder" && s.ok).at(-1)?.model;
    const steps = of("plan.extended").filter(between).flatMap((e) => e.nodes).map((n) => label(n.title, n.id)).slice(0, 2);
    const fix = [
      how === "switch" ? "switching model" : how === "replan" ? "a new plan" : how === "repair" ? "another repair" : "more work",
      model ? `on ${model}` : "", steps.length > 0 ? `(${steps.join(", ")})` : ""
    ].filter(Boolean).join(" ");
    repeated.push(`the check ${name} failed in ${failures.length} rounds; what came before it passed was ${fix}.`);
  }

  for (const [id, node] of state.nodes) {
    const failed = sessions.filter((s) => s.role === "builder" && s.node === id && (s.failure?.kind === "timeout" || s.failure?.kind === "error"));
    if (failed.length < 2) continue;
    const kinds = [...new Set(failed.map((s) => (s.failure?.kind === "timeout" ? "ran out of time" : "ended in an error")))].join(" or ");
    const end = node.status === "done" ? `finished${node.model ? ` on ${node.model}` : ""}` : "was never finished";
    repeated.push(`${failed.length} sessions on the step ${label(node.node.title, id)} ${kinds}; it ${end}.`);
  }

  for (const lab of new Set(of("lab.limited").map((e) => e.lab))) {
    const first = of("lab.limited").find((e) => e.lab === lab);
    if (!first) continue;
    const cause = sessions.filter((s) => s.lab === lab && s.seq < first.seq && s.failure).at(-1)?.failure?.kind;
    const what = cause === "auth" ? "could not be used (sign-in or credit)" : "hit its usage limit";
    const next = sessions.find((s) => s.seq > first.seq && s.ok);
    const then = !next ? "no other session finished after that" : next.lab === lab ? "the run went on with it later" : `the run went on with ${next.model} (${next.lab})`;
    limits.push(`${lab} ${what} part-way through; ${then}.`);
  }

  // One of each kind first, so three similar failures do not hide a limit.
  const lists = [repeated, limits, broken];
  const ordered = [0, 1, 2].flatMap((i) => lists.flatMap((l) => l[i] ?? []));
  return ordered.slice(0, LIMIT).map((text) => `[observed] ${date} ${repoName}: ${text}`);
}

// The loop governor: what to do when the check says no. Pure, so every path is tested.
// It counts rounds without progress, not rounds: a run that fixes something each time may carry on.
import type { ClaimResult, GovernorDecision, RunState } from "../types.ts";

export const MAX_ROUNDS = 6;
export const MAX_REPLANS = 2;

export const failing = (claims: ClaimResult[]): ClaimResult[] => claims.filter((c) => c.verdict === "refuted" || c.verdict === "unproven");

/** A claim nobody got to because a command failed first is still not met, so it counts here. */
const unmet = (claims: ClaimResult[]) => claims.filter((c) => c.verdict !== "verified").length;

/** Check rounds in a row, ending now, that did not get below the fewest failures seen before them. */
export function roundsWithoutProgress(counts: number[]): number {
  let best = Infinity;
  let stuck = 0;
  for (const n of counts) {
    if (n < best) {
      best = n;
      stuck = 0;
    } else stuck++;
  }
  return stuck;
}

export function decide(state: RunState): GovernorDecision {
  const rounds = state.gates.slice(state.gatesBefore);
  const last = rounds.at(-1);
  const names = last ? failing(last.claims).map((c) => c.id).join(", ") : "";
  // "Could not tell" twice says something about the claim, not the work. More building cannot settle that; a person can.
  const before = rounds.at(-2)?.claims ?? [];
  const open = last ? failing(last.claims) : [];
  const unsettled = (c: ClaimResult) => c.verdict === "unproven" && c.checker !== "command" && before.some((b) => b.id === c.id && b.verdict === "unproven");
  if (open.length > 0 && open.every(unsettled)) return { action: "ask", reason: `the checker found nothing wrong, but twice could not tell: ${names}` };
  if (rounds.length >= MAX_ROUNDS) return { action: "stop", reason: `${MAX_ROUNDS} check rounds used and still failing: ${names}` };
  const stuck = roundsWithoutProgress(rounds.map((r) => unmet(r.claims)));
  if (stuck === 0) return { action: "repair", reason: rounds.length > 1 ? `fewer failures than before; still failing: ${names}` : `failing: ${names}` };
  if (stuck === 1) return { action: "switch", reason: `the last fix did not help; try another model on: ${names}` };
  if (stuck === 2 && state.replans < MAX_REPLANS) return { action: "replan", reason: `two fixes did not help, so the approach is wrong for: ${names}` };
  return { action: "stop", reason: `repeated fixes, another model and a new plan did not fix: ${names}` };
}

/** Steps that can never run need a new plan, not another try. */
export function decideBlocked(state: RunState, blocked: { id: string; reason: string }[]): GovernorDecision {
  const why = blocked.map((b) => `${b.id}: ${b.reason}`).join("; ");
  if (state.replans < MAX_REPLANS) return { action: "replan", reason: `steps cannot run (${why})` };
  return { action: "stop", reason: `steps cannot run after ${MAX_REPLANS} new plans (${why})` };
}

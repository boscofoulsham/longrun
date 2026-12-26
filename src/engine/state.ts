// Pure functions: fold the event log into the state of a run, and say what can happen next.
// Resume after a crash is nothing special: fold the same log, and any step without node.done runs again.
import type { NodeState, PlanNode, RunEvent, RunState } from "../types.ts";

export function emptyState(): RunState {
  return {
    status: "planning", goal: "", type: "", title: "", base: "", branch: "",
    plan: null, planHash: null, approved: false,
    nodes: new Map(), gates: [], gatesBefore: 0, replans: 0, governor: [], limited: new Map(),
    spent: { sessions: 0, tokens: 0, unknownSessions: 0, costUsd: 0, activeMs: 0 },
    result: null,
  };
}

/** After these a run stands still until a person acts, so the time until the next event is not working time. */
export const RESTING = new Set<RunEvent["kind"]>(["plan.proposed", "run.finished"]);
const STOPPED = new Set(["done", "failed", "needs_you", "paused", "cancelled"]);

export function foldEvents(events: RunEvent[]): RunState {
  const s = emptyState();
  let previous: RunEvent | null = null;
  for (const e of events) {
    // Time spent waiting for a person, or switched off, is not working time.
    if (previous && !RESTING.has(previous.kind) && e.kind !== "run.approved" && e.kind !== "run.resumed") {
      s.spent.activeMs += Math.max(0, Date.parse(e.at) - Date.parse(previous.at));
    }
    apply(s, e);
    previous = e;
  }
  return s;
}

function addNode(s: RunState, node: PlanNode, seq: number): void {
  s.nodes.set(node.id, { node, status: "pending", attempts: 0, addedAt: seq });
}

/** A failed step is made good by a step that ran because it failed, or by a repair or new plan that came later. */
export function replaced(s: RunState, id: string): boolean {
  const at = s.nodes.get(id)?.failedAt ?? Infinity;
  return [...s.nodes.values()].some((m) => m.status === "done" && (m.node.when?.node === id || m.addedAt > at));
}

/** Gives failed steps another go, and with them the steps that were skipped because of it. */
function retryFailed(s: RunState): void {
  const again = [...s.nodes.values()].filter((n) => n.status === "failed" && !replaced(s, n.node.id));
  for (let n = again.shift(); n; n = again.shift()) {
    Object.assign(n, { status: "pending", attempts: 0 });
    const id = n.node.id;
    again.push(...[...s.nodes.values()].filter((m) => m.status === "skipped" && !m.dropped && (m.node.when?.node === id || m.node.needs.includes(id))));
  }
}

function change(s: RunState, id: string, patch: Partial<NodeState>): void {
  const n = s.nodes.get(id);
  if (n) Object.assign(n, patch);
}

function apply(s: RunState, e: RunEvent): void {
  switch (e.kind) {
    case "run.created":
      Object.assign(s, { goal: e.goal, type: e.type, base: e.base, branch: e.branch, title: e.title });
      return;
    case "plan.proposed":
      if (s.approved) return; // the approved plan is final
      s.plan = e.plan;
      s.planHash = e.hash;
      s.type = e.plan.type;
      s.nodes.clear();
      for (const n of e.plan.nodes) addNode(s, n, e.seq);
      s.status = "awaiting_approval";
      return;
    case "run.approved":
      if (e.hash !== s.planHash) return;
      s.approved = true;
      s.status = "running";
      return;
    case "run.resumed":
      // Someone may have signed in or topped up since. A lab that is still out says so again at once.
      s.limited.clear();
      if (STOPPED.has(s.status) || !s.approved) {
        // A person chose to go again, so the budget and the governor start afresh.
        s.spent = emptyState().spent;
        s.gatesBefore = s.gates.length;
        s.replans = 0;
        s.governor = [];
        s.result = null;
        retryFailed(s);
      }
      // Being cut off is not the step's fault, so it does not use up one of its tries.
      for (const n of s.nodes.values()) if (n.status === "running") Object.assign(n, { status: "pending", attempts: n.attempts - 1 });
      s.status = s.approved ? "running" : s.plan ? "awaiting_approval" : "planning";
      return;
    case "session":
      s.spent.sessions++;
      if (e.usage.known) s.spent.tokens += e.usage.inputTokens + e.usage.outputTokens;
      else s.spent.unknownSessions++;
      s.spent.costUsd += e.usage.costUsd ?? 0;
      return;
    case "node.started":
      change(s, e.node, { status: "running", attempts: e.attempt, model: e.model });
      s.status = "running";
      return;
    case "node.done":
      change(s, e.node, { status: "done", commit: e.commit, summary: e.summary, outcome: e.outcome });
      return;
    case "node.failed":
      change(s, e.node, { status: e.final ? "failed" : "pending", lastFailure: e.reason, failedAt: e.seq });
      return;
    case "node.skipped":
      change(s, e.node, { status: "skipped", summary: e.reason });
      return;
    case "plan.extended":
      for (const id of e.drop) if (s.nodes.get(id)?.status !== "done") change(s, id, { status: "skipped", summary: e.reason, dropped: true });
      for (const n of e.nodes) addNode(s, n, e.seq);
      if (e.by === "replan") s.replans++;
      return;
    case "gate":
      s.gates.push({ round: e.round, claims: e.claims, passed: e.passed });
      return;
    case "governor":
      s.governor.push({ decision: e.decision, reason: e.reason });
      return;
    case "lab.limited":
      s.limited.set(e.lab, e.until);
      return;
    case "run.finished":
      s.status = e.status;
      s.result = e.result;
      return;
    case "note":
      return;
  }
}

export interface Next {
  ready: PlanNode[];
  skip: { id: string; reason: string }[];
  /** Steps that can never start because something they need failed. */
  blocked: { id: string; reason: string }[];
}

const over = (n: NodeState | undefined) => n !== undefined && (n.status === "done" || n.status === "failed" || n.status === "skipped");

/** What each pending step is waiting for. A skipped need counts as met, unless every need was skipped. */
export function nextSteps(s: RunState): Next {
  const out: Next = { ready: [], skip: [], blocked: [] };
  for (const { node, status } of s.nodes.values()) {
    if (status !== "pending") continue;
    const needs = node.needs.map((id) => s.nodes.get(id));
    const w = node.when;
    const branch = w ? s.nodes.get(w.node) : undefined;

    if (w && over(branch)) {
      const wanted = w.is ?? "done";
      const word = branch?.outcome ?? null;
      if (branch?.status !== wanted || (w.outcome !== undefined && word?.toLowerCase() !== w.outcome.toLowerCase())) {
        out.skip.push({ id: node.id, reason: `"${w.node}" ended ${branch?.status}${word ? ` (${word})` : ""}, and this step only runs on ${wanted}${w.outcome ? ` (${w.outcome})` : ""}` });
        continue;
      }
    }
    const failed = node.needs.filter((id) => s.nodes.get(id)?.status === "failed" && id !== w?.node);
    if (failed.length > 0) {
      out.blocked.push({ id: node.id, reason: `it needs ${failed.join(", ")}, which failed` });
      continue;
    }
    if (needs.length > 0 && !w && needs.every((n) => n?.status === "skipped")) {
      out.skip.push({ id: node.id, reason: "every step it needs was skipped" });
      continue;
    }
    if (needs.every(over) && (!w || over(branch))) out.ready.push(node);
  }
  // A step behind a blocked step is blocked too.
  for (let grew = true; grew; ) {
    grew = false;
    const stuck = new Set(out.blocked.map((b) => b.id));
    for (const { node, status } of s.nodes.values()) {
      const behind = [...node.needs, ...(node.when ? [node.when.node] : [])].find((id) => stuck.has(id));
      if (status === "pending" && behind && !stuck.has(node.id)) {
        out.blocked.push({ id: node.id, reason: `it waits for ${behind}, which cannot run` });
        grew = true;
      }
    }
  }
  return out;
}

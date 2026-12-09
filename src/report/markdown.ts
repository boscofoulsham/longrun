// Markdown run report. The view model is shared with the HTML renderer.
import type { CheckRun, RoleCost, RoundRecord, RunSummary } from "../core/types.ts";
import type { SpanRecord } from "../trace/types.ts";

export type Role = "planner" | "worker" | "evaluator" | "run";

export interface TimelineEntry {
  label: string;
  role: Role;
  startOffsetMs: number;
  durationMs: number;
  failed: boolean;
}

export interface ReportModel {
  estimated: boolean;
  runStartNs: bigint | undefined;
  runEndNs: bigint | undefined;
  timeline: TimelineEntry[];
}

const NS_PER_MS = 1_000_000n;

function roleOf(span: SpanRecord): Role {
  const attrRole = span.attributes["longrun.role"];
  if (attrRole === "planner" || attrRole === "worker" || attrRole === "evaluator") return attrRole;
  const name = span.attributes["gen_ai.agent.name"] ?? "";
  const prefix = name.split(":")[0];
  if (prefix === "planner" || prefix === "worker" || prefix === "evaluator") return prefix;
  return "run";
}

export function buildModel(spans: SpanRecord[]): ReportModel {
  const estimated = spans.some((s) => s.attributes["longrun.cost_estimated"] === true);
  const agents = spans.filter((s) => s.name === "invoke_agent");
  const root = agents.find((s) => s.parent_span_id === null);
  const all = root ? [root] : spans;
  let startNs: bigint | undefined;
  let endNs: bigint | undefined;
  for (const s of all) {
    if (startNs === undefined || s.start_time_unix_nano < startNs) startNs = s.start_time_unix_nano;
    if (endNs === undefined || s.end_time_unix_nano > endNs) endNs = s.end_time_unix_nano;
  }
  const base = startNs ?? 0n;
  const timeline = agents
    .filter((s) => s.parent_span_id !== null)
    .sort((a, b) => (a.start_time_unix_nano < b.start_time_unix_nano ? -1 : a.start_time_unix_nano > b.start_time_unix_nano ? 1 : 0))
    .map((s) => ({
      label: s.attributes["gen_ai.agent.name"] ?? "agent",
      role: roleOf(s),
      startOffsetMs: Number((s.start_time_unix_nano - base) / NS_PER_MS),
      durationMs: Number((s.end_time_unix_nano - s.start_time_unix_nano) / NS_PER_MS),
      failed: Boolean(s.attributes["error.type"]),
    }));
  return { estimated, runStartNs: startNs, runEndNs: endNs, timeline };
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/** Span length for the timeline: scripted runs finish in under a millisecond, which "0ms" misrepresents. */
export function formatSpan(ms: number): string {
  return ms < 1 ? "<1 ms" : formatDuration(ms);
}

export function formatCost(usd: number, estimated: boolean): string {
  return `$${usd.toFixed(4)}${estimated ? " (est.)" : ""}`;
}

/** True for replay and scripted runs where no session reported any cost: "$0.0000" would read as a measured zero. */
export function costNotApplicable(summary: RunSummary): boolean {
  if (summary.backend !== "replay" && summary.backend !== "scripted") return false;
  const roles = [summary.totals, summary.costByRole.planner, summary.costByRole.worker, summary.costByRole.evaluator];
  const sessions = summary.rounds.flatMap((r) => r.workers);
  return roles.every((c) => c.costUsd === 0) && sessions.every((w) => w.costUsd === 0);
}

/** The relay reports no tokens or cost at all (another agent answers each session), so its cost is unreported, not $0. */
export function costUnreported(summary: RunSummary): boolean {
  return summary.backend === "relay";
}

/**
 * The one rule for printing a cost that is not a measured figure: the relay sees no usage, and replay or
 * scripted sessions with no recorded cost called no model. Returns null when the figure itself should be printed.
 */
export function unmeasuredCostLabel(backend: string, usd: number): string | null {
  if (backend === "relay") return "unreported (relay)";
  if ((backend === "replay" || backend === "scripted") && usd === 0) return `n/a (${backend})`;
  return null;
}

export function costText(summary: RunSummary, usd: number, estimated: boolean): string {
  if (costUnreported(summary)) return unmeasuredCostLabel(summary.backend, usd) ?? formatCost(usd, estimated);
  return costNotApplicable(summary) ? `n/a (${summary.backend})` : formatCost(usd, estimated);
}

/** Time per role for the cost table, from the same trace spans as the timeline; falls back to the summary without a trace. */
export function roleTimeMs(summary: RunSummary, model: ReportModel, role: string): number {
  if (model.timeline.length === 0) {
    return role === "total" ? summary.totals.durationMs : (summary.costByRole[role as "planner" | "worker" | "evaluator"]?.durationMs ?? 0);
  }
  const spans = (r: string): number => model.timeline.filter((t) => t.role === r).reduce((a, t) => a + t.durationMs, 0);
  // Planning has its own trace file, so the run trace usually holds no planner spans: use the summary's time then.
  const planner = model.timeline.some((t) => t.role === "planner") ? spans("planner") : (summary.costByRole.planner?.durationMs ?? 0);
  if (role === "planner") return planner;
  if (role === "total") return planner + model.timeline.filter((t) => t.role !== "planner").reduce((a, t) => a + t.durationMs, 0);
  return spans(role);
}

/** Evidence and worker notes are agent text: collapsed to one line and cut to a few lines' worth. */
export function clip(text: string, max = 400): string {
  const t = oneLine(text);
  return t.length > max ? `${t.slice(0, max)}...` : t;
}

export interface FailureNote {
  checkId: string;
  evidence: string;
  notes: string;
}

export function failureNotes(round: RoundRecord): FailureNote[] {
  return round.verdicts
    .filter((v) => v.final !== "pass")
    .map((v) => ({ checkId: v.checkId, evidence: clip(v.evidence), notes: clip(v.notesForWorker) }));
}

export const INTEGRITY_WARNING =
  "Warning: the run stopped because something an untrusted step could change was not as the harness left it. Do not trust this run's result until the problems below are understood.";

export function formatTokens(n: number): string {
  return Math.round(n).toLocaleString("en-GB");
}

/** Agent-written text is untrusted data: collapsed to one line, otherwise left as written. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function cell(text: string): string {
  return oneLine(text).replace(/\|/g, "\\|");
}

function checkTable(rows: { id: string; harness: string; evaluator: string; final: string }[]): string[] {
  const out = ["| Check | Harness | Evaluator | Final |", "| --- | --- | --- | --- |"];
  for (const r of rows) out.push(`| ${cell(r.id)} | ${cell(r.harness)} | ${cell(r.evaluator)} | ${cell(r.final)} |`);
  return out;
}

export function roundCheckRows(round: RoundRecord): { id: string; harness: string; evaluator: string; final: string }[] {
  return round.verdicts.map((v) => ({ id: v.checkId, harness: v.harness, evaluator: v.evaluator, final: v.final }));
}

export function mergeCheckRows(checks: CheckRun[]): { id: string; harness: string; evaluator: string; final: string }[] {
  return checks.map((c) => ({ id: c.checkId, harness: c.passed ? "pass" : "fail", evaluator: "n/a", final: c.passed ? "pass" : "fail" }));
}

export const PROVENANCE_NOTE: Record<string, string> = {
  replay: "Replayed from a recording: no model was called in this run.",
  scripted: "Scripted agents: no model was called in this run.",
};
export const VERDICT_LEGEND = "Harness: the harness ran the check itself. Evaluator: a separate agent's verdict. Final: pass only if both passed.";
export const MERGE_NA_NOTE = "n/a in the evaluator column: the evaluator does not run at merge; the harness re-runs every check.";

export function roleRows(summary: RunSummary): { role: string; cost: RoleCost }[] {
  return [
    { role: "planner", cost: summary.costByRole.planner },
    { role: "worker", cost: summary.costByRole.worker },
    { role: "evaluator", cost: summary.costByRole.evaluator },
    { role: "total", cost: summary.totals },
  ];
}

export function violationText(v: RoundRecord["violations"][number]): string {
  return `${v.workerId} (session ${v.session}, ${v.reason}): ${v.paths.join(", ")}`;
}

export function renderMarkdown(summary: RunSummary, spans: SpanRecord[]): string {
  const model = buildModel(spans);
  const L: string[] = [];
  L.push(`# longrun report: ${cell(summary.runId)}`, "");
  L.push(`- Goal: ${oneLine(summary.goal)}`);
  L.push(`- Status: ${summary.status}`);
  L.push(`- Stop reason: ${summary.stopReason}`);
  L.push(`- Duration: ${formatDuration(summary.durationMs)}`);
  L.push(`- Total cost: ${costText(summary, summary.totals.costUsd, model.estimated)}`);
  L.push(`- Backend: ${oneLine(summary.backend)}`);
  L.push(`- Integration branch: ${oneLine(summary.integrationBranch)} (base ${summary.baseCommit.slice(0, 7)})`, "");
  const note = PROVENANCE_NOTE[summary.backend];
  if (note) L.push(`**${note}**`, "");
  if (summary.integrity) {
    const g = summary.integrity;
    L.push("## Integrity failure", "", `**${INTEGRITY_WARNING}**`, "");
    L.push(`- Stopped after step: ${oneLine(g.step)}`);
    L.push(`- Branches restored: ${g.restored.length > 0 ? g.restored.map(oneLine).join(", ") : "none"}`);
    L.push("- Problems:");
    for (const p of g.problems) L.push(`  - ${clip(p)}`);
    L.push("");
  }

  L.push("## Rounds", "");
  if (summary.rounds.length === 0) L.push("No rounds were run.", "");
  let legend = false;
  for (const round of summary.rounds) {
    L.push(`### Round ${round.round}: ${round.passed ? "passed" : "failed"}`, "");
    if (round.verdicts.length > 0) {
      L.push(...checkTable(roundCheckRows(round)), "");
      if (!legend) L.push(`_${VERDICT_LEGEND}_`, "");
      legend = true;
      const fails = failureNotes(round);
      if (fails.length > 0) {
        L.push("Not passing:", "");
        for (const f of fails) L.push(`- ${cell(f.checkId)}: evidence: ${f.evidence || "none"}; notes for the worker: ${f.notes || "none"}`);
        L.push("");
      }
    } else L.push("No check verdicts were recorded.", "");
    L.push(`Evaluator: ${round.evaluatorOk ? oneLine(round.evaluatorSummary) || "no summary" : "did not return a usable reply"}`, "");
    if (round.violations.length > 0) {
      L.push("Ownership violations:", "");
      for (const v of round.violations) L.push(`- ${oneLine(violationText(v))}`);
      L.push("");
    }
    L.push(`Merge order: ${round.mergeOrder.length > 0 ? round.mergeOrder.map(oneLine).join(", ") : "none"}`, "");
  }

  L.push("## Cost by role", "");
  L.push("| Role | Sessions | Tokens in | Tokens out | Cache tokens | Cost | Time |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const { role, cost } of roleRows(summary)) {
    L.push(
      `| ${role} | ${cost.sessions} | ${formatTokens(cost.inputTokens)} | ${formatTokens(cost.outputTokens)} | ${formatTokens(cost.cacheTokens ?? 0)} | ${costText(summary, cost.costUsd, model.estimated)} | ${formatSpan(roleTimeMs(summary, model, role))} |`,
    );
  }
  L.push("");

  L.push("## Timeline", "");
  if (model.timeline.length === 0) L.push("No trace spans were found for this run.", "");
  else {
    for (const t of model.timeline) {
      L.push(`- +${formatDuration(t.startOffsetMs)}: ${oneLine(t.label)} (${t.role}), ${formatSpan(t.durationMs)}${t.failed ? ", failed" : ""}`);
    }
    L.push("");
  }

  if (summary.merge) {
    const m = summary.merge;
    L.push("## Merge", "");
    L.push(`Merged into ${oneLine(m.into)} at ${m.commit.slice(0, 7)}: ${m.passed ? "final checks passed" : "final checks failed"}.`, "");
    if (m.checks.length > 0) L.push(...checkTable(mergeCheckRows(m.checks)), "", `_${MERGE_NA_NOTE}_`, "");
  }
  return L.join("\n");
}

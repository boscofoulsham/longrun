// Self-contained HTML run report: inline CSS, no scripts, no external requests.
import type { RunSummary } from "../core/types.ts";
import type { SpanRecord } from "../trace/types.ts";
import {
  buildModel,
  clip,
  costText,
  failureNotes,
  INTEGRITY_WARNING,
  roleTimeMs,
  formatDuration,
  formatSpan,
  formatTokens,
  MERGE_NA_NOTE,
  mergeCheckRows,
  oneLine,
  PROVENANCE_NOTE,
  roleRows,
  roundCheckRows,
  VERDICT_LEGEND,
  violationText,
} from "./markdown.ts";

function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const CSS = `
:root{--bg:#fff;--fg:#1b1f24;--muted:#59636e;--line:#d0d7de;--planner:#8250df;--worker:#0969da;--evaluator:#bf8700;--run:#59636e;--fail:#cf222e;--pass:#1a7f37}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#8d96a0;--line:#30363d;--planner:#a371f7;--worker:#58a6ff;--evaluator:#d29922;--run:#8d96a0;--fail:#ff7b72;--pass:#3fb950}}
body{background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem}
h1,h2,h3{line-height:1.25}h2{border-bottom:1px solid var(--line);padding-bottom:.25rem;margin-top:2rem}
table{border-collapse:collapse;margin:.5rem 0 1rem}th,td{border:1px solid var(--line);padding:.25rem .6rem;text-align:left}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.pass{color:var(--pass)}.fail{color:var(--fail)}.muted{color:var(--muted)}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.2rem 1rem}dt{color:var(--muted)}dd{margin:0}
.tl{display:grid;grid-template-columns:14rem 1fr;gap:.25rem .75rem;align-items:center;font-size:13px}
.tl .label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.track{position:relative;height:14px;background:var(--line);border-radius:3px;opacity:.9}
.bar{position:absolute;top:0;bottom:0;border-radius:3px;min-width:2px}
.bar.planner{background:var(--planner)}.bar.worker{background:var(--worker)}.bar.evaluator{background:var(--evaluator)}.bar.run{background:var(--run)}
.legend span{margin-right:1rem}.legend i{display:inline-block;width:.8rem;height:.8rem;border-radius:2px;margin-right:.3rem;vertical-align:-1px}
`;

function verdictClass(v: string): string {
  return v === "pass" ? "pass" : v === "fail" || v === "missing" ? "fail" : "muted";
}

function checkTable(rows: { id: string; harness: string; evaluator: string; final: string }[]): string {
  const body = rows
    .map(
      (r) =>
        `<tr><td>${esc(r.id)}</td><td class="${verdictClass(r.harness)}">${esc(r.harness)}</td><td class="${verdictClass(r.evaluator)}">${esc(r.evaluator)}</td><td class="${verdictClass(r.final)}">${esc(r.final)}</td></tr>`,
    )
    .join("");
  return `<table><thead><tr><th>Check</th><th>Harness</th><th>Evaluator</th><th>Final</th></tr></thead><tbody>${body}</tbody></table>`;
}

export function renderHtml(summary: RunSummary, spans: SpanRecord[]): string {
  const model = buildModel(spans);
  const h: string[] = [];
  h.push(`<h1>longrun report: ${esc(summary.runId)}</h1>`);
  h.push("<dl>");
  const head: [string, string][] = [
    ["Goal", oneLine(summary.goal)],
    ["Status", summary.status],
    ["Stop reason", summary.stopReason],
    ["Duration", formatDuration(summary.durationMs)],
    ["Total cost", costText(summary, summary.totals.costUsd, model.estimated)],
    ["Backend", oneLine(summary.backend)],
    ["Integration branch", `${oneLine(summary.integrationBranch)} (base ${summary.baseCommit.slice(0, 7)})`],
  ];
  for (const [k, v] of head) h.push(`<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`);
  h.push("</dl>");
  const note = PROVENANCE_NOTE[summary.backend];
  if (note) h.push(`<p><strong>${esc(note)}</strong></p>`);
  if (summary.integrity) {
    const g = summary.integrity;
    h.push("<h2>Integrity failure</h2>", `<p class="fail"><strong>${esc(INTEGRITY_WARNING)}</strong></p>`);
    h.push(`<p>Stopped after step: ${esc(oneLine(g.step))}<br>Branches restored: ${esc(g.restored.length > 0 ? g.restored.map(oneLine).join(", ") : "none")}</p>`);
    h.push("<p>Problems:</p><ul>", ...g.problems.map((p) => `<li>${esc(clip(p))}</li>`), "</ul>");
  }

  h.push("<h2>Rounds</h2>");
  if (summary.rounds.length === 0) h.push("<p>No rounds were run.</p>");
  let legend = false;
  for (const round of summary.rounds) {
    h.push(`<h3>Round ${round.round}: <span class="${round.passed ? "pass" : "fail"}">${round.passed ? "passed" : "failed"}</span></h3>`);
    if (round.verdicts.length > 0) {
      h.push(checkTable(roundCheckRows(round)));
      if (!legend) h.push(`<p class="muted">${esc(VERDICT_LEGEND)}</p>`);
      legend = true;
      const fails = failureNotes(round);
      if (fails.length > 0) {
        h.push("<p>Not passing:</p><ul>");
        for (const f of fails) h.push(`<li>${esc(f.checkId)}: evidence: ${esc(f.evidence || "none")}; notes for the worker: ${esc(f.notes || "none")}</li>`);
        h.push("</ul>");
      }
    } else h.push("<p>No check verdicts were recorded.</p>");
    const ev = round.evaluatorOk ? oneLine(round.evaluatorSummary) || "no summary" : "did not return a usable reply";
    h.push(`<p>Evaluator: ${esc(ev)}</p>`);
    if (round.violations.length > 0) {
      h.push("<p>Ownership violations:</p><ul>");
      for (const v of round.violations) h.push(`<li>${esc(oneLine(violationText(v)))}</li>`);
      h.push("</ul>");
    }
    h.push(`<p>Merge order: ${esc(round.mergeOrder.length > 0 ? round.mergeOrder.map(oneLine).join(", ") : "none")}</p>`);
  }

  h.push("<h2>Cost by role</h2>");
  h.push(
    '<table><thead><tr><th>Role</th><th class="num">Sessions</th><th class="num">Tokens in</th><th class="num">Tokens out</th><th class="num">Cache tokens</th><th class="num">Cost</th><th class="num">Time</th></tr></thead><tbody>',
  );
  for (const { role, cost } of roleRows(summary)) {
    h.push(
      `<tr><td>${esc(role)}</td><td class="num">${cost.sessions}</td><td class="num">${formatTokens(cost.inputTokens)}</td><td class="num">${formatTokens(cost.outputTokens)}</td><td class="num">${formatTokens(cost.cacheTokens ?? 0)}</td><td class="num">${esc(costText(summary, cost.costUsd, model.estimated))}</td><td class="num">${esc(formatSpan(roleTimeMs(summary, model, role)))}</td></tr>`,
    );
  }
  h.push("</tbody></table>");

  h.push("<h2>Timeline</h2>");
  if (model.timeline.length === 0) h.push("<p>No trace spans were found for this run.</p>");
  else {
    const spanEnd = Math.max(1, ...model.timeline.map((t) => t.startOffsetMs + t.durationMs));
    const totalMs =
      model.runStartNs !== undefined && model.runEndNs !== undefined ? Math.max(spanEnd, Number((model.runEndNs - model.runStartNs) / 1_000_000n)) : spanEnd;
    h.push('<p class="legend muted"><span><i style="background:var(--planner)"></i>planner</span><span><i style="background:var(--worker)"></i>worker</span><span><i style="background:var(--evaluator)"></i>evaluator</span></p>');
    h.push('<div class="tl">');
    for (const t of model.timeline) {
      const left = ((t.startOffsetMs / totalMs) * 100).toFixed(2);
      const width = ((t.durationMs / totalMs) * 100).toFixed(2);
      const title = `${t.label}: +${formatDuration(t.startOffsetMs)}, ${formatSpan(t.durationMs)}${t.failed ? ", failed" : ""}`;
      h.push(
        `<div class="label" title="${esc(oneLine(title))}">${esc(oneLine(t.label))}</div><div class="track"><div class="bar ${t.role}" style="left:${left}%;width:${width}%"></div></div>`,
      );
    }
    h.push("</div>");
  }

  if (summary.merge) {
    const m = summary.merge;
    h.push("<h2>Merge</h2>");
    h.push(`<p>Merged into ${esc(oneLine(m.into))} at ${esc(m.commit.slice(0, 7))}: ${m.passed ? "final checks passed" : "final checks failed"}.</p>`);
    if (m.checks.length > 0) h.push(checkTable(mergeCheckRows(m.checks)), `<p class="muted">${esc(MERGE_NA_NOTE)}</p>`);
  }

  return `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><title>longrun report: ${esc(summary.runId)}</title>
<style>${CSS}</style></head><body>
${h.join("\n")}
</body></html>
`;
}

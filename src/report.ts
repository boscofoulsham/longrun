// The report a person reads after a run, and the short status line. Every number comes from the event log.
import type { RunEvent, RunState } from "./types.ts";

const time = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);
const count = (n: number) => n.toLocaleString("en-GB");
const cell = (s: string) => s.replace(/\s+/g, " ").replaceAll("|", "\\|").slice(0, 240);

const HEAD: Record<string, string> = {
  done: "Finished and checked", failed: "Not finished", needs_you: "Needs you", paused: "Paused, can carry on",
  cancelled: "Cancelled", running: "Running", checking: "Checking", awaiting_approval: "Waiting for your approval", planning: "Planning",
};

interface Row { role: string; model: string; sessions: number; ms: number; tokens: number; cached: number; unknown: number }

export function usageRows(events: RunEvent[]): Row[] {
  const rows = new Map<string, Row>();
  for (const e of events) {
    if (e.kind !== "session") continue;
    const key = `${e.role} ${e.model}`;
    const r = rows.get(key) ?? { role: e.role, model: e.model, sessions: 0, ms: 0, tokens: 0, cached: 0, unknown: 0 };
    r.sessions++;
    r.ms += e.durationMs;
    if (e.usage.known) {
      r.tokens += e.usage.inputTokens + e.usage.outputTokens;
      r.cached += e.usage.cachedTokens;
    } else r.unknown++;
    rows.set(key, r);
  }
  return [...rows.values()];
}

export function renderReport(id: string, s: RunState, events: RunEvent[], diffStat: string, warnings: string[]): string {
  const out: string[] = [`# ${HEAD[s.status] ?? s.status}: ${s.title}`, "", s.result ?? "", ""];
  const gate = s.gates.at(-1);
  if (gate) {
    out.push(`## Checks (round ${gate.round})`, "", "| Claim | Verdict | Checked by | Evidence |", "| --- | --- | --- | --- |");
    for (const c of gate.claims) out.push(`| ${cell(c.claim)} | ${c.verdict} | ${cell(c.checker)} | ${cell(c.evidence)} |`);
    out.push("");
  }
  out.push("## Steps", "");
  for (const n of s.nodes.values()) out.push(`- **${n.node.title}** (${n.node.id}): ${n.status}${n.model ? `, ${n.model}` : ""}${n.summary ? `. ${cell(n.summary)}` : n.lastFailure ? `. ${cell(n.lastFailure)}` : ""}`);
  const turns = events.filter((e) => e.kind === "governor" || e.kind === "lab.limited" || e.kind === "note");
  if (turns.length > 0) {
    out.push("", "## What changed along the way", "");
    for (const e of turns) out.push(e.kind === "governor" ? `- Governor: ${e.decision}, ${cell(e.reason)}` : e.kind === "lab.limited" ? `- ${e.lab} rested until ${e.until}: ${cell(e.message)}` : e.kind === "note" ? `- ${cell(e.text)}` : "");
  }
  const rows = usageRows(events);
  if (rows.length > 0) {
    out.push("", "## Time and usage", "", "| Who | Model | Sessions | Time | New tokens | Cached tokens |", "| --- | --- | --- | --- | --- | --- |");
    for (const r of rows) out.push(`| ${r.role} | ${r.model} | ${r.sessions} | ${time(r.ms)} | ${r.unknown === r.sessions ? "not reported" : count(r.tokens)}${r.unknown > 0 && r.unknown < r.sessions ? ` (${r.unknown} not reported)` : ""} | ${count(r.cached)} |`);
    out.push("", `Working time ${time(s.spent.activeMs)}. New tokens are uncached input plus output.`);
  }
  if (diffStat) out.push("", "## Files changed", "", "```text", diffStat.trim(), "```");
  if (s.approved) out.push("", "## Use it", "", "```bash", `git merge ${s.branch}`, "```", "", "longrun does not merge, send, post or pay for anything itself.");
  if (warnings.length > 0) out.push("", "## Warnings", "", ...warnings.map((w) => `- ${cell(w)}`));
  out.push("", `Run ${id}.`, "");
  return out.join("\n");
}

/** `working`: a process on this machine is on it now. Undefined when nobody looked. */
export function renderStatus(id: string, s: RunState, working?: boolean): string {
  const nodes = [...s.nodes.values()];
  const done = nodes.filter((n) => n.status === "done" || n.status === "skipped").length;
  const running = nodes.filter((n) => n.status === "running").map((n) => n.node.id);
  const stopped = working === false && ["running", "checking", "planning"].includes(s.status);
  const lines = [`${id}  ${stopped ? "Stopped part way" : (HEAD[s.status] ?? s.status)}  ${s.title}`, `  steps ${done}/${nodes.length}${running.length ? `, now: ${running.join(", ")}` : ""}; checks run: ${s.gates.length}; ${time(s.spent.activeMs)}, ${s.spent.sessions > 0 && s.spent.unknownSessions === s.spent.sessions ? "tokens not reported" : `${count(s.spent.tokens)} new tokens`}`];
  if (s.result) lines.push(`  ${s.result}`);
  if (s.status === "awaiting_approval") lines.push(`  next: longrun approve ${id}`);
  if (stopped) lines.push(`  nothing on this machine is working on it. Unless another machine is: longrun resume ${id}`);
  // A run can come from somebody else's clone, so nothing in it may steer the terminal.
  return lines.join("\n").replace(/[^\P{Cc}\n]/gu, "");
}

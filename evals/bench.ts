// The proof: the same tasks with a plain agent, with longrun, and with longrun minus one part at a time.
//   node evals/bench.ts --out <dir> --model claude:sonnet --arms plain,full,-planner --tasks all --repeats 2 --jobs 4
// Every arm gets the same one sentence, the same files and the same model. Graders are never in the agent's folder.
import { spawn } from "node:child_process";
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import { getAdapter } from "../src/adapters/index.ts";
import { loadConfig, resolveModel } from "../src/config.ts";
import { usageRows } from "../src/report.ts";
import type { RunEvent } from "../src/types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const { values: o } = parseArgs({
  options: {
    out: { type: "string" }, model: { type: "string", default: "claude:sonnet" }, checker: { type: "string" }, arms: { type: "string", default: "plain,full" },
    tasks: { type: "string", default: "all" }, repeats: { type: "string", default: "1" }, jobs: { type: "string", default: "3" }, minutes: { type: "string", default: "60" }, brief: { type: "string" }, from: { type: "string", default: "1" }, "kill-after": { type: "string" },
  },
});
if (!o.out) throw new Error("--out <dir> is needed");
const out = resolve(o.out);
await mkdir(out, { recursive: true });

export interface Row {
  task: string; arm: string; repeat: number; model: string; score: number; passed: boolean; missed: string[];
  status: string; seconds: number; sessions: number; newTokens: number; cachedTokens: number; outputTokens: number; costUsd: number; steps: number; checks: number; governor: string[]; error?: string;
}

function sh(argv: string[], cwd: string, timeoutMs: number, env = process.env): Promise<{ code: number | null; out: string }> {
  return new Promise((done) => {
    const c = spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
    let text = "";
    c.stdout.on("data", (d: Buffer) => { text += d.toString(); });
    c.stderr.on("data", (d: Buffer) => { text += d.toString(); });
    c.on("close", (code) => done({ code, out: text }));
    c.on("error", (e) => done({ code: null, out: String(e) }));
  });
}

const killAfter = o["kill-after"] ? Number(o["kill-after"]) * 1000 : 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The machine dies: kill -9 everything working inside these folders. */
async function pullThePlug(prefixes: string[]): Promise<void> {
  for (const pid of (await readdir("/proc")).filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid)) {
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => "");
    if (!prefixes.some((p) => cwd.startsWith(p))) continue;
    try { process.kill(Number(pid), "SIGKILL"); } catch { /* already gone */ }
  }
}

/** Waits for the first builder to start, lets it work for `killAfter`, then pulls the plug. */
async function crash(work: string, over: () => boolean): Promise<void> {
  const runs = join(work, ".longrun", "runs");
  for (let started = 0; !over(); await sleep(500)) {
    const id = (await readdir(runs).catch(() => []))[0];
    if (!started && id && (await readFile(join(runs, id, "events.jsonl"), "utf8").catch(() => "")).includes('"kind":"node.started"')) started = Date.now();
    if (started && Date.now() - started > killAfter) return pullThePlug([work, join(tmpdir(), `longrun-${id}`)]);
  }
}

async function one(task: string, arm: string, repeat: number): Promise<Row> {
  const spec = parse(await readFile(join(here, "tasks", task, "task.yaml"), "utf8")) as { goal: string; type: string };
  const dir = await mkdtemp(join(tmpdir(), "bench-"));
  const work = join(dir, "repo");
  await cp(join(here, "tasks", task, "repo"), work, { recursive: true });
  await sh(["bash", "-c", "git init -q -b main && git add -A && git -c user.name=bench -c user.email=bench@example.invalid commit -qm start"], work, 60_000);
  const minutes = Number(o.minutes);
  const row: Row = { task, arm, repeat, model: o.model!, score: 0, passed: false, missed: [], status: "", seconds: 0, sessions: 0, newTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, steps: 0, checks: 0, governor: [] };
  const kept = join(out, `${task}.${arm}.${repeat}`);
  await rm(kept, { recursive: true, force: true });
  await mkdir(kept, { recursive: true });
  const began = Date.now();
  if (arm === "plain") {
    const ref = resolveModel(loadConfig(work), o.model!);
    if (killAfter) setTimeout(() => void pullThePlug([work]), killAfter).unref();
    const r = await getAdapter(ref.adapter).run(ref, { role: "builder", prompt: spec.goal, cwd: work, access: "write", timeoutMs: minutes * 60_000, logFile: join(kept, "session.log") });
    Object.assign(row, { status: r.ok ? "said done" : `failed: ${r.failure?.kind}`, sessions: 1, newTokens: r.usage.inputTokens + r.usage.outputTokens, cachedTokens: r.usage.cachedTokens, outputTokens: r.usage.outputTokens, costUsd: r.usage.costUsd ?? 0 });
    await writeFile(join(kept, "reply.md"), r.text);
  } else {
    const without = arm === "full" ? [] : ["--without", arm.replace(/^-/, "").replaceAll("-", ",")];
    if (o.brief && !arm.includes("memory")) {
      await mkdir(join(work, ".longrun", "commonplace"), { recursive: true });
      await cp(resolve(o.brief), join(work, ".longrun", "commonplace", "brief.md"));
    }
    const cli = join(here, "..", "src", "cli.ts");
    let over = false;
    if (killAfter) void crash(work, () => over);
    let r = await sh([process.execPath, cli, spec.goal, "--yes", "--repo", work, "--model", o.model!, ...(o.checker ? ["--checker", o.checker] : []), "--type", spec.type, "--minutes", o.minutes!, ...without],
      work, (minutes + 5) * 60_000, { ...process.env, HOME: process.env["HOME"] });
    over = true;
    if (killAfter && r.code === null) r = await sh([process.execPath, cli, "resume", "--repo", work], work, (minutes + 5) * 60_000);
    await writeFile(join(kept, "output.txt"), r.out);
    const runs = join(work, ".longrun", "runs");
    const id = (await readdir(runs).catch(() => []))[0];
    if (id) {
      await cp(join(runs, id), join(kept, "run"), { recursive: true });
      const events = (await readFile(join(runs, id, "events.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as RunEvent);
      const end = events.findLast((e) => e.kind === "run.finished");
      row.status = end?.kind === "run.finished" ? end.status : `exit ${r.code}`;
      for (const u of usageRows(events)) {
        row.sessions += u.sessions;
        row.newTokens += u.tokens;
        row.cachedTokens += u.cached;
      }
      for (const e of events) {
        if (e.kind === "session") {
          row.outputTokens += e.usage.outputTokens;
          row.costUsd += e.usage.costUsd ?? 0;
        }
        if (e.kind === "node.done") row.steps++;
        if (e.kind === "gate") row.checks++;
        if (e.kind === "governor") row.governor.push(e.decision);
      }
      const co = await sh(["git", "checkout", "-q", "--detach", `longrun/${id}`], work, 60_000);
      if (co.code !== 0) row.error = co.out.slice(0, 200);
    } else row.error = r.out.slice(-300);
  }
  row.seconds = Math.round((Date.now() - began) / 1000);
  const g = await sh([process.execPath, join(here, "tasks", task, "grade.mjs"), work], here, 120_000);
  try {
    const graded = JSON.parse(g.out.slice(g.out.indexOf("{"))) as { score: number; passed: boolean; points: { name: string; ok: boolean }[] };
    Object.assign(row, { score: graded.score, passed: graded.passed, missed: graded.points.filter((p) => !p.ok).map((p) => p.name) });
  } catch {
    row.error = `grader: ${g.out.slice(0, 200)}`;
  }
  await rm(join(work, ".longrun"), { recursive: true, force: true });
  await rm(join(work, ".git"), { recursive: true, force: true });
  await cp(work, join(kept, "result"), { recursive: true, filter: (p) => !p.includes("node_modules") && !p.includes("__pycache__") });
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  await appendFile(join(out, "rows.jsonl"), `${JSON.stringify(row)}\n`);
  console.log(`${task} ${arm} #${repeat}: score ${row.score.toFixed(2)}${row.passed ? " PASS" : ""}, ${row.status}, ${row.seconds}s, ${row.newTokens} new tokens${row.error ? `, ${row.error}` : ""}`);
  return row;
}

const all = (await readdir(join(here, "tasks"), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const tasks = o.tasks === "all" ? all : o.tasks!.split(",");
const queue: [string, string, number][] = [];
for (let r = Number(o.from); r < Number(o.from) + Number(o.repeats); r++) for (const t of tasks) for (const a of o.arms!.split(",")) queue.push([t, a, r]);
await Promise.all(Array.from({ length: Number(o.jobs) }, async () => {
  for (let next = queue.shift(); next; next = queue.shift()) await one(...next).catch((e: unknown) => console.log(`${next!.join(" ")} crashed: ${String(e)}`));
}));

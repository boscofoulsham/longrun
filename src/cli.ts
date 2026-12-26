#!/usr/bin/env node
// Commands. Each one is thin: open the run, build the engine, call it, print plainly.
import { spawn } from "node:child_process";
import { openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.ts";
import { Engine, Interrupted } from "./engine/run.ts";
import { foldEvents } from "./engine/state.ts";
import { connectCommonplace } from "./links/commonplace.ts";
import { renderPlan } from "./plan.ts";
import { renderStatus } from "./report.ts";
import { Router } from "./router.ts";
import { fetchRuns, openRun, runsOnOrigin } from "./store/checkpoint.ts";
import { Git } from "./store/git.ts";
import { listRuns, newRunId, RunLog } from "./store/log.ts";
import type { Part, RunState } from "./types.ts";

const HELP = `longrun: give it one sentence, approve the plan once, come back to checked work.

  longrun "<goal>"                 write a plan and ask for your approval
  longrun approve [run]            approve the plan and run it to the end
  longrun change <run> "<words>"   ask for a different plan before approving
  longrun resume [run]             carry on after a crash, a pause or a failure, on any machine
  longrun status [run]             where it is (--json for programs)
  longrun report [run]             the full report
  longrun cancel <run>             drop a run
  longrun models                   which models are ready to use here

Options
  --model <id>       the model that builds: auto, claude, codex, gemini, your own id, or id:model
  --checker <id>     the model that checks (default: another lab's, where possible)
  --type <name>      code, research, growth, document, or your own (default: worked out from the goal)
  --yes              approve the plan without asking
  --background       keep running after this command returns
  --push             save the work and the run state to origin after every step
  --minutes, --tokens, --sessions <n>   budgets
  --parallel <n>     most steps at once
  --without <parts>  switch parts off: planner, checker, parallel, governor, memory, router
  --repo <dir>       the folder to work in (default: here)
  --config <file>    a settings file to use instead of longrun.yaml

One line in longrun.yaml changes the model for good:  model: codex
`;

const PARTS: Part[] = ["planner", "checker", "parallel", "governor", "memory", "router"];
const COMMANDS = new Set(["approve", "change", "resume", "status", "report", "cancel", "models", "help"]);
const EXIT: Record<string, number> = { done: 0, failed: 1, cancelled: 1, needs_you: 3, paused: 3, awaiting_approval: 0 };

class Usage extends Error {}

function number(name: string, v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Usage(`--${name} needs a number above 0, not "${v}"`);
  return n;
}

async function main(argv: string[]): Promise<number> {
  const { values: o, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      model: { type: "string" }, checker: { type: "string" }, planner: { type: "string" }, type: { type: "string" }, repo: { type: "string" }, config: { type: "string" },
      minutes: { type: "string" }, tokens: { type: "string" }, sessions: { type: "string" }, parallel: { type: "string" }, without: { type: "string" },
      yes: { type: "boolean" }, background: { type: "boolean" }, push: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  const [first, ...rest] = positionals;
  if (o.help || first === undefined || first === "help") {
    process.stdout.write(HELP);
    return first === undefined && !o.help ? 2 : 0;
  }
  const command = COMMANDS.has(first) ? first : "new";
  if (command === "new" && rest.length > 0) throw new Usage(`put the goal in quotes: longrun "${positionals.join(" ")}"`);
  if (command === "new" && !/\s/.test(first.trim())) throw new Usage(`"${first}" is not a command, and a goal needs at least a few words. See longrun --help`);

  const off = (o.without ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  const wrong = off.find((p) => !PARTS.includes(p as Part));
  if (wrong) throw new Usage(`--without does not know "${wrong}". Parts: ${PARTS.join(", ")}`);
  const asked = resolve(o.repo ?? ".");
  const found = await Git.find(asked);
  const dir = found?.repo ?? asked;
  const minutes = number("minutes", o.minutes), tokens = number("tokens", o.tokens), sessions = number("sessions", o.sessions), parallel = number("parallel", o.parallel);
  const config = loadConfig(dir, {
    ...(o.model ? { model: o.model } : {}), ...(o.checker ? { checker: o.checker } : {}), ...(o.planner ? { planner: o.planner } : {}),
    ...(minutes ? { minutes } : {}), ...(tokens ? { tokens } : {}), ...(sessions ? { sessions } : {}), ...(parallel ? { parallel } : {}),
    ...(o.push ? { push: true } : {}), ...(off.length ? { off: off as Part[] } : {}), ...(o.config ? { configFile: resolve(o.config) } : {}),
  });

  if (command === "models") {
    const router = await Router.create(config);
    for (const a of router.availability()) console.log(`${a.ok ? "ready    " : "not ready"}  ${a.ref.id} (${a.ref.lab}, ${a.ref.adapter})${a.ok ? "" : `: ${a.reason}`}`);
    return router.availability().some((a) => a.ok) ? 0 : 1;
  }

  // Only a new goal may create a repository or its first commit.
  if (command !== "new" && !found) throw new Usage(`${dir} is not a git repository, so it has no runs`);
  const git = found && command !== "new" ? found : await Git.ensureRepo(dir);
  // Runs are never committed to the project itself, so these came with the repository and not from its owner.
  if ((await git.run(["ls-files", "--", ".longrun/runs"])).stdout.length > 0) throw new Usage(`${dir} has run folders committed under .longrun/runs. longrun does not trust those. Remove them from git first`);
  if (command !== "new") await fetchRuns(git);
  const find = async (id: string | undefined): Promise<RunLog> => {
    const wanted = id ?? (await listRuns(git.repo))[0];
    if (wanted) return openRun(git, wanted, (line) => console.error(line));
    const there = await runsOnOrigin(git);
    throw new Usage(there.length > 0 ? `no run has been opened here yet. Name one from origin: ${there.slice(0, 5).join(", ")}` : `there are no runs in ${git.repo} yet`);
  };

  if (command === "status" || command === "report") {
    const ids = rest[0] || command === "report" ? [rest[0]] : [...new Set([...(await listRuns(git.repo)), ...(await runsOnOrigin(git))])].sort().reverse().slice(0, 10);
    if (ids.length === 0) console.log("no runs yet");
    for (const id of ids) {
      const log = await find(id);
      const s = foldEvents(log.events());
      const working = (await log.worker()) !== null;
      if (command === "report") console.log(await readFile(join(log.dir, "report.md"), "utf8").catch(() => renderStatus(log.id, s, working)));
      else if (o.json) console.log(JSON.stringify({ id: log.id, status: s.status, working, title: s.title, branch: s.branch, result: s.result, spent: s.spent, steps: [...s.nodes.values()].map((n) => ({ id: n.node.id, status: n.status, model: n.model })), checks: s.gates.at(-1)?.claims ?? [] }));
      else console.log(renderStatus(log.id, s, working));
    }
    return 0;
  }

  if ((command === "change" && rest.length < 2) || (command === "cancel" && rest.length < 1)) throw new Usage(`see longrun --help for how to use ${command}`);
  let log = command === "new" ? await RunLog.create(git.repo, newRunId()) : await find(rest[0]);
  if (command === "cancel") {
    await stopWorker(log);
    log = await RunLog.open(git.repo, log.id); // it wrote more before it stopped
  }
  if (o.background && command !== "new" && command !== "change" && command !== "cancel") return background(argv, log);

  const release = await log.lock();
  const stop = new AbortController();
  const onSignal = () => {
    if (stop.signal.aborted) process.exit(130); // asked twice
    console.error("\nstopping; saving what is done so far");
    stop.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const engine = new Engine({
      config, router: await Router.create(config), git, log, commonplace: connectCommonplace(config, git.repo), signal: stop.signal,
      say: (line) => console.error(`[${new Date().toTimeString().slice(0, 5)}] ${line}`),
    });
    if (command === "cancel") {
      await engine.cancel();
      return 0;
    }
    const before = engine.state();
    if (command === "resume" && !before.approved && before.plan && !o.yes) {
      console.log(`${renderPlan(before.plan, [])}\nThis plan is not approved yet. Next: longrun approve ${log.id}`);
      return EXIT["needs_you"]!;
    }
    if (command === "new" || command === "change" || (command === "resume" && !before.plan)) {
      await engine.plan(command === "new" ? first : before.goal, o.type ?? null, command === "change" ? rest.slice(1).join(" ") : "");
      const s = engine.state();
      const proposed = log.events().findLast((e) => e.kind === "plan.proposed");
      console.log(renderPlan(s.plan!, proposed?.kind === "plan.proposed" ? proposed.notes : []));
      if (!o.yes && !(await askYes())) {
        console.log(`\nNothing has been built. Next: longrun approve ${log.id}`);
        return 0;
      }
    }
    if (o.background) {
      await engine.approve("the person");
      await release();
      return background(["resume", log.id, ...flagsOnly(argv)], log);
    }
    await engine.approve(o.yes ? "--yes" : "the person");
    const s = await engine.execute(command === "resume" ? "asked to resume" : "started again");
    if (stop.signal.aborted) {
      console.log(`Stopped. Carry on with: longrun resume ${log.id}`);
      return 130;
    }
    return ending(log, s);
  } catch (err) {
    if (err instanceof Interrupted) {
      console.log(`Stopped. Carry on with: longrun resume ${log.id}`);
      return 130;
    }
    throw err;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await release().catch(() => undefined);
  }
}

/** Asks the process working on this run to stop, and waits for it to save and let go. */
async function stopWorker(log: RunLog): Promise<void> {
  const pid = await log.worker();
  if (pid === null) return;
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 100 && (await log.worker()) !== null; i++) await new Promise((r) => setTimeout(r, 200));
}

function ending(log: RunLog, s: RunState): number {
  console.log(`\n${s.result ?? s.status}\nReport: ${join(log.dir, "report.md")}`);
  return EXIT[s.status] ?? 1;
}

async function askYes(): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question("\nApprove this plan and start? [y/N] ");
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

const flagsOnly = (argv: string[]): string[] => {
  const { tokens } = parseArgs({ args: argv, allowPositionals: true, strict: false, tokens: true, options: { yes: { type: "boolean" }, background: { type: "boolean" }, push: { type: "boolean" }, json: { type: "boolean" } } });
  const takesValue = new Set(["model", "checker", "planner", "repo", "config", "minutes", "tokens", "sessions", "parallel", "without"]);
  const out: string[] = [];
  for (const t of tokens) {
    if (t.kind !== "option" || t.name === "background" || t.name === "yes" || t.name === "type") continue;
    out.push(`--${t.name}`);
    if (takesValue.has(t.name)) out.push(t.value ?? argv[t.index + 1] ?? "");
  }
  return out;
};

/** The same command in its own process, so closing the chat or terminal does not end the run. */
function background(argv: string[], log: RunLog): number {
  const out = openSync(join(log.dir, "background.log"), "a");
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...argv.filter((a) => a !== "--background")], { detached: true, stdio: ["ignore", out, out] });
  child.unref();
  console.log(`Running in the background. Look in with: longrun status ${log.id}`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (err: unknown) => {
    const e = err as NodeJS.ErrnoException;
    console.error(`longrun: ${e.message}`);
    if (process.env["LONGRUN_DEBUG"]) console.error(e.stack);
    process.exitCode = err instanceof Usage || e.code?.startsWith("ERR_PARSE_ARGS") ? 2 : 1;
  },
);

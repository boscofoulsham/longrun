// The loop. Everything it learns goes to the event log first, then the state is folded again from the log.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { stringify } from "yaml";
import { getAdapter } from "../adapters/index.ts";
import { stopOrphans } from "../adapters/process.ts";
import { checkBaseline, runCommand, runGate } from "../gate.ts";
import { guessJob, loadJobs } from "../jobs.ts";
import { lessonsFrom } from "../lessons.ts";
import { onlyPlainChecks, parsePlan, parseReplan, planHash, renderPlan, validatePlan } from "../plan.ts";
import { builderPrompt, parseOutcome, plannerPrompt, replanPrompt } from "../prompts.ts";
import { renderReport } from "../report.ts";
import type { PickInput, Router } from "../router.ts";
import { checkpoint } from "../store/checkpoint.ts";
import type { Git } from "../store/git.ts";
import { LiveRecord } from "../links/live.ts";
import type { RunLog } from "../store/log.ts";
import type { AgentRequest, AgentResult, Choice, ClaimResult, Commonplace, Config, EventBody, LiveStatus, Needs, Part, Plan, PlanNode, Role, RunState } from "../types.ts";
import { decide, decideBlocked, failing } from "./governor.ts";
import { foldEvents, nextSteps, replaced, RESTING } from "./state.ts";

const run = promisify(execFile);
const MINUTE = 60_000;
const NODE_TRIES = 2;
const CHECK_TIMEOUT = 10 * MINUTE;

export interface Deps {
  config: Config;
  router: Router;
  git: Git;
  log: RunLog;
  commonplace: Commonplace;
  say?: (line: string) => void;
  signal?: AbortSignal;
  /** Test seams. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Ends the run for now in a resumable way: a budget is used up, or every lab is out of usage. */
class Pause extends Error {}
/** longrun itself was told to stop. The log already holds everything, so nothing is written. */
export class Interrupted extends Error {}

/** Steps that failed for good and that nothing replaced, in words. */
const lostSteps = (s: RunState): string =>
  [...s.nodes.values()].filter((n) => n.status === "failed" && !replaced(s, n.node.id)).map((n) => `${n.node.title} (${n.lastFailure ?? "no reason"})`).join("; ");

const OFFLINE = " NOT ON ORIGIN: ";
const clash = (paths: string[]): string => `Your work is done, but another step changed the same lines. These files clash and may hold conflict markers: ${paths.join(", ")}. If one step deleted a file, decide whether it should be gone. Resolve them so both changes survive, and remove every marker.`;

export class Engine {
  private readonly d: Deps;
  private record: LiveRecord | null = null;
  /** What was last said about updates that did not arrive. */
  private told = "";
  private mergeQueue: Promise<unknown> = Promise.resolve();
  private saving: Promise<void> = Promise.resolve();
  private brief = "";
  /** Why the newest save did not work, or "". */
  unsaved = "";

  constructor(deps: Deps) {
    this.d = deps;
  }

  state(): RunState {
    return foldEvents(this.d.log.events());
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private on(part: Part): boolean {
    return !this.d.config.off.includes(part);
  }

  private get workRoot(): string {
    // Two clones on one machine must not share a folder.
    return join(tmpdir(), `longrun-${this.d.log.id}-${createHash("sha256").update(this.d.git.repo).digest("hex").slice(0, 6)}`);
  }

  // ---------- telling people ----------

  private async add(body: EventBody): Promise<void> {
    await this.d.log.append(body);
    const line = describe(body);
    if (!line) return;
    this.d.say?.(line);
    if (!this.record || body.kind === "run.finished") return; // the handback says how it ended
    if (body.kind === "gate") {
      for (const c of body.claims) {
        await this.record.update({ event: { kind: "check", text: `${c.verdict}: ${c.claim}`, data: { claim: c.claim, verdict: c.verdict, evidence: c.evidence, checker: c.checker } } });
      }
      return;
    }
    const kind = body.kind === "governor" || body.kind === "run.approved" || body.kind === "plan.extended" ? "decision" : body.kind === "node.failed" || body.kind === "lab.limited" ? "error" : "progress";
    await this.record.update({ event: { kind, text: line } });
  }

  private async live(status: LiveStatus, needs: Needs | null = null): Promise<void> {
    await this.record?.update({ status, needs });
  }

  private async openLive(title: string): Promise<void> {
    if (!this.on("memory")) return;
    this.record ??= await LiveRecord.open(this.d.commonplace, this.d.log, {
      title, repo: basename(this.d.git.repo), agent: "longrun",
      chat_url: process.env["LONGRUN_CHAT_URL"] ?? null, parent_id: process.env["LONGRUN_PARENT_RUN"] ?? null,
    });
  }

  /** Before longrun stops for any reason: the live record is brought up to date, or the person is told it is not. */
  private async settleLive(): Promise<void> {
    await this.record?.settle();
    this.tellLive();
  }

  /** Says what the memory server does not have, once. */
  tellLive(): void {
    const behind = (this.record?.behind() ?? []).map((line) => `warning: ${line}`).join("\n");
    if (behind && behind !== this.told) this.d.say?.(behind);
    this.told = behind;
  }

  /** Saves the run to git, one save at a time. After every step, so a lost machine loses at most the steps in progress. */
  private save(): Promise<void> {
    this.saving = this.saving.then(async () => {
      const warning = await checkpoint(this.d.git, this.d.log, this.d.config.push, this.state().branch);
      if (warning && warning !== this.unsaved) this.d.say?.(`warning: ${warning}`);
      this.unsaved = warning ?? "";
    });
    return this.saving;
  }

  // ---------- sessions, budgets and failover ----------

  private minutesLeft(): number {
    const s = this.state();
    const last = this.d.log.events().at(-1);
    const sinceLast = last && !RESTING.has(last.kind) ? Math.max(0, this.now() - Date.parse(last.at)) : 0;
    return this.d.config.budget.minutes - (s.spent.activeMs + sinceLast) / MINUTE;
  }

  private checkBudget(): void {
    if (this.d.signal?.aborted) throw new Interrupted("stopped");
    const { budget } = this.d.config;
    const { spent } = this.state();
    if (this.minutesLeft() <= 0) throw new Pause(`the time budget is used up (${budget.minutes} minutes)`);
    if (spent.tokens >= budget.tokens) throw new Pause(`the token budget is used up (${spent.tokens} of ${budget.tokens})`);
    if (spent.sessions >= budget.sessions) throw new Pause(`the session budget is used up (${budget.sessions})`);
  }

  private async wait(ms: number): Promise<void> {
    if (this.d.sleep) return this.d.sleep(ms);
    await new Promise<void>((done) => {
      const t = setTimeout(done, ms);
      this.d.signal?.addEventListener("abort", () => { clearTimeout(t); done(); }, { once: true });
    });
  }

  /** The model to use now. Waits for a reset when that fits in the budget, otherwise pauses the run. */
  private async choose(input: Omit<PickInput, "limited" | "now">): Promise<Choice> {
    for (;;) {
      this.checkBudget();
      const { limited } = this.state();
      const now = this.now();
      const choice = this.d.router.pick({ ...input, limited, now });
      if (choice) return choice;
      const reset = this.d.router.nextReset(limited, now);
      if (reset === null) {
        const why = this.d.router.availability().map((a) => `${a.ref.id}: ${a.ok ? "resting" : a.reason}`).join("; ");
        throw new Pause(`no model can be used (${why})`);
      }
      const ms = Math.max(1000, reset - now);
      if (ms / MINUTE >= this.minutesLeft()) {
        const said = this.d.log.events().filter((e) => e.kind === "lab.limited").filter((e) => limited.has(e.lab)).slice(-limited.size).map((e) => e.message).join("; ");
        throw new Pause(`no model can be used now, and the first comes back at ${new Date(reset).toISOString()}, past the time budget. What they said: ${said}`);
      }
      await this.add({ kind: "note", text: `every usable lab is out of usage; waiting until ${new Date(reset).toISOString()}` });
      await this.wait(ms);
    }
  }

  private async noteSession(role: Role, node: string | undefined, choice: Choice, r: AgentResult): Promise<void> {
    await this.add({ kind: "session", role, node, model: choice.ref.id, lab: choice.ref.lab, reason: choice.reason, ok: r.ok, usage: r.usage, durationMs: r.durationMs, failure: r.failure });
  }

  /** True when the failure means "use another lab"; the lab is then rested. */
  private async restLab(choice: Choice, r: AgentResult, busy: number): Promise<boolean> {
    const f = r.failure;
    if (!f) return false;
    const minutes = f.kind === "limit" ? 60 : f.kind === "auth" ? 24 * 60 : f.kind === "transient" && busy > 2 ? 10 : 0;
    if (minutes === 0) return false;
    const reset = f.resetsAt ? Date.parse(f.resetsAt) : NaN;
    const until = reset > this.now() ? reset : this.now() + minutes * MINUTE;
    await this.add({ kind: "lab.limited", lab: choice.ref.lab, until: new Date(until).toISOString(), message: `${choice.ref.id}: ${f.message.slice(0, 200)}` });
    return true;
  }

  /** One session, moving to another lab when one is out of usage. The prompt is rebuilt so a new model knows it took over. */
  private async session(
    pick: Omit<PickInput, "limited" | "now">, node: string | undefined,
    request: (previous: Choice | null) => Omit<AgentRequest, "timeoutMs" | "signal" | "logFile" | "role">,
    onChoice?: (c: Choice) => Promise<void>,
  ): Promise<{ choice: Choice; result: AgentResult }> {
    let previous: Choice | null = null;
    let busy = 0;
    for (;;) {
      const choice = await this.choose(pick);
      await onChoice?.(choice);
      const timeoutMs = Math.max(MINUTE / 2, Math.min(this.d.config.sessionMinutes, this.minutesLeft()) * MINUTE);
      const logFile = join(this.d.log.dir, "logs", `${String(this.d.log.events().length).padStart(4, "0")}-${pick.role}-${node ?? "run"}.log`);
      const result = await getAdapter(choice.ref.adapter).run(choice.ref, { ...request(previous), role: pick.role, timeoutMs, logFile, ...(this.d.signal ? { signal: this.d.signal } : {}) });
      if (this.d.signal?.aborted) throw new Interrupted("stopped");
      await this.noteSession(pick.role, node, choice, result);
      if (result.failure?.kind === "transient") busy++;
      if (await this.restLab(choice, result, busy)) {
        previous = choice;
        busy = 0;
        continue;
      }
      if (result.failure?.kind === "transient") {
        await this.wait(busy * 15_000);
        continue;
      }
      return { choice, result };
    }
  }

  // ---------- fresh checkouts ----------

  private async checkout(name: string, at: string, setup: string | undefined): Promise<string> {
    const dir = join(this.workRoot, name);
    // Only a step may carry on in what an earlier session left. Everything else has to start clean.
    if (!name.startsWith("step-")) await this.drop(name);
    await mkdir(this.workRoot, { recursive: true });
    await this.d.git.addWorktree(dir, at);
    if (setup && !(await this.d.git.isSetUp(dir))) {
      const r = await runCommand(setup, dir, CHECK_TIMEOUT, join(this.d.log.dir, "logs"), this.d.signal);
      if (this.d.signal?.aborted) throw new Interrupted("stopped");
      if (r.code !== 0) await this.add({ kind: "note", text: `setup "${setup}" failed in ${name} (exit ${r.code}): ${r.output.slice(-300)}` });
      await this.d.git.markSetUp(dir);
    }
    return dir;
  }

  private async drop(name: string): Promise<void> {
    await this.d.git.removeWorktree(join(this.workRoot, name)).catch(() => undefined);
  }

  // ---------- plan ----------

  /** From one sentence to a plan waiting for approval. `change` is what the person wants different. */
  async plan(goal: string, type: string | null, change = ""): Promise<Plan> {
    const { git, log, config } = this.d;
    await git.excludeLongrun();
    const jobs = await loadJobs(git.repo);
    if (type && !jobs.some((j) => j.name === type)) throw new Error(`unknown job type "${type}". Known: ${jobs.map((j) => j.name).join(", ")}. Add your own as .longrun/jobs/${type}.md`);
    const again = log.events().length > 0;
    if (!again) {
      const title = goal.length > 70 ? `${goal.slice(0, 67)}...` : goal;
      await log.append({ kind: "run.created", goal, type: type ?? "", base: await git.head(), branch: `longrun/${log.id}`, title });
    }
    const s = this.state();
    if (s.approved || s.status === "cancelled") throw new Error(`this run is ${s.approved ? "already approved, so its plan is fixed" : "cancelled"}. Start a new run instead.`);
    await stopOrphans(join(log.dir, "logs"));
    // The wait since last time was not work, and whoever had to sign in may have done so.
    const from = log.events().length;
    if (again) await this.add({ kind: "run.resumed", reason: change ? "asked for another plan" : "asked to resume" });
    if (change) await this.add({ kind: "note", text: `asked for a change to the plan: ${change}` });
    await this.openLive(s.title);
    await this.live("running");
    const wanted = type ?? s.type;
    const job = jobs.find((j) => j.name === wanted) ?? guessJob(goal, jobs, await git.files(s.base, 200));
    if (type && job.name !== type) throw new Error(`unknown job type "${type}". Known: ${jobs.map((j) => j.name).join(", ")}. Add your own as .longrun/jobs/${type}.md`);
    await this.loadBrief(goal);

    const plan = this.on("planner") ? await this.askForPlan(goal, job, change, s) : planWithoutPlanner(goal, job.name);
    const hidden = onlyPlainChecks(plan, this.on("checker"));
    const dir = await this.checkout("baseline", s.base, plan.setup);
    const notes = await checkBaseline(plan, dir, 2 * MINUTE, join(log.dir, "logs")).finally(() => this.drop("baseline"));
    if ((await run("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: git.repo, maxBuffer: 1 << 26 })).stdout.trim()) notes.push("Your folder has changes that are not committed. This run starts from the last commit, without them.");
    notes.push(...hidden, ...this.d.router.replaced());
    for (const e of log.events().slice(from)) if (e.kind === "note" && e.text.startsWith("setup ")) notes.push(e.text);
    if (jobs.some((j) => j.own && j.name === plan.type)) notes.push(`This repository brings its own "${plan.type}" job type. .longrun/jobs has what it tells the planner and the checker.`);
    const hash = planHash(plan);
    await this.add({ kind: "plan.proposed", plan, hash, notes });
    await log.writeFile("plan.md", renderPlan(plan, notes));
    await log.writeFile("plan.yaml", stringify(plan));
    await this.live("needs_you", { question: `Approve the plan for: ${s.title}?${plan.left_out?.length ? ` It leaves out: ${plan.left_out.join("; ")}` : ""}`, options: [`longrun approve ${log.id}`, `longrun change ${log.id} "what to change"`, `longrun cancel ${log.id}`], url: null });
    await this.settleLive();
    if (config.push) await git.createBranch(s.branch, s.base).catch(() => undefined);
    await this.save();
    return plan;
  }

  private async loadBrief(goal: string): Promise<void> {
    const file = join(this.d.log.dir, "brief.md");
    const saved = await readFile(file, "utf8").catch(() => null);
    this.brief = saved ?? (this.on("memory") ? await this.d.commonplace.brief(goal, 1500) : "");
    if (saved === null) await this.d.log.writeFile("brief.md", this.brief);
  }

  private async askForPlan(goal: string, job: Parameters<typeof plannerPrompt>[0]["job"], change: string, s: RunState): Promise<Plan> {
    const dir = await this.checkout("planning", s.base, undefined);
    try {
      let prompt = plannerPrompt({ goal, type: job.name, job, brief: this.brief, files: await this.d.git.files(s.base, 200), without: this.d.config.off });
      if (change && s.plan) prompt += `\n\nThe person read this plan and wants it changed.\nTheir words: ${JSON.stringify(change)}\nThe plan they read, as JSON:\n${JSON.stringify(s.plan)}\nReply with the whole new plan.`;
      let problem = "";
      for (let i = 0; i < 2; i++) {
        const extra = problem ? `\n\nYour last plan could not be used. Fix these problems and reply with the whole plan again:\n${problem}` : "";
        const { result } = await this.session({ role: "planner", type: job.name, difficulty: "hard" }, undefined, () => ({ prompt: prompt + extra, cwd: dir, access: "read" }));
        if (!result.ok) problem = `the session failed: ${result.failure?.message ?? "no reason given"}`;
        else {
          try {
            const plan = parsePlan(result.text);
            const wrong = validatePlan(plan);
            // Without a checker there is nobody to hand such a claim to, so the planner gets one chance to do better.
            if (!this.on("checker") && i === 0) wrong.push(...onlyPlainChecks(structuredClone(plan), false));
            if (wrong.length === 0) return { ...plan, goal };
            problem = wrong.join("\n");
          } catch (err) {
            problem = (err as Error).message;
          }
        }
        await this.add({ kind: "note", text: `the plan could not be used: ${problem.slice(0, 400)}` });
      }
      throw new Error(`the planner did not produce a usable plan twice. Last problem: ${problem}`);
    } finally {
      await this.drop("planning");
    }
  }

  async approve(by: string): Promise<void> {
    const s = this.state();
    if (s.status === "cancelled") await this.catchUp(s);
    if (s.status === "cancelled") throw new Error("this run was cancelled. Start a new run instead.");
    if (s.approved) return;
    if (!s.plan || !s.planHash) throw new Error("there is no plan to approve yet");
    await this.d.git.createBranch(s.branch, s.base).catch(async (err: unknown) => {
      if (!(await this.d.git.branchExists(s.branch))) throw err;
    });
    await this.openLive(s.title);
    await this.add({ kind: "run.approved", hash: s.planHash, by });
    await this.live("running");
    await this.save();
  }

  /** A run that ended while the memory server was away, or was killed before it had said so: put it right now. */
  private async catchUp(s: RunState): Promise<void> {
    const changed = async (name: string): Promise<number> => (await stat(join(this.d.log.dir, name)).catch(() => null))?.mtimeMs ?? 0;
    const unreported = (await changed("report.md")) < (await changed("events.jsonl")); // the report is written after the ending
    if ((await changed("live.jsonl")) > 0) {
      await this.openLive(s.title);
      await this.record?.ended(s.status === "done" ? "done" : "failed", s.result ?? "");
    }
    if (!this.record?.waiting() && !unreported) return;
    await this.settleLive();
    await this.writeReport();
    await this.save();
  }

  async cancel(): Promise<void> {
    const s = this.state();
    if (s.status === "done") throw new Error(`this run is already finished. Its work is on branch ${s.branch}`);
    await stopOrphans(join(this.d.log.dir, "logs"));
    await this.openLive(s.title);
    await this.finish("cancelled", "cancelled by a person");
    await this.cleanUp();
  }

  // ---------- the loop ----------

  /** Runs an approved plan to its end. Safe to call again after a crash, a pause or a failure. */
  async execute(reason = "resumed"): Promise<RunState> {
    const start = this.state();
    if (!start.approved) throw new Error("the plan is not approved yet");
    if (start.status === "done" || start.status === "cancelled") {
      await this.catchUp(start);
      if (this.d.config.push) await this.save(); // finished here, but perhaps never pushed
      const [told = "", late] = (start.result ?? "").split(OFFLINE);
      if (late === undefined || this.unsaved || !this.d.config.push) return start;
      await this.add({ kind: "run.finished", status: start.status, result: told });
      const report = await readFile(join(this.d.log.dir, "report.md"), "utf8").catch(() => "");
      await this.d.log.writeFile("report.md", report.replace(`${OFFLINE}${late}`, ""));
      await this.save();
      return this.state();
    }
    if (await this.d.git.isCheckedOut(start.branch)) throw new Error(`${start.branch} is checked out somewhere, and longrun needs to move it. Switch that checkout to another branch, then: longrun resume ${this.d.log.id}`);
    for (const n of start.nodes.values()) {
      if (n.status !== "done" || !n.commit || (await this.d.git.run(["merge-base", "--is-ancestor", n.commit, start.branch])).code === 0) continue;
      throw new Error(`step "${n.node.title}" is marked done, but its work is not on ${start.branch} here. It is probably on the machine that built it: resume the run there with --push`);
    }
    if ((await stopOrphans(join(this.d.log.dir, "logs"))) > 0) this.d.say?.("stopped a session left over from last time");
    await this.openLive(start.title);
    await this.loadBrief(start.goal);
    if (this.d.log.events().at(-1)?.kind !== "run.approved") {
      await this.add({ kind: "run.resumed", reason });
      await this.recoverMerged(start);
    }
    await this.live("running");
    try {
      while (!(await this.step()));
    } catch (err) {
      if (err instanceof Pause) await this.finish("paused", `Paused: ${err.message}. Everything so far is saved. Carry on with: longrun resume ${this.d.log.id}`);
      else if (err instanceof Interrupted) await this.save();
      else throw err;
    } finally {
      await this.cleanUp();
    }
    return this.state();
  }

  /** A crash can fall between moving the branch and writing node.done. The commit names its step, so nothing is built twice. */
  private async recoverMerged(s: RunState): Promise<void> {
    for (const n of s.nodes.values()) {
      if (n.status !== "running") continue;
      const commit = await this.d.git.findCommitByTrailer(s.branch, s.base, "Longrun-Step", n.node.id);
      if (!commit) continue;
      const outcome = await this.d.git.text(["show", "-s", "--format=%(trailers:key=Longrun-Outcome,valueonly)", commit]);
      await this.add({ kind: "node.done", node: n.node.id, commit, summary: "Finished just before longrun stopped; its summary was lost.", outcome: outcome.trim() || null, files: [] });
    }
  }

  /** One turn of the loop: run what is ready, or check, or decide. True when the run is over. */
  private async step(): Promise<boolean> {
    this.checkBudget();
    const s = this.state();
    const next = nextSteps(s);
    if (next.skip.length > 0) {
      for (const k of next.skip) await this.add({ kind: "node.skipped", node: k.id, reason: k.reason });
      return false;
    }
    if (next.ready.length > 0) {
      await this.buildReady();
      await this.save();
      return false;
    }
    if (next.blocked.length > 0) {
      return this.act(s, decideBlocked(s, next.blocked), []);
    }
    const claims = await this.check(s);
    await this.save();
    const bad = failing(claims);
    if (bad.length === 0) {
      const unchecked = claims.filter((c) => c.verdict === "skipped");
      const lost = lostSteps(s);
      if (lost) {
        await this.finish("needs_you", `Every check passed, but a planned step failed and nothing replaced it: ${lost}. Please look at branch ${s.branch}.`);
      } else if (unchecked.length === 0) {
        await this.finish("done", `${s.plan?.left_out?.length ? `Done, except what the plan left out: ${s.plan.left_out.join("; ")}.` : "Done."} All ${claims.length} checks passed. The work is on branch ${s.branch}.`);
      } else {
        await this.finish("needs_you", `The work is built, but nothing independent checked: ${unchecked.map((c) => c.claim).join("; ")}. Please look at branch ${s.branch}.`);
      }
      return true;
    }
    const after = this.state();
    const decision = this.on("governor") || after.gates.length >= 12 ? decide(after) : ({ action: "repair", reason: "the governor is off" } as const);
    return this.act(after, decision, bad);
  }

  private async act(s: RunState, decision: ReturnType<typeof decide>, bad: ClaimResult[]): Promise<boolean> {
    await this.add({ kind: "governor", decision: decision.action, reason: decision.reason });
    if (decision.action === "stop") {
      await this.finish("failed", `Stopped: ${decision.reason}. The work so far is on branch ${s.branch}.`);
      return true;
    }
    if (decision.action === "ask") {
      const lost = lostSteps(s);
      await this.finish("needs_you", `The checker twice could not confirm: ${bad.map((c) => `${c.claim} (${c.evidence.slice(0, 300)})`).join("; ")}.${lost ? ` These planned steps failed: ${lost}.` : ""} Please look at branch ${s.branch}.`);
      return true;
    }
    if (decision.action === "replan") {
      const added = await this.replan(s, decision.reason);
      if (added) return false;
      if (bad.length === 0) {
        await this.finish("failed", `Stopped: ${decision.reason}, and no usable new plan was found. The work so far is on branch ${s.branch}.`);
        return true;
      }
    }
    let n = 1;
    while (s.nodes.has(`fix-${n}`)) n++;
    const task = `The work is built but these checks failed. Find the cause of each, fix it, and prove it by running the command.\n${bad.map((c) => `- ${c.claim}\n  ${c.verdict} by ${c.checker}: ${c.evidence.slice(-1500)}`).join("\n")}`;
    await this.add({
      kind: "plan.extended", by: "repair", drop: [], reason: decision.reason,
      nodes: [{ id: `fix-${n}`, title: `Fix ${bad.map((c) => c.id).join(", ")}`, task, needs: [], difficulty: "hard", writes: [] }],
    });
    return false;
  }

  private async replan(s: RunState, why: string): Promise<boolean> {
    const dir = await this.checkout("replanning", await this.d.git.head(s.branch), undefined);
    try {
      const { result } = await this.session({ role: "planner", type: s.type, difficulty: "hard" }, undefined, () => ({ prompt: replanPrompt({ plan: s.plan!, state: s, why }), cwd: dir, access: "read" }));
      if (!result.ok) return false;
      // Whatever still waits on a failed step cannot run, so the new plan replaces it.
      const stuck = nextSteps(s).blocked.map((b) => b.id);
      const r = parseReplan(result.text, s, stuck);
      await this.add({ kind: "plan.extended", by: "replan", nodes: r.nodes, drop: r.drop, reason: r.reason });
      return r.nodes.length > 0 || stuck.length > 0; // without the stuck steps there may be nothing left to build
    } catch (err) {
      if (err instanceof Pause || err instanceof Interrupted) throw err;
      await this.add({ kind: "note", text: `the new plan could not be used: ${(err as Error).message.slice(0, 400)}` });
      return false;
    } finally {
      await this.drop("replanning");
    }
  }

  // ---------- building ----------

  /** Runs ready steps, starting newly ready ones as others finish, until none is running. */
  private async buildReady(): Promise<void> {
    const limit = this.on("parallel") ? this.d.config.parallel : 1;
    const active = new Map<string, Promise<void>>();
    let stop: unknown = null;
    for (;;) {
      if (!stop) {
        for (const node of nextSteps(this.state()).ready) {
          if (active.size >= limit) break;
          if (active.has(node.id)) continue;
          active.set(node.id, this.build(node).catch((err: unknown) => { stop ??= err; }).finally(() => active.delete(node.id)));
        }
      }
      if (active.size === 0) break;
      await Promise.race(active.values());
    }
    if (stop) throw stop;
  }

  private async build(node: PlanNode): Promise<void> {
    const { git } = this.d;
    const s = this.state();
    const plan = s.plan!;
    const attempt = (s.nodes.get(node.id)?.attempts ?? 0) + 1;
    const last = s.governor.at(-1)?.decision === "switch" && node.id.startsWith("fix-");
    // The model that was at work when the governor said "switch", whether or not its sessions finished.
    const log = this.d.log.events();
    const before = log.slice(0, log.findLastIndex((e) => e.kind === "governor" && e.decision === "switch") + 1);
    const lastBuilder = before.filter((e) => e.kind === "session").filter((e) => e.role === "builder").at(-1)?.model;
    // Marked running before anything slow, so the scheduler does not start it twice.
    await this.add({ kind: "node.started", node: node.id, attempt, model: "choosing" });
    const dir = await this.checkout(`step-${node.id}`, await git.head(s.branch), plan.setup);
    const earlier = [...s.nodes.values()].filter((n) => n.status === "done" && n.summary && (node.needs.includes(n.node.id) || node.when?.node === n.node.id || node.id.startsWith("fix-")))
      .map((n) => ({ id: n.node.id, title: n.node.title, summary: n.summary! }));
    const open = await git.openMerge(dir);
    const feedback = [s.nodes.get(node.id)?.lastFailure, open && clash(open.paths)].filter(Boolean).join("\n\n");
    // Files from a session that longrun or the machine cut off: whoever builds now must know they are there.
    const unmerged = await git.unmerged(dir, s.branch);
    const leftOver = [...(unmerged ? [`(all of commit ${unmerged.slice(0, 10)}, which you stand on)`] : []), ...(await git.changed(dir)).slice(0, 20)];

    const ignored = new Set(await git.ignored(dir));

    const ask = async (extra: string) => this.session(
      { role: "builder", type: s.type, difficulty: node.difficulty, ...(last && lastBuilder ? { exclude: [lastBuilder] } : {}) }, node.id,
      (previous) => ({
        prompt: builderPrompt({
          plan, node, earlier, brief: this.brief, feedback: extra, minutesLeft: Math.round(Math.min(this.d.config.sessionMinutes, this.minutesLeft())),
          takeover: previous ? `${previous.ref.id} started this step and ran out of usage part way.` : leftOver.length > 0 ? `An earlier session was cut off. Files it had changed: ${leftOver.join(", ")}` : null,
        }),
        cwd: dir, access: "write",
      }),
      async (c) => { await this.add({ kind: "node.started", node: node.id, attempt, model: c.ref.id }); },
    );

    let { result } = await ask(feedback);
    const undone = await git.restore(dir, plan.protect);
    if (undone.length > 0) await this.add({ kind: "note", text: `undid changes to protected files: ${undone.slice(0, 5).join(", ")}` });
    if (!result.ok) {
      const reason = `${result.failure?.kind ?? "error"}: ${result.failure?.message ?? "no reason given"}`.slice(0, 500);
      const final = attempt >= NODE_TRIES;
      // Work that exists is kept: the check decides whether it is good, not how the session ended.
      // An open clash is not finished work: a deletion on one side would be undone without a trace.
      if (!final || open || ((await git.changed(dir)).length === 0 && !unmerged)) {
        if (final && open) await git.updateRef(`refs/heads/${s.branch}-${node.id}`, open.own, "");
        await this.add({ kind: "node.failed", node: node.id, attempt, reason: final && open ? `${reason}. Its work clashes with another step's and is kept on branch ${s.branch}-${node.id}` : reason, final });
        if (final) await this.drop(`step-${node.id}`);
        return;
      }
      result = { ...result, text: `Stopped early (${reason}). The files hold what was finished.` };
    }
    let said = parseOutcome(result.text);
    if (undone.length > 0) said = { ...said, summary: `${said.summary}\nlongrun: undid changes to ${undone.slice(0, 5).join(", ")}, because the plan protects them. Put new files somewhere else.` };
    const files = await git.changed(dir);
    const lost = (await git.ignored(dir)).filter((p) => !ignored.has(p)).slice(0, 5);
    if (lost.length > 0) {
      const text = `git ignores ${lost.join(", ")}, so it is not part of the work. If it was asked for, change .gitignore or put it elsewhere`;
      await this.add({ kind: "note", text });
      said = { ...said, summary: `${said.summary}\nlongrun: ${text}.` };
    }
    const message = `${node.title}\n\nLongrun-Step: ${node.id}${said.outcome ? `\nLongrun-Outcome: ${said.outcome}` : ""}`;
    let commit: string | null;
    try {
      // Nothing new can still mean something to merge: longrun may have been stopped after the commit, before the merge.
      commit = (await git.commitAll(dir, message)) ?? (await git.unmerged(dir, s.branch));
    } catch (err) {
      // A crash in the middle of a merge can leave conflict markers. The next try is told about them.
      const reason = (err as Error).message.slice(0, 500);
      const final = attempt >= NODE_TRIES;
      await this.add({ kind: "node.failed", node: node.id, attempt, reason, final });
      if (final) await this.drop(`step-${node.id}`);
      return;
    }
    if (commit) {
      let merged = await this.merge(s.branch, commit, message);
      // Another step changed the same lines. Bring its work in here and let the builder sort it out.
      let conflicts: string[] | null = null;
      for (let i = 0; !merged.ok && i < 2; i++) {
        conflicts ??= await git.mergeInWorktree(dir, s.branch);
        if (conflicts.length > 0) {
          await this.add({ kind: "note", text: `${node.id} and another step changed the same lines in ${conflicts.join(", ")}` });
          const { result: again } = await ask(clash(conflicts));
          if (!again.ok) break; // nobody resolved it, and a deletion on one side leaves no marker to notice that by
          said = { ...said, summary: `${said.summary}\n${parseOutcome(again.text).summary}` };
          await git.restore(dir, plan.protect);
        }
        // Refused while markers are left, so a half-resolved file never reaches the branch.
        const fixed = await git.commitAll(dir, message).catch(() => null);
        if (!fixed) continue;
        commit = fixed;
        conflicts = null;
        merged = await this.merge(s.branch, commit, message);
      }
      if (!merged.ok) {
        const kept = `${s.branch}-${node.id}`;
        await git.updateRef(`refs/heads/${kept}`, commit, await git.head(`refs/heads/${kept}`).catch(() => ""));
        await this.add({ kind: "node.failed", node: node.id, attempt, reason: `its work clashes with another step's in ${merged.conflicts.join(", ")}. It is kept on branch ${kept}`, final: true });
        await this.drop(`step-${node.id}`);
        return;
      }
    }
    await this.add({ kind: "node.done", node: node.id, commit: commit ?? (await git.head(s.branch)), summary: said.summary, outcome: said.outcome, files });
    await this.drop(`step-${node.id}`);
    await this.save();
  }

  private merge(branch: string, commit: string, message: string): ReturnType<Git["mergeInto"]> {
    const turn = this.mergeQueue.then(async () => {
      if (await this.d.git.isCheckedOut(branch)) throw new Pause(`${branch} is checked out, and longrun needs to move it. Switch that checkout to another branch`);
      return this.d.git.mergeInto(branch, commit, message);
    });
    this.mergeQueue = turn.catch(() => undefined);
    return turn;
  }

  // ---------- checking ----------

  private async check(s: RunState): Promise<ClaimResult[]> {
    await this.live("checking");
    const plan = s.plan!;
    const round = s.gates.length + 1;
    const commit = await this.d.git.head(s.branch);
    const done = [...s.nodes.values()].filter((n) => n.status === "done");
    const builder = this.lastBuilder();
    const files = (await this.d.git.changedFiles(s.base, commit)).slice(0, 200);
    for (let busy = 0; ; ) {
      const checker = this.on("checker") ? await this.choose({ role: "checker", type: s.type, difficulty: "hard", ...(builder ? { avoidLab: builder.lab, builder: builder.model } : {}) }) : null;
      const dir = await this.checkout(`check-${round}`, commit, plan.setup);
      const out = await runGate({
        plan, dir, commit, files, checker, markscheme: this.d.config.markscheme,
        summary: done.map((n) => `${n.node.title}: ${n.summary ?? ""}`).join("\n").slice(0, 6000),
        builderLab: builder?.lab ?? "", builderModel: builder?.model ?? "",
        timeoutMs: Math.max(MINUTE, Math.min(this.d.config.sessionMinutes, this.minutesLeft()) * MINUTE),
        logDir: join(this.d.log.dir, "logs"), ...(this.d.signal ? { signal: this.d.signal } : {}),
      }).finally(() => this.drop(`check-${round}`));
      if (this.d.signal?.aborted) throw new Interrupted("stopped");
      let again = false;
      for (const x of out.sessions) {
        await this.noteSession("checker", undefined, x, x.result);
        if (x.result.failure?.kind === "transient") busy++;
        again ||= await this.restLab(x, x.result, busy);
      }
      if (again) {
        busy = 0;
        continue;
      }
      if (out.sessions.at(-1)?.result.failure?.kind === "transient") {
        await this.wait(busy * 15_000);
        continue;
      }
      const passed = out.claims.length > 0 && out.claims.every((c) => c.verdict === "verified");
      await this.add({ kind: "gate", round, commit, claims: out.claims, passed });
      // Work nobody could judge says nothing about who built it.
      if (passed || failing(out.claims).length > 0) await this.measure(s, passed);
      await this.live("running");
      return out.claims;
    }
  }

  private lastBuilder(): { model: string; lab: string } | null {
    const e = this.d.log.events().filter((x) => x.kind === "session").filter((x) => x.role === "builder" && x.ok).at(-1);
    return e ? { model: e.model, lab: e.lab } : null;
  }

  /** The builders of this round, and whether what they built passed. This is what the router learns from. */
  private async measure(s: RunState, passed: boolean): Promise<void> {
    const events = this.d.log.events();
    const from = events.findLastIndex((e, i) => e.kind === "gate" && i < events.length - 1);
    const per = new Map<string, { tokens: number; ms: number }>();
    for (const e of events.slice(from + 1)) {
      if (e.kind !== "session" || e.role !== "builder") continue;
      const m = per.get(e.model) ?? { tokens: 0, ms: 0 };
      per.set(e.model, { tokens: m.tokens + e.usage.inputTokens + e.usage.outputTokens, ms: m.ms + e.durationMs });
    }
    for (const [model, m] of per) {
      await this.d.router.record({ model, type: s.type, role: "builder", passed, tokens: m.tokens, ms: m.ms, at: new Date(this.now()).toISOString(), source: "longrun" });
    }
  }

  // ---------- the end ----------

  private async finish(status: "done" | "failed" | "needs_you" | "paused" | "cancelled", result: string): Promise<void> {
    await this.save(); // first, so that the result can say whether the work got to origin
    if (this.d.config.push && this.unsaved) result += `${OFFLINE}${this.unsaved}`;
    await this.add({ kind: "run.finished", status, result });
    const events = this.d.log.events();
    const s = this.state();
    if (this.on("memory") && status !== "cancelled") {
      const lessons = lessonsFrom(s, events, basename(this.d.git.repo), new Date(this.now()).toISOString().slice(0, 10));
      if (lessons.length > 0) await this.d.commonplace.remember(lessons);
    }
    await this.writeReport(); // now, in case longrun is killed while it waits for the server
    const before = this.liveWarnings();
    if (status === "done" || status === "failed" || status === "cancelled") await this.record?.ended(status === "done" ? "done" : "failed", result);
    else await this.live("needs_you", { question: result, options: [`longrun resume ${this.d.log.id}`, `longrun status ${this.d.log.id}`], url: null });
    await this.settleLive();
    if (this.liveWarnings() !== before) await this.writeReport(); // the last updates are the ones that matter most
    await this.save();
  }

  private liveWarnings(): string {
    return [...(this.record?.behind() ?? []), ...this.d.commonplace.warnings()].join("\n");
  }

  private async writeReport(): Promise<void> {
    const s = this.state();
    const changed = s.approved ? await this.d.git.diffStat(s.base, s.branch).catch(() => "") : "";
    await this.d.log.writeFile("report.md", renderReport(this.d.log.id, s, this.d.log.events(), changed, [...(this.record?.behind() ?? []), ...this.d.commonplace.warnings()]));
  }

  private async cleanUp(): Promise<void> {
    const s = this.state();
    if (s.status === "running" || s.status === "checking") return; // interrupted: keep unfinished work for the resume
    if (s.status === "paused" && [...s.nodes.values()].some((n) => n.status === "running")) return;
    for (const n of s.nodes.keys()) await this.drop(`step-${n}`);
    await rm(this.workRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** With the planner off: one step, and one claim for the checker to judge. Used to measure what planning is worth. */
export function planWithoutPlanner(goal: string, type: string): Plan {
  return {
    version: 2, goal, type, summary: "One step, no planning.", assumptions: [], protect: [],
    nodes: [{ id: "do-it", title: "Do the whole job", task: goal, needs: [], difficulty: "normal", writes: [] }],
    done: [{ id: "goal-met", claim: `The goal is fully met, including every requirement written in the repository that applies to it: ${goal}` }],
  };
}

function describe(e: EventBody): string | null {
  switch (e.kind) {
    case "plan.proposed": return `plan ready: ${e.plan.nodes.length} step(s), ${e.plan.done.length} check(s)`;
    case "run.approved": return `plan approved by ${e.by}`;
    case "run.resumed": return `carrying on (${e.reason})`;
    case "session": return `${e.role}${e.node ? ` ${e.node}` : ""} on ${e.model}: ${e.ok ? "finished" : `stopped (${e.failure?.kind})`} in ${Math.round(e.durationMs / 1000)}s, ${e.usage.known ? `${e.usage.inputTokens + e.usage.outputTokens} new tokens` : "usage not reported"}`;
    case "node.started": return e.model === "choosing" ? null : `step ${e.node} started on ${e.model}${e.attempt > 1 ? ` (try ${e.attempt})` : ""}`;
    case "node.done": return `step ${e.node} done${e.outcome ? ` (${e.outcome})` : ""}: ${e.files.length} file(s)`;
    case "node.failed": return `step ${e.node} failed${e.final ? "" : ", trying again"}: ${e.reason}`;
    case "node.skipped": return `step ${e.node} skipped: ${e.reason}`;
    case "plan.extended": return `${e.by}: added ${e.nodes.map((n) => n.id).join(", ") || "nothing"}${e.drop.length ? `, dropped ${e.drop.join(", ")}` : ""} because ${e.reason}`;
    case "gate": return `check ${e.round}: ${e.passed ? "passed" : e.claims.filter((c) => c.verdict !== "verified").map((c) => `${c.id} ${c.verdict}`).join(", ")}`;
    case "governor": return `governor: ${e.decision}, ${e.reason}`;
    case "lab.limited": return `${e.lab} rests until ${e.until}: ${e.message}`;
    case "note": return e.text;
    case "run.finished": return `${e.status}: ${e.result}`;
    case "run.created": return null;
  }
}

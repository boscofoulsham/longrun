// The whole loop with fake models and real git: every path a long run can take, without a network.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerAdapter } from "../src/adapters/index.ts";
import { FakeAdapter } from "../src/adapters/fake.ts";
import { loadConfig } from "../src/config.ts";
import { Engine } from "../src/engine/run.ts";
import { foldEvents } from "../src/engine/state.ts";
import { connectCommonplace, memoryDir } from "../src/links/commonplace.ts";
import { Router } from "../src/router.ts";
import { Git } from "../src/store/git.ts";
import { newRunId, RunLog } from "../src/store/log.ts";
import type { AgentRequest, AgentResult, Config, Failure, ModelRef, Plan, RunEvent } from "../src/types.ts";

type Reply = Partial<AgentResult> | Promise<Partial<AgentResult>>;
type Handler = (ref: ModelRef, req: AgentRequest, call: number) => Reply;

const yaml = (nodes: string, done = `done:\n  - id: has-a\n    claim: a.txt says hello\n    run: grep -q hello a.txt\n`, extra = "") =>
  `\`\`\`yaml\nversion: 2\ngoal: x\ntype: code\nsummary: Make a file.\n${extra}nodes:\n${nodes}${done}\`\`\``;
const ONE = `  - id: make-a\n    title: Make a\n    task: Write hello into a.txt\n`;

/** Throwing while the engine reports a line stops it dead between two events, like a crash. */
const crashOn = { line: "" };
let dir: string;
let home: string;
const oldHome = process.env["HOME"];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lr-engine-"));
  home = await mkdtemp(join(tmpdir(), "lr-home-"));
  process.env["HOME"] = home;
  await writeFile(join(dir, "README.md"), "start\n");
});
afterEach(async () => {
  process.env["HOME"] = oldHome;
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
});

/** Two labs, both fake. handlers: what alpha and beta reply. */
async function setup(alpha: Handler, beta: Handler = alpha, change: Partial<Config> = {}) {
  registerAdapter(new FakeAdapter("alpha", alpha));
  registerAdapter(new FakeAdapter("beta", beta));
  const git = await Git.ensureRepo(dir);
  const base = loadConfig(dir);
  const config: Config = {
    ...base, results: join(home, "results.jsonl"), off: ["checker"],
    models: [{ id: "alpha", adapter: "alpha", lab: "lab-a" }, { id: "beta", adapter: "beta", lab: "lab-b" }], ...change,
  };
  const log = await RunLog.create(git.repo, newRunId());
  const said: string[] = [];
  const make = async (l = log, over: Partial<Config> = {}) => {
    const c = { ...config, ...over };
    return new Engine({ config: c, git, log: l, router: await Router.create(c), commonplace: connectCommonplace(c, git.repo), say: (x) => { said.push(x); if (x === crashOn.line) throw new Error("simulated crash"); }, sleep: async () => undefined });
  };
  return { git, log, said, make, config };
}
const say = (text: string): Partial<AgentResult> => ({ ok: true, text });
const fail = (failure: Failure): Partial<AgentResult> => ({ ok: false, text: "", failure });
const put = async (req: AgentRequest, name: string, text: string) => {
  await writeFile(join(req.cwd, name), text);
  return say(`Wrote ${name}.\nOUTCOME: done`);
};
const go = async (e: Engine) => {
  await e.plan("Make a file that says hello", null);
  await e.approve("test");
  return e.execute();
};

describe("engine", () => {
  it("plans, builds, checks and finishes on a branch, leaving the user's folder alone", async () => {
    const { git, make, log } = await setup((_r, req) => (req.role === "planner" ? say(yaml(ONE)) : put(req, "a.txt", "hello\n")));
    const s = await go(await make());
    expect(s.status).toBe("done");
    expect(await git.files(s.branch, 10)).toContain("a.txt");
    await expect(readFile(join(dir, "a.txt"), "utf8")).rejects.toThrow();
    expect(await readFile(join(log.dir, "report.md"), "utf8")).toContain("Finished and checked");
    const live = JSON.parse(await readFile(join(memoryDir(dir), "runs.json"), "utf8")) as unknown;
    expect(JSON.stringify(live)).toContain('"status":"done"');
  });

  it("does not build before approval", async () => {
    const { make } = await setup(() => say(yaml(ONE)));
    const e = await make();
    await e.plan("Make a file that says hello", null);
    expect(e.state().status).toBe("awaiting_approval");
    await expect(e.execute()).rejects.toThrow(/not approved/);
  });

  it("moves a half-finished step to another lab at a usage limit and keeps the work", async () => {
    const prompts: string[] = [];
    const { make } = await setup(
      async (_r, req) => {
        if (req.role === "planner") return say(yaml(ONE));
        await writeFile(join(req.cwd, "half.txt"), "from alpha\n");
        return fail({ kind: "limit", message: "You've hit your session limit" });
      },
      async (_r, req) => {
        prompts.push(req.prompt);
        expect(await readFile(join(req.cwd, "half.txt"), "utf8")).toBe("from alpha\n");
        return put(req, "a.txt", "hello\n");
      },
    );
    const e = await make();
    const s = await go(e);
    expect(s.status).toBe("done");
    expect(s.limited.has("lab-a")).toBe(true);
    expect(s.nodes.get("make-a")).toMatchObject({ model: "beta", attempts: 1 });
    expect(prompts[0]).toMatch(/alpha started this step/);
  });

  it("pauses when every lab is out for longer than the time budget, and resumes when asked", async () => {
    let limited = true;
    const far = new Date(Date.now() + 6000).toISOString();
    const { make } = await setup((_r, req) => {
      if (req.role === "planner") return say(yaml(ONE));
      return limited ? fail({ kind: "limit", message: "limit", resetsAt: far }) : put(req, "a.txt", "hello\n");
    }, undefined, { budget: { minutes: 0.08, tokens: 1e6, sessions: 40 } });
    const e = await make();
    expect((await go(e)).status).toBe("paused");
    limited = false;
    await new Promise((r) => setTimeout(r, Date.parse(far) - Date.now() + 100));
    expect((await e.execute()).status).toBe("done");
  });

  it("switches away from a model whose sessions never finish", async () => {
    const { make, said } = await setup(
      (_r, req) => (req.role === "planner" ? say(yaml(ONE)) : fail({ kind: "error", message: "segfault" })),
      (_r, req) => put(req, "a.txt", "hello\n"), { model: "alpha" },
    );
    expect((await go(await make())).status).toBe("done");
    expect(said.join("\n")).toMatch(/builder fix-\d on beta/);
  });

  it("never counts a command that hides a failure, even with the checker off", async () => {
    const { make } = await setup((_r, req) => (req.role === "planner" ? say(yaml(ONE, "done:\n  - id: x\n    claim: c\n    run: test -f nothere || true\n")) : put(req, "a.txt", "hello\n")));
    expect((await go(await make())).status).toBe("needs_you");
  });

  it("asks the person when the checker twice cannot tell, instead of rebuilding", async () => {
    let builds = 0;
    const { make } = await setup((_r, req) => {
      if (req.role === "planner") return say(yaml(ONE, "done:\n  - id: x\n    claim: it matches the table\n"));
      if (req.role === "checker") return say("CLAIM x | unproven | there is no table\nTASK | complete | e");
      return put(req, "a.txt", `hello ${++builds}\n`);
    }, undefined, { off: [] });
    const s = await go(await make());
    expect([s.status, builds]).toEqual(["needs_you", 2]);
    expect(s.result).toMatch(/twice could not confirm: it matches the table \(there is no table\)/);
  });

  it("stays with the model it switched to when that model fails once", async () => {
    let tries = 0;
    const { make } = await setup(
      (_r, req) => (req.role === "planner" ? say(yaml(ONE)) : put(req, "a.txt", `wrong ${Math.random()}\n`)),
      (_r, req) => (++tries === 1 ? fail({ kind: "error", message: "blip" }) : put(req, "a.txt", "hello\n")), { model: "alpha" },
    );
    const s = await go(await make());
    expect(s.status).toBe("done");
    expect(s.gates).toHaveLength(3);
  });

  it("repairs, then switches model, then replans, then stops, when nothing helps", async () => {
    const builders: string[] = [];
    const { make } = await setup((ref, req) => {
      if (req.role === "planner") {
        return req.prompt.includes("fix-") ? say("```yaml\nreason: try another way\ndrop: []\nnodes:\n  - id: other-way\n    title: Other way\n    task: do it differently\n```") : say(yaml(ONE));
      }
      builders.push(ref.id);
      return put(req, "a.txt", `wrong ${builders.length}\n`);
    });
    const s = await go(await make());
    expect(s.governor.map((g) => g.decision)).toEqual(["repair", "switch", "replan", "stop"]);
    expect(builders).toEqual(["alpha", "alpha", "beta", "alpha"]);
    expect(s.status).toBe("failed");
    expect(s.result).toMatch(/has-a/);
  });

  it("feeds the failing command's output to the repair step", async () => {
    let second = "";
    const { make } = await setup((_r, req, call) => {
      if (req.role === "planner") return say(yaml(ONE, "done:\n  - id: has-a\n    claim: a is right\n    run: cat a.txt && grep -q hello a.txt\n"));
      if (call < 3) return put(req, "a.txt", "goodbye-marker\n");
      second = req.prompt;
      return put(req, "a.txt", "hello\n");
    });
    const s = await go(await make());
    expect(s.status).toBe("done");
    expect(second).toContain("goodbye-marker");
  });

  it("follows only the branch the outcome points to", async () => {
    const nodes = `${ONE}  - id: big\n    title: Big\n    task: big\n    when: {node: make-a, outcome: big}\n  - id: small\n    title: Small\n    task: small\n    when: {node: make-a, outcome: small}\n`;
    const { make } = await setup(async (_r, req) => {
      if (req.role === "planner") return say(yaml(nodes));
      if (req.prompt.includes("Write hello into a.txt") && !req.prompt.includes("Title: Small")) {
        const r = await put(req, "a.txt", "hello\n");
        return { ...r, text: "Looked.\nOUTCOME: small" };
      }
      return put(req, "b.txt", "x\n");
    });
    const s = await go(await make());
    expect(s.nodes.get("big")?.status).toBe("skipped");
    expect(s.nodes.get("small")?.status).toBe("done");
    expect(s.status).toBe("done");
  });

  it("runs independent steps at the same time and merges both, even when they touch the same lines", async () => {
    let now = 0;
    let most = 0;
    const nodes = `  - id: one\n    title: One\n    task: STEP-ONE\n  - id: two\n    title: Two\n    task: STEP-TWO\n`;
    const { make, git } = await setup(async (_r, req) => {
      if (req.role === "planner") return say(yaml(nodes, "done:\n  - id: both\n    claim: both are there\n    run: grep -q one a.txt && grep -q two a.txt\n"));
      if (req.prompt.includes("conflict markers")) return put(req, "a.txt", "one\ntwo\n");
      now++;
      most = Math.max(most, now);
      await new Promise((r) => setTimeout(r, 300));
      now--;
      return put(req, "a.txt", req.prompt.includes("Title: One") || !req.prompt.includes("STEP-TWO") ? "one\n" : "two\n");
    });
    const s = await go(await make());
    expect(most).toBe(2);
    expect(s.status).toBe("done");
    expect(await git.files(s.branch, 10)).toContain("a.txt");
  });

  it("carries on after a crash without repeating finished steps", async () => {
    const nodes = `${ONE}  - id: make-b\n    title: Make b\n    task: write b\n    needs: [make-a]\n`;
    let aBuilt = 0;
    const { make, log, git } = await setup(async (_r, req) => {
      if (req.role === "planner") return say(yaml(nodes));
      if (!req.prompt.includes("write b") || !req.prompt.includes("Wrote a.txt")) {
        aBuilt++;
        return put(req, "a.txt", "hello\n");
      }
      return put(req, "b.txt", "b\n");
    });
    crashOn.line = "step make-b started on alpha";
    await expect(go(await make())).rejects.toThrow(/simulated crash/);
    crashOn.line = "";
    const again = await RunLog.open(git.repo, log.id);
    const s = await (await make(again)).execute();
    expect(s.status).toBe("done");
    expect(aBuilt).toBe(1);
  });

  it("does not call it done when a planned step failed, even if the checks pass", async () => {
    const nodes = `${ONE}  - id: make-b\n    title: Make b\n    task: write b\n    needs: [make-a]\n`;
    const { make } = await setup((_r, req) => {
      if (req.role === "planner") return say(yaml(nodes));
      return req.prompt.includes("Wrote a.txt") ? fail({ kind: "error", message: "broke" }) : put(req, "a.txt", "hello\n");
    });
    const s = await go(await make());
    expect(s.status).toBe("needs_you");
    expect(s.result).toMatch(/Make b.*broke/);
  });

  it("stops at the session budget in a way that can be resumed", async () => {
    const { make } = await setup((_r, req) => (req.role === "planner" ? say(yaml(ONE)) : put(req, "a.txt", "no\n")), undefined, { budget: { minutes: 60, tokens: 1e6, sessions: 3 } });
    const s = await go(await make());
    expect(s.status).toBe("paused");
    expect(s.result).toMatch(/session budget.*longrun resume/s);
  });

  it("never says done when a claim was not checked by anyone", async () => {
    const { make } = await setup((_r, req) => (req.role === "planner" ? say(yaml(ONE, "done:\n  - id: nice\n    claim: the text reads well\n")) : put(req, "a.txt", "hello\n")));
    const s = await go(await make());
    expect(s.status).toBe("needs_you");
    expect(s.result).toMatch(/nothing independent checked/);
  });

  it("asks a different lab to check, and a refusal from it is not a pass", async () => {
    const checkers: string[] = [];
    let first = true;
    const { make } = await setup((ref, req) => {
      if (req.role === "planner") return say(yaml(ONE, "done:\n  - id: nice\n    claim: the text reads well\n"));
      if (req.role === "builder") return put(req, "a.txt", `hello ${Math.random()}\n`);
      checkers.push(ref.id);
      const verdict = first ? "refuted" : "verified";
      first = false;
      return say(`CLAIM nice | ${verdict} | a.txt:1 says hello\nTASK | complete | a.txt:1`);
    }, undefined, { off: [] });
    const s = await go(await make());
    expect(checkers).toEqual(["beta", "beta"]);
    expect(s.gates.map((g) => g.passed)).toEqual([false, true]);
    expect(s.status).toBe("done");
  });

  it("undoes a builder's changes to protected files", async () => {
    await writeFile(join(dir, "test.txt"), "original\n");
    const { make, git } = await setup(async (_r, req) => {
      if (req.role === "planner") return say(yaml(ONE, undefined, "protect: [test.txt]\n"));
      await writeFile(join(req.cwd, "test.txt"), "weakened\n");
      return put(req, "a.txt", "hello\n");
    });
    const s = await go(await make());
    expect(s.status).toBe("done");
    expect(await git.diffStat(s.base, s.branch)).not.toContain("test.txt");
  });

  it("saves to origin after approval and after every step, not only at the end", async () => {
    let seen = "";
    const { git, make, log } = await setup(async (_r, req) => {
      if (req.role === "planner") return say(yaml(`${ONE}  - id: make-b\n    title: Make b\n    task: b\n    needs: [make-a]\n`));
      if (req.prompt.includes("Your step: Make b")) seen = await git.text(["--git-dir", join(home, "o.git"), "show", `longrun-state/${log.id}:events.jsonl`]) + await git.text(["--git-dir", join(home, "o.git"), "ls-tree", "--name-only", `longrun/${log.id}`]);
      return put(req, req.prompt.includes("Your step: Make b") ? "b.txt" : "a.txt", "hello\n");
    }, undefined, { push: true });
    await git.text(["init", "-q", "--bare", join(home, "o.git")]);
    await git.text(["remote", "add", "origin", join(home, "o.git")]);
    expect((await go(await make())).status).toBe("done");
    expect(seen).toMatch(/"kind":"run.approved"[\s\S]*"kind":"node.done","node":"make-a"[\s\S]*a\.txt/);
  });

  it("tells whoever takes over about a clash that was never settled", async () => {
    const two = `  - id: drop-it\n    title: Drop it\n    task: d\n  - id: edit-it\n    title: Edit it\n    task: e\n`;
    let spent = true;
    let told = "";
    const { make, log, git } = await setup(async (_r, req) => {
      if (req.role === "planner") return say(yaml(two, `done:\n  - id: ok\n    claim: ok\n    run: "true"\n`));
      if (req.prompt.includes("another step changed the same lines")) {
        if (spent) return fail({ kind: "auth", message: "not signed in" });
        told = req.prompt;
        await rm(join(req.cwd, "README.md"), { force: true });
        return say("It should be gone.");
      }
      if (req.prompt.includes("Your step: Drop it")) {
        await rm(join(req.cwd, "README.md"));
        return say("Gone.");
      }
      await new Promise((r) => setTimeout(r, 600));
      return put(req, "README.md", "edited\n");
    });
    expect((await go(await make())).status).toBe("paused");
    spent = false;
    const s = await (await make(await RunLog.open(git.repo, log.id))).execute();
    expect(s.status).toBe("done");
    expect(told).toContain("README.md");
    expect(await git.files(s.branch, 10)).not.toContain("README.md");
  });

  it("fails the step when nobody resolved a conflict, even one without markers", async () => {
    const two = `  - id: drop-it\n    title: Drop it\n    task: d\n  - id: edit-it\n    title: Edit it\n    task: e\n`;
    const { make } = await setup(async (_r, req) => {
      if (req.role === "planner") return say(yaml(two, `done:\n  - id: ok\n    claim: ok\n    run: test -f README.md\n`));
      if (req.prompt.includes("another step changed the same lines")) return fail({ kind: "error", message: "gave up" });
      if (req.prompt.includes("Your step: Drop it")) {
        await rm(join(req.cwd, "README.md"));
        await new Promise((r) => setTimeout(r, 600));
        return say("Gone.");
      }
      return put(req, "README.md", "edited\n");
    });
    const s = await go(await make());
    expect(s.nodes.get("drop-it")?.status).not.toBe("done");
    expect(s.status).not.toBe("done");
  });

  it("does not count time spent waiting for a person, and forgets resting labs when one resumes", () => {
    const at = (h: number) => new Date(h * 3_600_000).toISOString();
    const plan = { version: 2, goal: "g", type: "code", summary: "", assumptions: [], protect: [], nodes: [], done: [] } as unknown as Plan;
    const events = [
      { kind: "run.created", goal: "g", type: "code", base: "", branch: "b", title: "t", seq: 1, at: at(0) },
      { kind: "plan.proposed", plan, hash: "h", notes: [], seq: 2, at: at(1) },
      { kind: "note", text: "asked for a change", seq: 3, at: at(9) },
      { kind: "lab.limited", lab: "x", until: at(99), message: "", seq: 4, at: at(10) },
      { kind: "run.finished", status: "paused", result: "", seq: 5, at: at(10) },
      { kind: "run.resumed", reason: "asked", seq: 6, at: at(20) },
    ] as RunEvent[];
    expect(foldEvents(events.slice(0, 4)).spent.activeMs).toBe(2 * 3_600_000);
    expect(foldEvents(events).limited.size).toBe(0);
  });

  it("tells the next builder when a protected path was undone", async () => {
    const told: string[] = [];
    const { make } = await setup(async (_r, req) => {
      if (req.role === "planner") return say(yaml(ONE, undefined, "protect: [\"tests/**\"]\n"));
      told.push(req.prompt);
      if (told.length > 1) return put(req, "a.txt", "hello\n");
      await mkdir(join(req.cwd, "tests"));
      return put(req, "tests/new.txt", "x\n");
    });
    expect((await go(await make())).status).toBe("done");
    expect(told[1]).toMatch(/undid changes to tests\/new\.txt/);
  });

  it("says so when git ignores what was made", async () => {
    await writeFile(join(dir, ".gitignore"), "out/\n");
    let told = "";
    const { make, said } = await setup(async (_r, req) => {
      if (req.role === "planner") return say(yaml(ONE));
      if (req.prompt.includes("Fix has-a")) { told = req.prompt; return put(req, "a.txt", "hello\n"); }
      await mkdir(join(req.cwd, "out"));
      return put(req, "out/a.txt", "hello\n");
    });
    expect((await go(await make())).status).toBe("done");
    expect(said.join("\n")).toMatch(/git ignores out\//);
    expect(told).toMatch(/git ignores out\//);
  });

  it("refuses to carry on when the work of a finished step is not here", async () => {
    const two = "  - {id: one, title: one, task: t}\n  - {id: two, title: two, task: t, needs: [one]}\n";
    const budget = loadConfig(dir).budget;
    const { git, make, log } = await setup((_r, req) => (req.role === "planner" ? say(yaml(two)) : put(req, "a.txt", "hello\n")), undefined, { budget: { ...budget, sessions: 2 } });
    const s = await go(await make());
    expect(s.status).toBe("paused");
    await git.text(["branch", "-f", s.branch, s.base]);
    await expect((await make(await RunLog.open(git.repo, log.id), { budget: { ...budget, sessions: 9 } })).execute()).rejects.toThrow(/"one" is marked done, but its work is not on/);
  });

  it("keeps a step that was committed but not merged when longrun stopped", async () => {
    let builds = 0;
    const { git, make, log } = await setup((_r, req) => {
      if (req.role === "planner") return say(yaml(ONE, "done:\n  - {id: any, claim: c, run: \"true\"}\n"));
      if (++builds > 1) return say("It was already there.\nOUTCOME: done"); // the files are in place, so nothing changes
      return put(req, "a.txt", "hello\n");
    });
    const e = await make();
    await e.plan("Make a file that says hello", null);
    await e.approve("test");
    const branch = e.state().branch;
    await git.text(["branch", "-f", "looking"]);
    const look = join(home, "look");
    // The person looks at the work while the step is being built.
    const real = git.commitAll.bind(git);
    git.commitAll = async (d, m) => { const c = await real(d, m); await git.text(["worktree", "add", "-q", look, branch]); return c; };
    expect((await e.execute()).status).toBe("paused");
    git.commitAll = real;
    await git.text(["worktree", "remove", "--force", look]);
    const s = await (await make(await RunLog.open(git.repo, log.id))).execute();
    expect(s.status).toBe("done");
    expect(await git.files(branch, 10)).toContain("a.txt");
  });

  it("can plan again after a sign-in failure, without counting the wait", async () => {
    let signedIn = false;
    const { make, log, git } = await setup((_r, req) => (!signedIn ? fail({ kind: "auth", message: "Not logged in" }) : req.role === "planner" ? say(yaml(ONE)) : put(req, "a.txt", "hello\n")));
    await expect((await make()).plan("Make a file that says hello", null)).rejects.toThrow(/no model can be used/);
    signedIn = true;
    const e = await make(await RunLog.open(git.repo, log.id));
    await e.plan("Make a file that says hello", null);
    expect(e.state().status).toBe("awaiting_approval");
  });

  it("asks a busy checker again before it gives its lab a rest", async () => {
    let busy = 0;
    const answer = "TASK | complete |";
    const { make } = await setup(
      (_r, req) => (req.role === "planner" ? say(yaml(ONE)) : put(req, "a.txt", "hello\n")),
      () => (++busy < 3 ? fail({ kind: "transient", message: "503" }) : say(answer)), { off: [], checker: "beta", model: "alpha" });
    const s = await go(await make());
    expect([s.status, busy, s.limited.size]).toEqual(["done", 3, 0]);
  });

  it("runs set-up again when it was stopped half way", async () => {
    const stop = new AbortController();
    const { git, config, log } = await setup((_r, req) => (req.role === "planner" ? say(yaml(ONE, undefined, "setup: sleep 1\n")) : put(req, "a.txt", "hello\n")));
    const make = async (signal?: AbortSignal) => new Engine({ config, git, log, router: await Router.create(config), commonplace: connectCommonplace(config, git.repo), ...(signal ? { signal } : {}) });
    const e = await make(stop.signal);
    await e.plan("Make a file that says hello", null);
    await e.approve("test");
    const isSetUp = git.markSetUp.bind(git);
    let marked = 0;
    git.markSetUp = async (d) => { marked++; await isSetUp(d); };
    const add = git.addWorktree.bind(git);
    git.addWorktree = async (d, at) => { await add(d, at); setTimeout(() => stop.abort(), 100); };
    await e.execute();
    expect([stop.signal.aborted, marked]).toEqual([true, 0]);
    git.addWorktree = add;
    expect((await (await make()).execute()).status).toBe("done");
    expect(marked).toBeGreaterThan(0);
  });

  it("checks in a clean copy even when a crash left one behind", async () => {
    const { make, log, git } = await setup((_r, req) => (req.role === "planner" ? say(yaml(ONE)) : put(req, "b.txt", "no\n")), undefined, { budget: { minutes: 10, tokens: 1e6, sessions: 3 } });
    const left = join(tmpdir(), `longrun-${log.id}-${createHash("sha256").update(git.repo).digest("hex").slice(0, 6)}`, "check-1");
    const e = await make();
    await e.plan("Make a file that says hello", null);
    await e.approve("test");
    await git.addWorktree(left, "HEAD");
    await writeFile(join(left, "a.txt"), "hello\n");
    const s = await e.execute();
    expect(s.gates[0]!.claims[0]).toMatchObject({ id: "has-a", verdict: "refuted" });
  });

  it("is done when a new plan made good a failed step", async () => {
    const two = `  - id: bad\n    title: Bad\n    task: b\n  - id: z\n    title: Z\n    task: z\n    needs: [bad]\n`;
    const { make } = await setup((_r, req) => {
      if (req.role === "planner") return say(req.prompt.includes("needs a different approach") ? "```yaml\nreason: r\ndrop: [bad]\nnodes:\n  - {id: good, title: Good, task: g}\n```" : yaml(two));
      return req.prompt.includes("Your step: Bad") ? fail({ kind: "error", message: "no" }) : put(req, "a.txt", "hello\n");
    });
    const s = await go(await make());
    expect([s.status, s.nodes.get("bad")?.status, s.nodes.get("good")?.status]).toEqual(["done", "skipped", "done"]);
  });

  it("says so when the work did not reach origin", async () => {
    const { make } = await setup((_r, req) => (req.role === "planner" ? say(yaml(ONE)) : put(req, "a.txt", "hello\n")), undefined, { push: true });
    const e = await make();
    const s = await go(e);
    expect(s.result).toMatch(/NOT ON ORIGIN/);
    expect(e.unsaved).toMatch(/no origin/);
  });

  it("tells the next try about conflict markers a crash left behind, and keeps work that will not merge", async () => {
    const two = `  - id: one\n    title: One\n    task: d\n  - id: two\n    title: Two\n    task: e\n`;
    const { git, make, log } = await setup(async (_r, req) => {
      if (req.role === "planner") return say(yaml(two, `done:\n  - id: ok\n    claim: ok\n    run: test -f README.md\n`));
      if (req.prompt.includes("another step changed the same lines")) return fail({ kind: "error", message: "gave up" });
      const first = req.prompt.includes("Your step: One");
      if (!first) await new Promise((r) => setTimeout(r, 600));
      return put(req, "README.md", first ? "one\n" : "two\n");
    });
    const s = await go(await make());
    expect(s.nodes.get("two")?.lastFailure).toContain(`longrun/${log.id}-two`);
    expect((await git.run(["show", `longrun/${log.id}-two:README.md`])).stdout.toString()).toBe("two\n");
  });

  it("does not hold it against a model that nobody could check", async () => {
    const judged = `done:\n  - id: nice\n    claim: it reads well\n`;
    const { make, config } = await setup((_r, req) => (req.role === "planner" ? say(yaml(ONE, judged)) : put(req, "a.txt", "hello\n")));
    expect((await go(await make())).status).toBe("needs_you");
    await expect(readFile(config.results, "utf8")).rejects.toThrow();
  });
});

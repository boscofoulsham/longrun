// The whole loop with fake models and real git: every path a long run can take, without a network.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerAdapter } from "../src/adapters/index.ts";
import { FakeAdapter } from "../src/adapters/fake.ts";
import { loadConfig } from "../src/config.ts";
import { Engine } from "../src/engine/run.ts";
import { connectCommonplace } from "../src/links/commonplace.ts";
import { Router } from "../src/router.ts";
import { Git } from "../src/store/git.ts";
import { newRunId, RunLog } from "../src/store/log.ts";
import type { AgentRequest, AgentResult, Config, Failure, ModelRef } from "../src/types.ts";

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
    const live = JSON.parse(await readFile(join(dir, ".longrun/commonplace/runs.json"), "utf8")) as unknown;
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
      if (req.role === "planner") return say(yaml(ONE, "done:\n  - id: has-a\n    claim: a is right\n    run: cat a.txt; grep -q hello a.txt\n"));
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
      if (req.role === "planner") return say(yaml(nodes, "done:\n  - id: both\n    claim: both are there\n    run: grep -q one a.txt && grep -q two a.txt && ! grep -q '<<<' a.txt\n"));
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
      return say(`\`\`\`json\n{"claims":[{"id":"nice","verdict":"${verdict}","evidence":"a.txt:1 says hello"}],"task":{"verdict":"verified","evidence":"a.txt:1"}}\n\`\`\``);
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
});

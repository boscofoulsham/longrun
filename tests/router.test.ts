import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { BUILT_IN, resolveModel } from "../src/config.ts";
import { Router, sameModel, type PickInput } from "../src/router.ts";
import type { Adapter, Config, Measured, ModelRef } from "../src/types.ts";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const LATER = "2026-12-26T13:00:00Z";
let dir = "";
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "lr-router-"))));

const config = (over: Partial<Config> = {}): Config => ({
  model: "auto", checker: "auto", planner: "auto", models: BUILT_IN,
  budget: { minutes: 1, tokens: 1, sessions: 1 }, sessionMinutes: 1, parallel: 1, push: false,
  markscheme: null, results: join(dir, "results.jsonl"), commonplace: null, off: [], ...over,
});
const make = (over: Partial<Config> = {}, missing: string[] = []) =>
  Router.create(config(over), (name): Adapter => ({
    name,
    available: async (ref) => ({ ok: !missing.includes(ref.id), reason: missing.includes(ref.id) ? "not signed in" : "" }),
    run: async () => { throw new Error("the router never runs a model"); },
  }));
const ask = (over: Partial<PickInput> = {}): PickInput => ({ role: "builder", type: "code", difficulty: "normal", limited: new Map(), now: NOW, ...over });
const rows = (model: string, passed: number, total: number, tokens = 100, role: Measured["role"] = "builder") =>
  Array.from({ length: total }, (_, i) => JSON.stringify({ model, type: "code", role, passed: i < passed, tokens, ms: 1, at: "", source: "longrun" }));
const results = (...lines: string[][]) => writeFileSync(join(dir, "results.jsonl"), lines.flat().join("\n") + "\n");

describe("builder and planner", () => {
  it("follows config order when nothing is measured, and says so", async () => {
    const c = (await make()).pick(ask());
    expect(c?.ref.id).toBe("claude");
    expect(c?.reason).toMatch(/default config order/);
  });

  it("lets measured results outrank order only from three runs, ignoring bad lines", async () => {
    results(rows("codex", 2, 2), ["not json", "{}", "null"]);
    expect((await make()).pick(ask())?.ref.id).toBe("claude");
    results(rows("codex", 3, 3));
    const c = (await make()).pick(ask());
    expect(c?.ref.id).toBe("codex");
    expect(c?.reason).toMatch(/measured: 3 of 3/);
    expect((await make()).pick(ask({ type: "research" }))?.ref.id).toBe("claude");
  });

  it("breaks a near tie on tokens per pass, without treating uncounted as free", async () => {
    results(rows("claude", 9, 10, 500), rows("codex", 9, 10, 100), rows("gemini", 9, 10, 0));
    expect((await make()).pick(ask())?.ref.id).toBe("codex");
  });

  it("passes over a model that measured badly", async () => {
    results(rows("claude", 0, 4));
    const c = (await make()).pick(ask());
    expect(c?.ref.id).toBe("codex");
    expect(c?.reason).toMatch(/measured worse/);
  });

  it("uses the config order with the router part off", async () => {
    results(rows("codex", 5, 5));
    expect((await make({ off: ["router"] })).pick(ask())?.ref.id).toBe("claude");
  });

  it("keeps the pinned model while usable and moves with a reason when not", async () => {
    const r = await make({ model: "codex" });
    expect(r.pick(ask())?.ref.id).toBe("codex");
    const moved = r.pick(ask({ limited: new Map([["openai", LATER]]) }));
    expect(moved?.ref.id).toBe("claude");
    expect(moved?.reason).toMatch(/codex is out of usage until/);
    expect(r.pick(ask({ limited: new Map([["openai", "2026-12-26T11:00:00Z"]]) }))?.ref.id).toBe("codex");
    expect((await make({ model: "codex" }, ["codex"])).replaced()).toEqual([expect.stringMatching(/^You chose codex, but it cannot be used: not signed in\. Another/)]);
    expect((await make({ model: "codex" }, ["claude"])).replaced()).toEqual([]);
    expect((await make({ model: "codex" }, ["codex"])).pick(ask())?.reason).toMatch(/unavailable \(not signed in\)/);
  });

  it("gives an automatic planner the builder's pick and an explicit one its own", async () => {
    results(rows("gemini", 4, 4));
    expect((await make()).pick(ask({ role: "planner" }))?.ref.id).toBe("gemini");
    expect((await make({ planner: "codex" })).pick(ask({ role: "planner" }))?.ref.id).toBe("codex");
  });

  it("honours exclude unless that leaves nothing", async () => {
    const r = await make({ model: "claude" });
    expect(r.pick(ask({ exclude: ["claude"] }))?.ref.id).toBe("codex");
    const all = r.pick(ask({ exclude: ["claude", "codex", "gemini", "antigravity"] }));
    expect(all?.ref.id).toBe("claude");
    expect(all?.reason).toMatch(/exclusion is ignored/);
  });

  it("returns null when nothing is usable and says when a lab comes back", async () => {
    const r = await make({}, ["gemini", "antigravity"]);
    const limited = new Map([["anthropic", LATER], ["openai", "2026-12-26T14:00:00Z"], ["google", "2026-12-26T12:01:00Z"]]);
    expect(r.pick(ask({ limited }))).toBeNull();
    expect(r.nextReset(limited, NOW)).toBe(Date.parse(LATER));
    expect(r.nextReset(new Map(), NOW)).toBeNull();
  });
});

describe("checker", () => {
  const two: ModelRef[] = ["claude:haiku", "claude:opus"].map((id) => resolveModel(config(), id));

  it("prefers another lab", async () => {
    const c = (await make()).pick(ask({ role: "checker", avoidLab: "anthropic" }));
    expect(c?.ref.lab).toBe("openai");
    expect(c?.reason).toMatch(/different lab/);
  });

  it("then another model of the same lab, then the same model afresh", async () => {
    const r = await make({ models: two });
    expect(r.pick(ask())?.ref.id).toBe("claude:haiku");
    const other = r.pick(ask({ role: "checker", avoidLab: "anthropic", builder: "claude:haiku" }));
    expect(other?.ref.id).toBe("claude:opus");
    expect(other?.reason).toMatch(/another model of the builder's lab/);
    const same = (await make({ models: two.slice(0, 1) })).pick(ask({ role: "checker", avoidLab: "anthropic", builder: "claude:haiku" }));
    expect(same?.ref.id).toBe("claude:haiku");
    expect(same?.reason).toMatch(/fresh session/);
  });

  it("uses an explicit checker if usable, else falls back and says why", async () => {
    const r = await make({ checker: "claude" });
    expect(r.pick(ask({ role: "checker", avoidLab: "anthropic" }))?.ref.id).toBe("claude");
    expect(r.pick(ask({ role: "checker", avoidLab: "anthropic", builder: "claude" }))?.ref.id).toBe("claude");
    const c = r.pick(ask({ role: "checker", avoidLab: "openai", limited: new Map([["anthropic", LATER]]) }));
    expect(c?.ref.id).toBe("gemini");
    expect(c?.reason).toMatch(/claude is out of usage/);
  });

  it("picks between several models of one lab by their own results", async () => {
    results(rows("claude:opus", 4, 4));
    expect((await make({ models: two })).pick(ask())?.ref.id).toBe("claude:opus");
  });

  it("knows the same model at another effort is the same model", () => {
    const [low, high] = ["claude:haiku@low", "claude:haiku@high"].map((id) => resolveModel(config(), id));
    expect(sameModel(low!, high!)).toBe(true);
    expect(sameModel(two[0]!, two[1]!)).toBe(false);
  });
});

describe("results file", () => {
  const one: Measured = { model: "codex", type: "code", role: "builder", passed: true, tokens: 10, ms: 1, at: "", source: "longrun" };

  it("appends one line per result and uses it at once", async () => {
    const r = await make();
    await Promise.all([r.record(one), r.record(one), r.record(one)]);
    expect(readFileSync(join(dir, "results.jsonl"), "utf8").trim().split("\n")).toHaveLength(3);
    expect(r.pick(ask())?.ref.id).toBe("codex");
  });

  it("reads bench output without overwriting it", async () => {
    const path = join(dir, "bench.json");
    const bench = JSON.stringify({ schema: "markscheme.bench/v1", results: [{ adapter: "gemini", kind: "code", passed: 4, total: 4 }, { model: "codex", passed: 9 }] });
    writeFileSync(path, bench);
    const r = await make({ results: path });
    expect(r.pick(ask())?.ref.id).toBe("gemini");
    await r.record(one);
    expect(readFileSync(path, "utf8")).toBe(bench);
    expect(readFileSync(`${path}l`, "utf8")).toContain('"codex"');
  });
});

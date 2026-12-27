import { readFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { connectCommonplace, memoryDir } from "../src/links/commonplace.ts";
import { LiveRecord } from "../src/links/live.ts";
import { newRunId, RunLog } from "../src/store/log.ts";
import type { Commonplace, Config, LiveEvent, LiveStatus } from "../src/types.ts";
import { startFakeCommonplace } from "./fakes/commonplace.ts";
import type { FakeServer } from "./fakes/commonplace.ts";

const TOKEN = "invented-token-123";
let repo = "";
let server: FakeServer | undefined;
beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "longrun-links-"));
  vi.stubEnv("TEST_MEMORY_TOKEN", TOKEN);
  vi.stubEnv("HOME", repo);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await server?.close();
  server = undefined;
});
const connect = (url: string | null): Commonplace =>
  connectCommonplace({ commonplace: url ? { url, tokenEnv: "TEST_MEMORY_TOKEN" } : null, off: [] } as unknown as Config, repo);
const RUN = { title: "Tidy the docs", repo: "demo", agent: "longrun", chat_url: null, parent_id: null };
const local = async (): Promise<{ runs: Record<string, unknown>[]; events: Record<string, unknown>[] }> =>
  JSON.parse(await readFile(join(memoryDir(repo), "runs.json"), "utf8"));

/** The record of one run, as the engine keeps it. A new one for the same folder is what a later process does. */
const record = async (c: Commonplace, log: RunLog): Promise<LiveRecord> => LiveRecord.open(c, log, RUN);
const newLog = (): Promise<RunLog> => RunLog.create(repo, newRunId());
const progress = (text: string): { event: LiveEvent } => ({ event: { kind: "progress", text } });
const texts = (): unknown[] => server!.events.map((e) => e["text"]);
const only = (): Record<string, unknown> => {
  expect(server!.runs.size).toBe(1);
  return [...server!.runs.values()][0]!;
};

test.each([false, true])("a whole run against a strict server (event stream: %s)", async (sse) => {
  server = await startFakeCommonplace({ sse, token: TOKEN, brief: "x".repeat(100) });
  const c = connect(server.url);
  expect(await c.brief("tidy the docs", 10)).toBe("x".repeat(40));
  const live = await record(c, await newLog());
  const needs = { question: "Approve?", options: ["yes", "no"], url: null };
  await live.update({ status: "needs_you", needs });
  expect(only()).toMatchObject({ title: "Tidy the docs", status: "needs_you", needs });
  const data = { claim: "tests pass", verdict: "verified", evidence: "exit 0", checker: "command" };
  await live.update({ status: "running", needs: null, event: { kind: "check", text: "checked", data } });
  expect(only()).toMatchObject({ status: "running", needs: null });
  expect(server.events[0]).toMatchObject({ kind: "check", data });
  await c.remember(["[observed] 2026-12-26 demo: a lesson\nover two lines"]);
  expect(server.files.get("topics/agent-lessons.md")).toBe("- [observed] 2026-12-26 demo: a lesson over two lines\n");
  await live.finish("done", "all good");
  expect(only()).toMatchObject({ status: "done", result: "all good" });
  expect([...live.behind(), ...c.warnings()]).toEqual([]);
});

test("a server that forgot the session is joined again without losing the call", async () => {
  server = await startFakeCommonplace();
  const live = await record(connect(server.url), await newLog());
  await live.update(progress("one"));
  server.forget();
  await live.update({ status: "checking" });
  expect(only()).toMatchObject({ status: "checking" });
  expect(live.behind()).toEqual([]);
});

test("a server that was away when the run began gets the whole run from the next process, once", async () => {
  server = await startFakeCommonplace();
  const log = await newLog();
  server.fail = () => "refuse";
  const first = await record(connect(server.url), log);
  await first.update(progress("planned"));
  await first.settle();
  expect(first.behind().join()).toMatch(/NOT on commonplace[\s\S]*only on this machine[\s\S]*live\.jsonl/);
  expect(server.runs.size).toBe(0);
  server.fail = undefined;
  const second = await record(connect(server.url), log);
  expect(second.waiting()).toBe(1);
  await second.update(progress("built"));
  await second.finish("done", "ok");
  expect(texts()).toEqual(["planned", "built"]);
  expect(only()).toMatchObject({ status: "done", result: "ok" });
  expect(second.behind()).toEqual([]);
  expect((await record(connect(server.url), log)).waiting()).toBe(0);
});

test("one failed ending is tried again, so a finished run does not stay running", async () => {
  server = await startFakeCommonplace();
  const live = await record(connect(server.url), await newLog());
  let left = 1;
  server.fail = (tool) => (tool === "run_finish" && left-- > 0 ? "refuse" : undefined);
  await live.update(progress("built"));
  await live.finish("done", "ok");
  expect(only()["status"]).toBe("running");
  await live.settle();
  expect(only()).toMatchObject({ status: "done", result: "ok" });
  expect(live.behind()).toEqual([]);
});

test("a dropped connection delays what comes after it and loses nothing", async () => {
  server = await startFakeCommonplace();
  const live = await record(connect(server.url), await newLog());
  await live.update(progress("one"));
  let left = 1;
  server.fail = () => (left-- > 0 ? "drop" : undefined);
  for (const t of ["two", "three", "four"]) await live.update(progress(t)); // inside the minute the server is left alone
  expect(texts()).toEqual(["one"]);
  await live.finish("done", "ok");
  await live.settle();
  expect(texts()).toEqual(["one", "two", "three", "four"]);
  expect(only()["status"]).toBe("done");
});

test.each(["same process", "next process"])("an answer that got lost after the server did the work leaves no second copy (%s)", async (who) => {
  server = await startFakeCommonplace();
  const log = await newLog();
  let live = await record(connect(server.url), log);
  const lose = (tool: string): void => {
    let left = 1;
    server!.fail = (t) => (t === tool && left-- > 0 ? "lose" : undefined);
  };
  lose("run_start");
  await live.update(progress("again"));
  if (who === "next process") live = await record(connect(server.url), log);
  await live.settle();
  expect(texts()).toEqual(["again"]);
  lose("run_update");
  await live.update(progress("again")); // the same words as the one before, and a real second event
  if (who === "next process") live = await record(connect(server.url), log);
  await live.update(progress("last"));
  await live.settle();
  expect(texts()).toEqual(["again", "again", "last"]);
  expect(only()).toBeTruthy();
});

test("the answer of a person between two of our events does not hide that ours arrived", async () => {
  server = await startFakeCommonplace();
  const live = await record(connect(server.url), await newLog());
  await live.update(progress("one"));
  let left = 1;
  server.fail = (t) => (t === "run_update" && left-- > 0 ? "lose" : undefined);
  await live.update(progress("two"));
  server.events.push({ id: "theirs", run_id: only()["id"], kind: "decision", text: "yes", data: null });
  await live.settle();
  await live.update(progress("three"));
  expect(texts()).toEqual(["one", "two", "yes", "three"]);
});

test("an update the server will never take is named, and does not hold up the rest", async () => {
  server = await startFakeCommonplace();
  const live = await record(connect(server.url), await newLog());
  await live.update({ status: "napping" as LiveStatus });
  await live.update(progress("after"));
  await live.finish("done", "ok");
  expect(texts()).toEqual(["after"]);
  expect(only()["status"]).toBe("done");
  expect(live.behind()).toEqual([expect.stringMatching(/refused 1 update\(s\), which never arrived: napping/)]);
});

test("a run the server no longer has is told again from the start", async () => {
  server = await startFakeCommonplace();
  const live = await record(connect(server.url), await newLog());
  await live.update(progress("one"));
  server.runs.clear();
  server.events.length = 0;
  await live.update(progress("two"));
  expect(texts()).toEqual(["one", "two"]);
});

test("a run an older longrun kept in local files gets a run on the server, and the gap is said", async () => {
  server = await startFakeCommonplace();
  const log = await newLog();
  await log.writeFile("live.json", '{"id":"local-1a2b3c4d"}\n');
  const live = await record(connect(server.url), log);
  await live.update({ status: "running" });
  expect(only()["status"]).toBe("running");
  expect(live.behind()).toEqual([expect.stringContaining("stayed in local files")]);
});

test("an older server: the brief comes from lessons and search, and the record says why it is not there", async () => {
  server = await startFakeCommonplace({ tools: ["memory_read", "memory_search", "memory_append"] });
  server.files.set("topics/agent-lessons.md", "---\nname: lessons\n---\n- [observed] run the tests first\n");
  server.files.set("topics/docs.md", "- [stated] docs use British English\n");
  const c = connect(server.url);
  const brief = await c.brief("tidy the docs", 500);
  expect(brief).toContain("run the tests first");
  expect(brief).toContain("docs use British English (topics/docs.md:1)");
  expect(brief).not.toContain("name: lessons");
  expect((await c.brief("tidy the docs", 5)).length).toBeLessThanOrEqual(20);
  const live = await record(c, await newLog());
  await live.update(progress("started"));
  expect(live.behind()).toEqual([expect.stringMatching(/NOT on commonplace.*the server has no run_start/)]);
});

test("a dead server costs one attempt at first, explains the proxy, and keeps lessons locally", async () => {
  vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:9");
  vi.stubEnv("NODE_USE_ENV_PROXY", "");
  const fetches = vi.spyOn(globalThis, "fetch");
  const c = connect("http://127.0.0.1:1/mcp");
  expect(await c.brief("anything", 100)).toBe("");
  const live = await record(c, await newLog());
  await live.update({ status: "checking" });
  await c.remember(["a lesson"]);
  expect(fetches).toHaveBeenCalledTimes(1);
  fetches.mockRestore();
  expect(live.waiting()).toBe(1);
  expect(await readFile(join(memoryDir(repo), "lessons.md"), "utf8")).toBe("- [observed] a lesson\n");
  const warnings = c.warnings().join("\n");
  expect(warnings).toContain("cannot connect");
  expect(warnings).toContain("NODE_USE_ENV_PROXY=1");
  expect(new Set(c.warnings()).size).toBe(c.warnings().length);
});

test("a refused sign-in is said without showing the token, and secrets are not written to the queue", async () => {
  server = await startFakeCommonplace({ token: "another" });
  const log = await newLog();
  const live = await record(connect(server.url), log);
  const secret = `ghp_${"a1B2".repeat(9)}`;
  await live.update(progress(`pushed with ${secret}`));
  expect(live.behind().join()).toContain("not signed in (HTTP 401)");
  expect(live.behind().join()).not.toContain(TOKEN);
  expect(await readFile(join(log.dir, "live.jsonl"), "utf8")).not.toContain(secret);
});

test("local files hold the exact contract shapes, and updates made at once are all kept", async () => {
  const c = connect(null);
  await mkdir(memoryDir(repo), { recursive: true });
  await writeFile(join(memoryDir(repo), "brief.md"), "remember this\n");
  expect(await c.brief("x", 100)).toBe("remember this");
  await c.remember(["[observed] one lesson"]);
  expect(await c.brief("x", 100)).toMatch(/^remember this\n\nLessons from earlier runs here:\n- \[observed\] one lesson/);
  const live = await record(c, await newLog());
  await Promise.all(Array.from({ length: 10 }, (_, i) => live.update(progress(`step ${i}`))));
  const saved = await local();
  expect(Object.keys(saved.runs[0]!).sort()).toEqual(["agent", "chat_url", "id", "needs", "parent_id", "repo", "result", "started_at", "status", "title", "updated_at"]);
  expect(saved.events).toHaveLength(10);
  expect(Object.keys(saved.events[0]!).sort()).toEqual(["at", "data", "kind", "run_id", "text"]);
  expect(saved.events.map((e) => e["text"])).toEqual(Array.from({ length: 10 }, (_, i) => `step ${i}`));
  expect([...live.behind(), ...c.warnings()]).toEqual([]);
});

test("the half line of a killed process does not swallow the next update", async () => {
  server = await startFakeCommonplace();
  const log = await newLog();
  const first = await record(connect(server.url), log);
  await first.update(progress("one"));
  await appendFile(join(log.dir, "live.jsonl"), '{"change":{"event":{"kind":"prog');
  await (await record(connect(server.url), log)).update(progress("two"));
  const third = await record(connect(server.url), log);
  expect(third.waiting()).toBe(0);
  await third.finish("failed", "cancelled by a person");
  expect(texts()).toEqual(["one", "two"]);
  expect(only()).toMatchObject({ status: "failed" });
});

test("a count beyond the lines that can be read does not swallow the ending", async () => {
  server = await startFakeCommonplace();
  const log = await newLog();
  await (await record(connect(server.url), log)).update(progress("one"));
  const place = JSON.parse(await readFile(join(log.dir, "live.json"), "utf8")) as { sent: number };
  await writeFile(join(log.dir, "live.json"), JSON.stringify({ ...place, sent: place.sent + 2 }));
  const next = await record(connect(server.url), log);
  expect(next.waiting()).toBe(0);
  await next.finish("done", "ok");
  expect(only()).toMatchObject({ status: "done", result: "ok" });
});

test("nothing is sent before it is written down, however many updates come at once", async () => {
  server = await startFakeCommonplace();
  const log = await newLog();
  const live = await record(connect(server.url), log);
  const early: string[] = [];
  let sent = 0;
  server.fail = (tool) => {
    if (tool !== "run_update") return undefined;
    sent++;
    const lines = readFileSync(join(log.dir, "live.jsonl"), "utf8").split("\n").filter(Boolean).length;
    if (lines < sent) early.push(`update ${sent} was sent with ${lines} line(s) on disk`);
    return undefined;
  };
  await Promise.all(["a", "b", "c", "d", "e", "f"].map((t) => live.update(progress(t))));
  expect(sent).toBe(6);
  expect(early).toEqual([]);
  expect(texts()).toEqual(["a", "b", "c", "d", "e", "f"]);
});

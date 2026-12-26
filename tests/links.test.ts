import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { connectCommonplace, memoryDir } from "../src/links/commonplace.ts";
import type { Commonplace, Config } from "../src/types.ts";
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

test.each([false, true])("a whole run against a strict server (event stream: %s)", async (sse) => {
  server = await startFakeCommonplace({ sse, token: TOKEN, brief: "x".repeat(100) });
  const c = connect(server.url);
  expect(await c.brief("tidy the docs", 10)).toBe("x".repeat(40));
  const id = await c.start(RUN);
  expect(id).toMatch(/^run-/);
  const needs = { question: "Approve?", options: ["yes", "no"], url: null };
  await c.update(id!, { status: "needs_you", needs });
  expect(server.runs.get(id!)).toMatchObject({ status: "needs_you", needs });
  const data = { claim: "tests pass", verdict: "verified", evidence: "exit 0", checker: "command" };
  await c.update(id!, { status: "running", needs: null, event: { kind: "check", text: "checked", data } });
  expect(server.runs.get(id!)).toMatchObject({ status: "running", needs: null });
  expect(server.events[0]).toMatchObject({ run_id: id, kind: "check", data });
  await c.remember(["[observed] 2026-12-26 demo: a lesson\nover two lines"]);
  expect(server.files.get("topics/agent-lessons.md")).toBe("- [observed] 2026-12-26 demo: a lesson over two lines\n");
  await c.finish(id!, "done", "all good");
  expect(server.runs.get(id!)).toMatchObject({ status: "done", result: "all good" });
  expect(c.warnings()).toEqual([]);
});

test("a run that waits for the person stays open, with its result as the handback", async () => {
  server = await startFakeCommonplace();
  const c = connect(server.url);
  const id = await c.start(RUN);
  await c.finish(id!, "needs_you", "nobody could check it");
  expect(server.runs.get(id!)).toMatchObject({ status: "needs_you" });
  expect(server.events[0]).toMatchObject({ kind: "handback", text: "nobody could check it" });
  expect(c.warnings()).toEqual([]);
});

test("a server that forgot the session is joined again without losing the call", async () => {
  server = await startFakeCommonplace();
  const c = connect(server.url);
  const id = await c.start(RUN);
  server.forget();
  await c.update(id!, { status: "checking" });
  expect(server.runs.get(id!)).toMatchObject({ status: "checking" });
  expect(c.warnings()).toEqual([]);
});

test("an older server: the brief comes from lessons and search, run state goes to local files", async () => {
  server = await startFakeCommonplace({ tools: ["memory_read", "memory_search", "memory_append"] });
  server.files.set("topics/agent-lessons.md", "---\nname: lessons\n---\n- [observed] run the tests first\n");
  server.files.set("topics/docs.md", "- [stated] docs use British English\n");
  const c = connect(server.url);
  const brief = await c.brief("tidy the docs", 500);
  expect(brief).toContain("run the tests first");
  expect(brief).toContain("docs use British English (topics/docs.md:1)");
  expect(brief).not.toContain("name: lessons");
  expect((await c.brief("tidy the docs", 5)).length).toBeLessThanOrEqual(20);
  const id = await c.start(RUN);
  await c.update(id!, { event: { kind: "progress", text: "started" } });
  await connect(server.url).finish(id!, "done", "ok"); // another process carries on with the same run
  expect((await local()).runs[0]).toMatchObject({ id, status: "done", result: "ok" });
  expect((await local()).events).toHaveLength(1);
  expect(c.warnings()).toEqual([expect.stringContaining("no run_start yet")]);
});

test("a dead server costs one attempt, warns once, explains the proxy, and keeps lessons and run state locally", async () => {
  vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:9");
  vi.stubEnv("NODE_USE_ENV_PROXY", "");
  const fetches = vi.spyOn(globalThis, "fetch");
  const c = connect("http://127.0.0.1:1/mcp");
  expect(await c.brief("anything", 100)).toBe("");
  const id = await c.start(RUN);
  await c.update(id!, { status: "checking" });
  await c.remember(["a lesson"]);
  expect(fetches).toHaveBeenCalledTimes(1);
  fetches.mockRestore();
  expect((await local()).runs[0]).toMatchObject({ status: "checking" });
  expect(await readFile(join(memoryDir(repo), "lessons.md"), "utf8")).toBe("- [observed] a lesson\n");
  const warnings = c.warnings().join("\n");
  expect(warnings).toContain("cannot connect");
  expect(warnings).toContain("NODE_USE_ENV_PROXY=1");
  expect(new Set(c.warnings()).size).toBe(c.warnings().length);
});

test("a refused sign-in is a warning that does not show the token", async () => {
  server = await startFakeCommonplace({ token: "another" });
  const c = connect(server.url);
  expect(await c.start(RUN)).toMatch(/^local-/);
  expect(c.warnings().join()).toContain("not signed in (HTTP 401)");
  expect(c.warnings().join()).not.toContain(TOKEN);
});

test("local files hold the exact contract shapes, and updates made at once are all kept", async () => {
  const c = connect(null);
  await mkdir(memoryDir(repo), { recursive: true });
  await writeFile(join(memoryDir(repo), "brief.md"), "remember this\n");
  expect(await c.brief("x", 100)).toBe("remember this");
  await c.remember(["[observed] one lesson"]);
  expect(await c.brief("x", 100)).toMatch(/^remember this\n\nLessons from earlier runs here:\n- \[observed\] one lesson/);
  const id = await c.start(RUN);
  await Promise.all(Array.from({ length: 10 }, (_, i) => c.update(id!, { event: { kind: "progress", text: `step ${i}` } })));
  const saved = await local();
  expect(Object.keys(saved.runs[0]!).sort()).toEqual(["agent", "chat_url", "id", "needs", "parent_id", "repo", "result", "started_at", "status", "title", "updated_at"]);
  expect(saved.events).toHaveLength(10);
  expect(Object.keys(saved.events[0]!).sort()).toEqual(["at", "data", "kind", "run_id", "text"]);
  await c.update("missing", { status: "done" });
  expect(c.warnings()).toEqual(["local run state: there is no run missing"]);
});

// The same client against the real commonplace code, which a fake can only copy. Set COMMONPLACE_DIR to a clone of
// mcp-commonplace with its packages installed; CI does. Without it these tests are skipped, not passed.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { connectCommonplace } from "../src/links/commonplace.ts";
import { LiveRecord } from "../src/links/live.ts";
import { newRunId, RunLog } from "../src/store/log.ts";
import type { Commonplace, Config } from "../src/types.ts";

const DIR = process.env["COMMONPLACE_DIR"];
const PORT = 8000 + (process.pid % 1000);
const BASE = `http://127.0.0.1:${PORT}`;
type Shown = { run: Record<string, unknown>; events: Record<string, unknown>[] };
const RUN = { repo: "demo", agent: "longrun", chat_url: null, parent_id: null };

describe.skipIf(!DIR)("against the real commonplace code", () => {
  let server: ChildProcess;
  let between: Server;
  let c: Commonplace;
  /** What goes wrong with the next call of a tool: a 503 before the server sees it, or its answer is lost. */
  let trouble: { tool: string; how: "refuse" | "lose" } | null = null;
  beforeAll(async () => {
    server = spawn(process.execPath, ["scripts/fake-runs.ts", String(PORT)], { cwd: DIR!, stdio: "ignore" });
    await vi.waitFor(async () => expect((await fetch(`${BASE}/api/runs`)).ok).toBe(true), { timeout: 25_000, interval: 200 });
    between = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += String(chunk);
      const how = trouble && body.includes(`"name":"${trouble.tool}"`) ? trouble.how : null;
      if (how) trouble = null;
      if (how === "refuse") return void res.writeHead(503).end();
      const r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body });
      const text = await r.text();
      if (how === "lose") return void req.socket.destroy();
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" }).end(text);
    });
    await new Promise<void>((done) => between.listen(0, "127.0.0.1", done));
    vi.stubEnv("HOME", await mkdtemp(join(tmpdir(), "longrun-real-")));
    vi.stubEnv("REAL_TOKEN", "any");
    const url = `http://127.0.0.1:${(between.address() as AddressInfo).port}/mcp`;
    c = connectCommonplace({ commonplace: { url, tokenEnv: "REAL_TOKEN" }, off: [] } as unknown as Config, "/tmp/demo");
  });
  afterAll(() => {
    server.kill();
    between.close();
    vi.unstubAllEnvs();
  });
  const open = async (title: string): Promise<{ live: LiveRecord; shown: () => Promise<Shown> }> => {
    const log = await RunLog.create(await mkdtemp(join(tmpdir(), "longrun-real-repo-")), newRunId());
    const live = await LiveRecord.open(c, log, { title, ...RUN });
    const id = async (): Promise<string> => (JSON.parse(await readFile(join(log.dir, "live.json"), "utf8")) as { id: string }).id;
    return { live, shown: async () => (await (await fetch(`${BASE}/api/runs/${await id()}`)).json()) as Shown };
  };

  test("a run is on the server, with its question, checks and result", async () => {
    const { live, shown } = await open("Tidy the docs");
    await live.update({ status: "needs_you", needs: { question: "Approve?", options: ["yes"], url: null } });
    expect((await shown()).run).toMatchObject({ title: "Tidy the docs", status: "needs_you", needs: { question: "Approve?" } });
    const data = { claim: "tests pass", verdict: "verified", evidence: "exit 0", checker: "command" };
    await live.update({ status: "running", needs: null, event: { kind: "check", text: "checked", data } });
    await live.finish("done", "all good");
    const after = await shown();
    expect(after.run).toMatchObject({ status: "done", needs: null, result: "all good" });
    expect(after.events).toContainEqual(expect.objectContaining({ kind: "check", data }));
    await live.update({ status: "running" }); // a resumed run
    expect((await shown()).run["status"]).toBe("running");
    expect(live.behind()).toEqual([]);
  });

  test("a failed ending and lost answers: everything arrives, in order and once", async () => {
    const { live, shown } = await open("Survive a bad network");
    const say = (text: string): Promise<void> => live.update({ event: { kind: "progress", text } });
    trouble = { tool: "run_start", how: "lose" };
    await say("one");
    await live.settle();
    trouble = { tool: "run_update", how: "lose" };
    await say("two");
    await live.settle();
    await say("two"); // said again on purpose
    trouble = { tool: "run_finish", how: "refuse" };
    await live.finish("done", "ok");
    expect((await shown()).run["status"]).toBe("running");
    await live.settle();
    const after = await shown();
    expect(after.events.map((e) => e["text"])).toEqual(["one", "two", "two"]);
    expect(after.run).toMatchObject({ status: "done", result: "ok" });
    const { runs } = (await (await fetch(`${BASE}/api/runs?limit=200`)).json()) as { runs: { title: string }[] };
    expect(runs.filter((r) => r.title === "Survive a bad network")).toHaveLength(1);
    expect(live.behind()).toEqual([]);
  });

  test("values the server would refuse are cut or cleaned, and the verdict gets through", async () => {
    const { live, shown } = await open(`A goal\nover two lines ${"with many words ".repeat(40)}`);
    await live.update({ needs: { question: "why ".repeat(600), options: Array<string>(12).fill("x".repeat(300)), url: null } });
    expect((await shown()).run["status"]).toBe("needs_you");
    const evidence = `\u001b[31mfailed\u001b[0m ${'"quoted"\n'.repeat(2000)}AssertionError: the error is at the end`;
    await live.update({ status: "checking", event: { kind: "check", text: "e".repeat(9000), data: { claim: "c", verdict: "refuted", evidence, checker: "command" } } });
    // A person's id number, which longrun does not look for and the server's filter refuses.
    await live.update({ event: { kind: "check", text: "National Insurance number QQ123456C", data: { claim: "c", verdict: "unproven", evidence: "", checker: "command" } } });
    const { events } = await shown();
    expect(events.map((e) => (e["data"] as { verdict: string } | null)?.verdict).filter(Boolean)).toEqual(["refuted", "unproven"]);
    expect((events[0]!["data"] as { evidence: string }).evidence).toMatch(/^failed[\s\S]* \.\.\. [\s\S]*the error is at the end$/);
    await live.finish("failed", "r".repeat(9000));
    expect((await shown()).run["status"]).toBe("failed");
    expect(live.behind()).toEqual([]);
  });

  test("a brief is the text of memory_brief, and a lesson is stored where the next brief finds it", async () => {
    await c.remember(["[observed] 2026-12-27 demo: run the snoozly export before the import"]);
    expect(await c.brief("run the snoozly export", 1500)).toContain("before the import");
    expect(c.warnings()).toEqual([]);
  });
});

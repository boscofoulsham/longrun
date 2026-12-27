// The same client against the real commonplace code, which a fake can only copy. Set COMMONPLACE_DIR to a clone of
// mcp-commonplace with its packages installed; CI does. Without it these tests are skipped, not passed.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { connectCommonplace } from "../src/links/commonplace.ts";
import type { Commonplace, Config } from "../src/types.ts";

const DIR = process.env["COMMONPLACE_DIR"];
const PORT = 8000 + (process.pid % 1000);
const BASE = `http://127.0.0.1:${PORT}`;
type Shown = { run: Record<string, unknown>; events: Record<string, unknown>[] };
const shown = async (id: string): Promise<Shown> => (await (await fetch(`${BASE}/api/runs/${id}`)).json()) as Shown;

describe.skipIf(!DIR)("against the real commonplace code", () => {
  let server: ChildProcess;
  let c: Commonplace;
  beforeAll(async () => {
    server = spawn(process.execPath, ["scripts/fake-runs.ts", String(PORT)], { cwd: DIR!, stdio: "ignore" });
    await vi.waitFor(async () => expect((await fetch(`${BASE}/api/runs`)).ok).toBe(true), { timeout: 25_000, interval: 200 });
    vi.stubEnv("HOME", await mkdtemp(join(tmpdir(), "longrun-real-")));
    vi.stubEnv("REAL_TOKEN", "any");
    c = connectCommonplace({ commonplace: { url: `${BASE}/mcp`, tokenEnv: "REAL_TOKEN" }, off: [] } as unknown as Config, "/tmp/demo");
  });
  afterAll(() => {
    server.kill();
    vi.unstubAllEnvs();
  });
  const start = (title: string): Promise<string | null> => c.start({ title, repo: "demo", agent: "longrun", chat_url: null, parent_id: null });

  test("a run is on the server, with its question, checks and result", async () => {
    const id = await start("Tidy the docs");
    expect(id).toMatch(/^run_/);
    await c.update(id!, { status: "needs_you", needs: { question: "Approve?", options: ["yes"], url: null } });
    expect((await shown(id!)).run).toMatchObject({ title: "Tidy the docs", status: "needs_you", needs: { question: "Approve?" } });
    const data = { claim: "tests pass", verdict: "verified", evidence: "exit 0", checker: "command" };
    await c.update(id!, { status: "running", needs: null, event: { kind: "check", text: "checked", data } });
    await c.finish(id!, "done", "all good");
    const after = await shown(id!);
    expect(after.run).toMatchObject({ status: "done", needs: null, result: "all good" });
    expect(after.events).toContainEqual(expect.objectContaining({ kind: "check", data }));
    await c.update(id!, { status: "running" }); // a resumed run
    expect((await shown(id!)).run["status"]).toBe("running");
    expect(c.warnings()).toEqual([]);
  });

  test("values the server would refuse are cut or cleaned, and the verdict gets through", async () => {
    const id = await start(`A goal\nover two lines ${"with many words ".repeat(40)}`);
    expect(id).toMatch(/^run_/);
    await c.update(id!, { needs: { question: "why ".repeat(600), options: Array<string>(12).fill("x".repeat(300)), url: null } });
    expect((await shown(id!)).run["status"]).toBe("needs_you");
    const evidence = `\u001b[31mfailed\u001b[0m ${'"quoted"\n'.repeat(2000)}`;
    await c.update(id!, { status: "checking", event: { kind: "check", text: "e".repeat(9000), data: { claim: "c", verdict: "refuted", evidence, checker: "command" } } });
    const token = ["ghp", "_", "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z0123"].join("");
    await c.update(id!, { event: { kind: "check", text: "leak", data: { claim: token, verdict: "unproven", evidence: "", checker: "command" } } });
    const { events } = await shown(id!);
    expect(events.map((e) => (e["data"] as { verdict: string } | null)?.verdict).filter(Boolean)).toEqual(["refuted", "unproven"]);
    expect(JSON.stringify(events)).not.toContain(token);
    await c.finish(id!, "failed", "r".repeat(9000));
    expect((await shown(id!)).run["status"]).toBe("failed");
    expect(c.warnings()).toEqual([]);
  });

  test("a brief is the text of memory_brief, and a lesson is stored where the next brief finds it", async () => {
    await c.remember(["[observed] 2026-12-27 demo: run the snoozly export before the import"]);
    expect(await c.brief("run the snoozly export", 1500)).toContain("before the import");
    expect(c.warnings()).toEqual([]);
  });
});

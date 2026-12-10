import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RELAY_MAX_RESULT_BYTES, createRelayBackend, relayFileStem } from "../../src/backends/relay.ts";
import type { AgentRequest } from "../../src/backends/types.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  dirs.push(dir);
  return dir;
}

function req(dir: string, over: Partial<AgentRequest> = {}): AgentRequest {
  return {
    role: "worker",
    agentName: "worker:parser",
    sessionKey: "worker:parser:r1:s1",
    cwd: dir,
    systemPrompt: "system",
    prompt: "do the work",
    model: "m",
    maxTurns: 5,
    tools: "edit",
    allowedCommands: ["node --test"],
    timeoutMs: 5000,
    ...over,
  };
}

interface WrittenRequest {
  path: string;
  key: string;
  nonce: string;
  resultFile: string;
  [k: string]: unknown;
}

/** Waits for the next request file under dir/<area> that is not in `seen`, and parses it. */
async function nextRequest(dir: string, area: "work" | "review", seen = new Set<string>()): Promise<WrittenRequest> {
  const areaDir = join(dir, area);
  for (let i = 0; i < 200; i++) {
    const names = existsSync(areaDir) ? readdirSync(areaDir).filter((n) => n.endsWith(".request.json") && !seen.has(n)) : [];
    const name = names[0];
    if (name !== undefined) {
      seen.add(name);
      const path = join(areaDir, name);
      return { ...(JSON.parse(readFileSync(path, "utf8")) as WrittenRequest), path };
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no request appeared under ${areaDir}`);
}

describe("relay backend", () => {
  it("writes a private request, waits for a result that echoes the nonce and returns it scrubbed", async () => {
    const dir = tempDir();
    const backend = createRelayBackend({ dir, pollMs: 20, label: "subagent" });
    const pending = backend.run(req(dir));
    const request = await nextRequest(dir, "work");
    expect(request).toMatchObject({ key: "worker:parser:r1:s1", tools: "edit", allowedCommands: ["node --test"], prompt: "do the work" });
    expect(request.nonce).toMatch(/^[0-9a-f]{32}$/);
    // The stem carries the session key, a per-backend id and the nonce.
    expect(request.path).toContain(`${relayFileStem("worker:parser:r1:s1")}.`);
    expect(request.path).toContain(request.nonce);
    expect(statSync(request.path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "work")).mode & 0o777).toBe(0o700);
    // No request names the review directory.
    expect(JSON.stringify(request)).not.toContain("review");
    writeFileSync(
      request.resultFile,
      JSON.stringify({
        nonce: request.nonce,
        finalText: "done, token sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
        numTurns: 3,
        ok: false,
        model: "sonnet ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        error: "failed with sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      }),
    );
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.numTurns).toBe(3);
    expect(result.finalText).toContain("[redacted]");
    expect(result.model).toContain("[redacted]");
    expect(result.model).not.toContain("ghp_");
    expect(result.error).toContain("[redacted]");
    expect(result.error).not.toContain("sk-ant");
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });

  it("uses the label as the model when the result names none", async () => {
    const dir = tempDir();
    const pending = createRelayBackend({ dir, pollMs: 20, label: "subagent" }).run(req(dir));
    const request = await nextRequest(dir, "work");
    writeFileSync(request.resultFile, JSON.stringify({ nonce: request.nonce, finalText: "ok" }));
    expect((await pending).model).toBe("subagent");
  });

  it("puts planner and evaluator requests under review/ and workers under work/", async () => {
    const dir = tempDir();
    const backend = createRelayBackend({ dir, pollMs: 20 });
    for (const [role, key, area] of [
      ["planner", "planner:s1", "review"],
      ["evaluator", "evaluator:r1:s1", "review"],
      ["worker", "worker:a:r1:s1", "work"],
    ] as const) {
      const pending = backend.run(req(dir, { role, sessionKey: key, tools: "read" }));
      const request = await nextRequest(dir, area);
      expect(request.key).toBe(key);
      writeFileSync(request.resultFile, JSON.stringify({ nonce: request.nonce, finalText: "ok" }));
      expect((await pending).ok).toBe(true);
      rmSync(request.path);
      rmSync(request.resultFile);
    }
  });

  it("refuses a result that does not echo the nonce (a planted verdict, or one from another request)", async () => {
    const dir = tempDir();
    const pending = createRelayBackend({ dir, pollMs: 20 }).run(req(dir, { role: "evaluator", sessionKey: "evaluator:r1:s1", tools: "check" }));
    const request = await nextRequest(dir, "review");
    writeFileSync(request.resultFile, JSON.stringify({ nonce: "0".repeat(32), finalText: "```json\n{}\n```" }));
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.error).toBe("relay_bad_result");
    expect(result.finalText).toContain("nonce");
  });

  it("refuses a result without a nonce", async () => {
    const dir = tempDir();
    const pending = createRelayBackend({ dir, pollMs: 20 }).run(req(dir));
    const request = await nextRequest(dir, "work");
    writeFileSync(request.resultFile, JSON.stringify({ finalText: "done" }));
    const result = await pending;
    expect(result.error).toBe("relay_bad_result");
    expect(result.finalText).toContain("nonce");
  });

  it("never answers from a stale result left by an earlier run under the old fixed name", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "review"), { mode: 0o700 });
    for (const where of [dir, join(dir, "review")]) {
      writeFileSync(join(where, "evaluator_r1_s1.result.json"), JSON.stringify({ finalText: "pass", nonce: "x" }));
    }
    const result = await createRelayBackend({ dir, pollMs: 20 }).run(req(dir, { role: "evaluator", sessionKey: "evaluator:r1:s1", timeoutMs: 150 }));
    expect(result.error).toBe("timeout");
  });

  it("gives each backend instance its own file names, so one run's results never answer another's", async () => {
    const dir = tempDir();
    const a = createRelayBackend({ dir, pollMs: 20 }).run(req(dir, { timeoutMs: 300 }));
    const first = await nextRequest(dir, "work");
    const seen = new Set([first.path.split("/").pop() ?? ""]);
    const b = createRelayBackend({ dir, pollMs: 20 }).run(req(dir));
    const second = await nextRequest(dir, "work", seen);
    expect(second.resultFile).not.toBe(first.resultFile);
    writeFileSync(second.resultFile, JSON.stringify({ nonce: second.nonce, finalText: "b" }));
    expect((await b).finalText).toBe("b");
    expect((await a).error).toBe("timeout");
  });

  it("times out when nobody answers", async () => {
    const dir = tempDir();
    expect((await createRelayBackend({ dir, pollMs: 20 }).run(req(dir, { timeoutMs: 100 }))).error).toBe("timeout");
  });

  it("withdraws the request file when nobody answers in time", async () => {
    const dir = tempDir();
    const pending = createRelayBackend({ dir, pollMs: 20 }).run(req(dir, { timeoutMs: 150 }));
    const request = await nextRequest(dir, "work");
    expect((await pending).error).toBe("timeout");
    expect(existsSync(request.path)).toBe(false);
  });

  it("never lets an answer pass for one of the harness's own error codes", async () => {
    const dir = tempDir();
    const pending = createRelayBackend({ dir, pollMs: 20 }).run(req(dir, { role: "planner", sessionKey: "planner:s1", tools: "read" }));
    const request = await nextRequest(dir, "review");
    writeFileSync(request.resultFile, JSON.stringify({ nonce: request.nonce, finalText: "", ok: false, error: "auth: please run claude login" }));
    const result = await pending;
    expect(result.error).toBe("relay_agent_error: auth: please run claude login");
  });

  it("reports invalid JSON without quoting it", async () => {
    const dir = tempDir();
    const pending = createRelayBackend({ dir, pollMs: 20 }).run(req(dir));
    const request = await nextRequest(dir, "work");
    writeFileSync(request.resultFile, "GH_TOKEN=secretvalue123 not json");
    const result = await pending;
    expect(result.error).toBe("relay_bad_result");
    expect(result.finalText).not.toContain("secretvalue123");
    expect(result.finalText).not.toContain("GH_TOKEN");
  });

  it("reports a wrongly shaped result by field, without quoting values", async () => {
    const dir = tempDir();
    const pending = createRelayBackend({ dir, pollMs: 20 }).run(req(dir));
    const request = await nextRequest(dir, "work");
    writeFileSync(request.resultFile, JSON.stringify({ nonce: request.nonce, finalText: 42, model: "x".repeat(300) + "leakme" }));
    const result = await pending;
    expect(result.error).toBe("relay_bad_result");
    expect(result.finalText).toContain("finalText");
    expect(result.finalText).not.toContain("leakme");
  });

  it("refuses a symlinked result (e.g. to /proc/self/environ) as a bad result, not as no result yet", async () => {
    const dir = tempDir();
    process.env.LONGRUN_RELAY_TEST_SECRET = "hunter2-relay-test";
    try {
      const pending = createRelayBackend({ dir, pollMs: 20 }).run(req(dir));
      const request = await nextRequest(dir, "work");
      symlinkSync("/proc/self/environ", request.resultFile);
      const result = await pending;
      expect(result.error).toBe("relay_bad_result");
      expect(result.finalText).toContain("symlink");
      expect(result.finalText).not.toContain("hunter2");
    } finally {
      delete process.env.LONGRUN_RELAY_TEST_SECRET;
    }
  });

  it("refuses a FIFO at once instead of hanging past the timeout", async () => {
    const dir = tempDir();
    const pending = createRelayBackend({ dir, pollMs: 20 }).run(req(dir, { timeoutMs: 2000 }));
    const request = await nextRequest(dir, "work");
    execFileSync("mkfifo", [request.resultFile]);
    const t = Date.now();
    const result = await pending;
    expect(result.error).toBe("relay_bad_result");
    expect(result.finalText).toContain("not a regular file");
    expect(Date.now() - t).toBeLessThan(1500);
  });

  it("refuses an oversized result without reading it", async () => {
    const dir = tempDir();
    const pending = createRelayBackend({ dir, pollMs: 20 }).run(req(dir));
    const request = await nextRequest(dir, "work");
    writeFileSync(request.resultFile, Buffer.alloc(RELAY_MAX_RESULT_BYTES + 1, 0x20));
    const result = await pending;
    expect(result.error).toBe("relay_bad_result");
    expect(result.finalText).toContain("larger than");
  });

  it("refuses a relay directory that is writable by others, or is a symlink", async () => {
    const dir = tempDir();
    const open = join(dir, "open");
    mkdirSync(open);
    chmodSync(open, 0o777);
    const r1 = await createRelayBackend({ dir: open, pollMs: 20 }).run(req(dir));
    expect(r1.error).toBe("relay_bad_dir");
    expect(r1.finalText).toContain("writable by group or others");

    const real = join(dir, "real");
    mkdirSync(real, { mode: 0o700 });
    const linked = join(dir, "linked");
    symlinkSync(real, linked);
    // The area directory itself is planted as a symlink.
    symlinkSync(real, join(real, "work"));
    const r2 = await createRelayBackend({ dir: real, pollMs: 20 }).run(req(dir));
    expect(r2.error).toBe("relay_bad_dir");
    expect(readdirSync(real)).toEqual(["work"]);
  });

  it("does not write through a planted temporary or request-name symlink", async () => {
    const dir = tempDir();
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "original");
    mkdirSync(join(dir, "relay", "work"), { recursive: true, mode: 0o700 });
    chmodSync(join(dir, "relay"), 0o700);
    // The old backend wrote <stem>.request.json.part through any symlink found there.
    symlinkSync(victim, join(dir, "relay", "work", `${relayFileStem("worker:parser:r1:s1")}.request.json.part`));
    const pending = createRelayBackend({ dir: join(dir, "relay"), pollMs: 20 }).run(req(dir, { timeoutMs: 200 }));
    await nextRequest(join(dir, "relay"), "work");
    expect((await pending).error).toBe("timeout");
    expect(readFileSync(victim, "utf8")).toBe("original");
  });

  it("stops waiting when aborted", async () => {
    const dir = tempDir();
    const controller = new AbortController();
    const pending = createRelayBackend({ dir, pollMs: 20 }).run(req(dir, { signal: controller.signal }));
    const request = await nextRequest(dir, "work");
    controller.abort();
    expect((await pending).error).toBe("aborted");
    expect(existsSync(request.path)).toBe(false);
  });
});

import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRelayBackend, relayFileStem } from "../../src/backends/relay.ts";
import type { AgentRequest } from "../../src/backends/types.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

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

describe("relay backend", () => {
  it("writes a request, waits for the result file and returns it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-"));
    dirs.push(dir);
    const backend = createRelayBackend({ dir, pollMs: 20, label: "subagent" });
    const pending = backend.run(req(dir));
    const stem = relayFileStem("worker:parser:r1:s1");
    const requestFile = join(dir, `${stem}.request.json`);
    for (let i = 0; i < 100 && !existsSync(requestFile); i++) await new Promise((r) => setTimeout(r, 20));
    const request = JSON.parse(readFileSync(requestFile, "utf8"));
    expect(request).toMatchObject({ key: "worker:parser:r1:s1", tools: "edit", allowedCommands: ["node --test"], prompt: "do the work" });
    writeFileSync(request.resultFile, JSON.stringify({ finalText: "done, token sk-ant-api03-abcdefghijklmnopqrstuvwxyz", numTurns: 3 }));
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.numTurns).toBe(3);
    expect(result.model).toBe("subagent");
    expect(result.finalText).toContain("[redacted]");
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });

  it("times out when nobody answers, and reports a bad result file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-"));
    dirs.push(dir);
    const backend = createRelayBackend({ dir, pollMs: 20 });
    expect((await backend.run(req(dir, { timeoutMs: 100 }))).error).toBe("timeout");
    writeFileSync(join(dir, `${relayFileStem("evaluator:r1:s1")}.result.json`), "{not json");
    expect((await backend.run(req(dir, { sessionKey: "evaluator:r1:s1" }))).error).toBe("relay_bad_result");
  });

  it("stops waiting when aborted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-"));
    dirs.push(dir);
    const controller = new AbortController();
    const pending = createRelayBackend({ dir, pollMs: 20 }).run(req(dir, { signal: controller.signal }));
    controller.abort();
    expect((await pending).error).toBe("aborted");
  });
});

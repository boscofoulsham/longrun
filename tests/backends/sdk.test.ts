import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSdkBackend } from "../../src/backends/sdk.ts";
import type { QueryFn } from "../../src/backends/sdk.ts";
import { req } from "./helpers.ts";

const usage = { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 };

function fake(messages: unknown[], seen?: { params?: Parameters<QueryFn>[0] }): QueryFn {
  return async function* (params) {
    if (seen) seen.params = params;
    for (const m of messages) yield m;
  };
}

const toolMessages = [
  { type: "system", subtype: "init", session_id: "s1" },
  { type: "assistant", session_id: "s1", message: { content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "a", name: "Read", input: { file_path: "x" } }] } },
  { type: "user", session_id: "s1", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "data" }] } },
  { type: "assistant", session_id: "s1", message: { content: [{ type: "tool_use", id: "b", name: "Edit", input: { file_path: "x" } }] } },
  { type: "user", session_id: "s1", message: { content: [{ type: "tool_result", tool_use_id: "b", is_error: true, content: "nope" }] } },
  { type: "assistant", session_id: "s1", message: { content: [{ type: "tool_use", id: "c", name: "Bash", input: { command: "npm test" } }] } },
];

describe("sdk backend", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env["ANTHROPIC_API_KEY"];
    process.env["ANTHROPIC_API_KEY"] = "test-key";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env["ANTHROPIC_API_KEY"];
    else process.env["ANTHROPIC_API_KEY"] = saved;
  });

  it("maps a success result and tool calls", async () => {
    const seen: { params?: Parameters<QueryFn>[0] } = {};
    const backend = createSdkBackend({
      query: fake([...toolMessages, { type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: 0.05, usage, num_turns: 4, duration_ms: 900, session_id: "s1" }], seen),
    });
    const res = await backend.run(req("/tmp/x"));
    expect(res).toMatchObject({
      ok: true,
      finalText: "done",
      sessionId: "s1",
      costUsd: 0.05,
      numTurns: 4,
      durationMs: 900,
      usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 7, cacheWriteTokens: 3 },
    });
    expect(res.toolCalls.map((c) => [c.name, c.ok])).toEqual([["Read", true], ["Edit", false], ["Bash", false]]);
    expect(res.toolCalls[0]?.args).toBe('{"file_path":"x"}');
    expect(res.toolCalls[0]?.endOffsetMs).toBeGreaterThanOrEqual(res.toolCalls[0]?.startOffsetMs ?? 0);
    expect(res.error).toBeUndefined();

    const o = seen.params?.options ?? {};
    expect(seen.params?.prompt).toBe("Do the thing.");
    expect(o["permissionMode"]).toBe("dontAsk");
    expect(JSON.stringify(o)).not.toContain("bypassPermissions");
    // `tools` holds built-in tool names only; the Bash(...) rule strings belong in allowedTools.
    expect(o["tools"]).toEqual(["Read", "Glob", "Grep", "Write", "Edit", "Bash"]);
    expect(o["allowedTools"]).toEqual(["Read(./**)", "Edit(./**)", "Bash(npm test:*)"]);
    expect(o["disallowedTools"]).toContain("Bash(git push:*)");
    expect(o["disallowedTools"]).toContain("Edit(~/.claude/**)");
    expect(o["disallowedTools"]).toContain("Read(~/.claude/**)");
    expect(o["disallowedTools"]).toContain(`Edit(/${process.env["CLAUDE_CONFIG_DIR"]}/**)`);
    expect(o["disallowedTools"]).toContain(`Read(/${process.env["CLAUDE_CONFIG_DIR"]}/**)`);
    expect(o["maxTurns"]).toBe(7);
    expect(o["model"]).toBe("claude-test");
    expect(o["systemPrompt"]).toEqual({ type: "preset", preset: "claude_code", append: "You are a worker." });
    expect(o["abortController"]).toBeInstanceOf(AbortController);
    expect(o).not.toHaveProperty("mcpServers");
    // Set explicitly, never left to the SDK's default: the repo's settings and CLAUDE.md are not loaded.
    expect(o["settingSources"]).toEqual(["user"]);
    // The same --settings as the CLI backend: no hooks, no auto memory, no output style.
    expect(JSON.parse((o["extraArgs"] as { settings: string }).settings)).toEqual({
      disableAllHooks: true,
      agent: "",
      autoMemoryEnabled: false,
      autoMemoryDirectory: `${process.env["CLAUDE_CONFIG_DIR"]}/longrun-no-memory`,
      outputStyle: "longrun-no-output-style",
      env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
    });
  });

  it("passes an allowlisted env to the SDK, without the parent's other secrets", async () => {
    const seen: { params?: Parameters<QueryFn>[0] } = {};
    const names = ["GH_TOKEN", "AWS_SECRET_ACCESS_KEY", "FOO_SECRET"];
    for (const n of names) process.env[n] = "x";
    try {
      await createSdkBackend({ query: fake([{ type: "result", subtype: "success", is_error: false, result: "ok", usage, num_turns: 1 }], seen) }).run(req("/tmp/x"));
    } finally {
      for (const n of names) delete process.env[n];
    }
    const env = seen.params?.options["env"] as Record<string, string>;
    expect(env["ANTHROPIC_API_KEY"]).toBe("test-key");
    expect(env["PATH"]).toBeDefined();
    for (const n of names) expect(env).not.toHaveProperty(n);
  });


  it("passes maxBudgetUsd when set and reports error_max_budget_usd", async () => {
    const seen: { params?: Parameters<QueryFn>[0] } = {};
    const backend = createSdkBackend({
      query: fake([{ type: "result", subtype: "error_max_budget_usd", is_error: false, usage, num_turns: 2, duration_ms: 10, session_id: "s" }], seen),
    });
    const res = await backend.run({ ...req("/tmp/x"), maxBudgetUsd: 2.5 } as ReturnType<typeof req>);
    expect(res.error).toBe("error_max_budget_usd");
    expect(seen.params?.options["maxBudgetUsd"]).toBe(2.5);
  });

  it("reports error_max_turns as not ok with the subtype as error", async () => {
    const backend = createSdkBackend({
      query: fake([{ type: "result", subtype: "error_max_turns", is_error: false, usage, num_turns: 7, duration_ms: 10, session_id: "s" }]),
    });
    const res = await backend.run(req("/tmp/x"));
    expect(res.ok).toBe(false);
    expect(res.error).toBe("error_max_turns");
    expect(res.numTurns).toBe(7);
  });

  it("reports no_result when the stream ends without a result", async () => {
    const res = await createSdkBackend({ query: fake(toolMessages) }).run(req("/tmp/x"));
    expect(res.ok).toBe(false);
    expect(res.error).toBe("no_result");
    expect(res.toolCalls).toHaveLength(3);
  });

  it("fails fast with an auth error when ANTHROPIC_API_KEY is unset", async () => {
    delete process.env["ANTHROPIC_API_KEY"];
    await expect(createSdkBackend({ query: fake([]) }).run(req("/tmp/x"))).rejects.toMatchObject({ code: "auth" });
  });

  it("times out and aborts the query", async () => {
    let signal: AbortSignal | undefined;
    const query: QueryFn = async function* (params) {
      signal = (params.options["abortController"] as AbortController).signal;
      await new Promise((_r, rej) => signal?.addEventListener("abort", () => rej(new Error("aborted"))));
      yield {};
    };
    const res = await createSdkBackend({ query }).run(req("/tmp/x", { timeoutMs: 30 }));
    expect(res.error).toBe("timeout");
    expect(res.ok).toBe(false);
    expect(signal?.aborted).toBe(true);
  });

  it("aborts when the request signal fires", async () => {
    const ac = new AbortController();
    const query: QueryFn = async function* (params) {
      const s = (params.options["abortController"] as AbortController).signal;
      await new Promise((_r, rej) => s.addEventListener("abort", () => rej(new Error("aborted"))));
      yield {};
    };
    const p = createSdkBackend({ query }).run(req("/tmp/x", { signal: ac.signal }));
    setTimeout(() => ac.abort(), 20);
    expect((await p).error).toBe("aborted");
  });

  it("turns an SDK exception into a failed result", async () => {
    const query: QueryFn = async function* () {
      throw new Error("boom");
      yield {};
    };
    const res = await createSdkBackend({ query }).run(req("/tmp/x"));
    expect(res).toMatchObject({ ok: false, error: "sdk_error", finalText: "boom" });
  });

  it("throws sdk_missing when the package is not installed", async () => {
    await expect(createSdkBackend().run(req("/tmp/x"))).rejects.toMatchObject({
      code: "sdk_missing",
      message: "Install @anthropic-ai/claude-agent-sdk to use --backend sdk",
    });
  });
});

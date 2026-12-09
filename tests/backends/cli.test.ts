import { chmodSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCliBackend } from "../../src/backends/cli.ts";
import { req, rmDir, tmpDir } from "./helpers.ts";

const fake = path.resolve(import.meta.dirname, "../fixtures/backends/fake-claude.mjs");

describe("cli backend", () => {
  let dir: string;
  let out: string;
  let savedBase: string | undefined;
  beforeEach(() => {
    chmodSync(fake, 0o755);
    dir = tmpDir();
    out = path.join(dir, "call.json");
    savedBase = process.env["ANTHROPIC_BASE_URL"];
    process.env["ANTHROPIC_BASE_URL"] = "http://dev-container.invalid";
  });
  afterEach(() => {
    if (savedBase === undefined) delete process.env["ANTHROPIC_BASE_URL"];
    else process.env["ANTHROPIC_BASE_URL"] = savedBase;
    rmDir(dir);
  });

  const backend = (mode: string, extra: Record<string, string> = {}, mcpConfig?: string) =>
    createCliBackend({ claudePath: fake, extraEnv: { FAKE_CLAUDE_OUT: out, FAKE_CLAUDE_MODE: mode, ...extra }, ...(mcpConfig ? { mcpConfig } : {}) });

  it("parses the stream, ignores non-JSON lines and builds a safe argv", async () => {
    const res = await backend("success", {}, "/etc/mcp.json").run(req(dir, { allowedCommands: ["npm test"] }));
    expect(res).toMatchObject({
      ok: true,
      finalText: "all done",
      sessionId: "sess-1",
      costUsd: 0.0123,
      numTurns: 3,
      durationMs: 4321,
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 5 },
    });
    expect(res.toolCalls.map((c) => [c.name, c.ok])).toEqual([["Read", true], ["Bash", false]]);

    const call = JSON.parse(readFileSync(out, "utf8")) as { argv: string[]; env: Record<string, string | null>; stdin: string; cwd: string };
    const { argv } = call;
    expect(call.stdin).toBe("Do the thing.");
    expect(argv[0]).toBe("-p");
    expect(argv[argv.indexOf("--output-format") + 1]).toBe("stream-json");
    expect(argv).toContain("--verbose");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).toContain("--no-session-persistence");
    // --tools restricts the built-in tools that exist at all, not just which are pre-approved.
    expect(argv[argv.indexOf("--tools") + 1]?.split(",").sort()).toEqual(["Bash", "Edit", "Glob", "Grep", "Read", "Write"]);
    expect(argv[argv.indexOf("--max-turns") + 1]).toBe("7");
    expect(argv[argv.indexOf("--model") + 1]).toBe("claude-test");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(argv[argv.indexOf("--append-system-prompt") + 1]).toBe("You are a worker.");
    expect(argv[argv.indexOf("--mcp-config") + 1]).toBe("/etc/mcp.json");
    expect(argv.join(" ")).not.toContain("bypassPermissions");
    const allowed = argv.slice(argv.indexOf("--allowedTools") + 1, argv.indexOf("--disallowedTools"));
    expect(allowed).toEqual(["Read", "Glob", "Grep", "Write", "Edit", "Bash(npm test:*)"]);
    const disallowed = argv.slice(argv.indexOf("--disallowedTools") + 1, argv.indexOf("--append-system-prompt"));
    expect(disallowed).toEqual(["Bash(git push:*)", "Bash(git remote:*)", "Bash(git config:*)", "WebFetch", "WebSearch"]);
    expect(call.env.ANTHROPIC_BASE_URL).toBeNull();
    expect(call.cwd).toBe(dir);
  });

  it("strips ANTHROPIC_BASE_URL unless extraEnv sets it", async () => {
    await backend("success", { ANTHROPIC_BASE_URL: "http://proxy.invalid" }).run(req(dir));
    expect(JSON.parse(readFileSync(out, "utf8")).env.ANTHROPIC_BASE_URL).toBe("http://proxy.invalid");
  });

  it("maps a non-success subtype to its error", async () => {
    const res = await backend("max_turns").run(req(dir));
    expect(res).toMatchObject({ ok: false, error: "error_max_turns" });
  });

  it("reports auth when the result is an auth error", async () => {
    const res = await backend("auth_error").run(req(dir));
    expect(res).toMatchObject({ ok: false, error: "auth" });
  });

  it("reports auth when the process exits non-zero with auth in stderr", async () => {
    const res = await backend("exit_auth").run(req(dir));
    expect(res).toMatchObject({ ok: false, error: "auth" });
  });

  it("reports no_result when the stream has no result event", async () => {
    const res = await backend("no_result").run(req(dir));
    expect(res).toMatchObject({ ok: false, error: "no_result" });
  });

  it("kills the child on timeout", async () => {
    const started = Date.now();
    const res = await backend("hang").run(req(dir, { timeoutMs: 300 }));
    expect(res).toMatchObject({ ok: false, error: "timeout" });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("kills the child when the signal aborts", async () => {
    const ac = new AbortController();
    const p = backend("hang").run(req(dir, { signal: ac.signal }));
    setTimeout(() => ac.abort(), 200);
    expect((await p).error).toBe("aborted");
  });

  it("throws cli_missing when the executable does not exist", async () => {
    await expect(createCliBackend({ claudePath: path.join(dir, "nope") }).run(req(dir))).rejects.toMatchObject({ code: "cli_missing" });
  });
});

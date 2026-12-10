import { chmodSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliBackend } from "../../src/backends/cli.ts";
import { req, rmDir, tmpDir } from "./helpers.ts";

const tracked = vi.hoisted(() => ({ live: new Set<number>(), everTracked: [] as number[], untrackCalls: [] as number[] }));
vi.mock("../../src/core/children.ts", () => ({
  trackGroup: (pid: number) => {
    tracked.live.add(pid);
    tracked.everTracked.push(pid);
  },
  untrackGroup: (pid: number) => {
    tracked.live.delete(pid);
    tracked.untrackCalls.push(pid);
  },
  killAllGroups: () => undefined,
}));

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
    // File tools are approved only inside the session's cwd; a bare Read or Edit would approve any path.
    expect(allowed).toEqual(["Read(./**)", "Edit(./**)", "Bash(npm test:*)"]);
    const disallowed = argv.slice(argv.indexOf("--disallowedTools") + 1, argv.indexOf("--append-system-prompt"));
    // The last rule is for the CLAUDE_CONFIG_DIR tests/setup.ts sets.
    const cfg = process.env["CLAUDE_CONFIG_DIR"];
    expect(disallowed).toEqual(["Bash(git push:*)", "Bash(git remote:*)", "Bash(git config:*)", "Edit(~/.claude/**)", "Read(~/.claude/**)", "WebFetch", "WebSearch", `Edit(/${cfg}/**)`, `Read(/${cfg}/**)`]);
    expect(call.env.ANTHROPIC_BASE_URL).toBeNull();
    expect(call.cwd).toBe(dir);
  });

  it("loads only the user's settings in every session, so repo hooks, env and CLAUDE.md never apply", async () => {
    for (const over of [
      { role: "planner" as const, tools: "read" as const },
      { role: "worker" as const, tools: "edit" as const },
      { role: "evaluator" as const, tools: "check" as const },
    ]) {
      await backend("success").run(req(dir, over));
      const { argv } = JSON.parse(readFileSync(out, "utf8")) as { argv: string[] };
      const at = argv.indexOf("--setting-sources");
      expect(at).toBeGreaterThan(0);
      expect(argv[at + 1]).toBe("user");
      expect(argv.filter((a) => a === "--setting-sources")).toHaveLength(1);
      // Before the variadic tool lists, so it cannot be read as one more tool name.
      expect(at).toBeLessThan(argv.indexOf("--allowedTools"));
    }
  });

  it("switches hooks, auto memory and output styles off in every session with --settings, and in the environment", async () => {
    await backend("success").run(req(dir));
    const { argv, env } = JSON.parse(readFileSync(out, "utf8")) as { argv: string[]; env: Record<string, string | null> };
    const at = argv.indexOf("--settings");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(argv.indexOf("--allowedTools"));
    expect(JSON.parse(argv[at + 1] as string)).toEqual({
      disableAllHooks: true,
      agent: "",
      autoMemoryEnabled: false,
      autoMemoryDirectory: `${process.env["CLAUDE_CONFIG_DIR"]}/longrun-no-memory`,
      outputStyle: "longrun-no-output-style",
      env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
    });
    expect(env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"]).toBe("1");
  });

  it("strips ANTHROPIC_BASE_URL unless extraEnv sets it", async () => {
    await backend("success", { ANTHROPIC_BASE_URL: "http://proxy.invalid" }).run(req(dir));
    expect(JSON.parse(readFileSync(out, "utf8")).env.ANTHROPIC_BASE_URL).toBe("http://proxy.invalid");
  });

  it("gives the agent an allowlisted environment, not the parent's secrets", async () => {
    const names = ["GH_TOKEN", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "OPENAI_API_KEY", "FOO_SECRET", "ANTHROPIC_API_KEY"];
    const saved = names.map((n) => process.env[n]);
    for (const n of names) process.env[n] = `value-of-${n}`;
    try {
      await backend("success").run(req(dir));
    } finally {
      names.forEach((n, i) => {
        const v = saved[i];
        if (v === undefined) delete process.env[n];
        else process.env[n] = v;
      });
    }
    const { envKeys } = JSON.parse(readFileSync(out, "utf8")) as { envKeys: string[] };
    for (const n of ["GH_TOKEN", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "OPENAI_API_KEY", "FOO_SECRET"]) expect(envKeys).not.toContain(n);
    expect(envKeys).toContain("PATH");
    expect(envKeys).toContain("ANTHROPIC_API_KEY");
  });

  it("maps a non-success subtype to its error", async () => {
    const res = await backend("max_turns").run(req(dir));
    expect(res).toMatchObject({ ok: false, error: "error_max_turns" });
  });

  it("passes --max-budget-usd only when a budget is set, and maps the budget error", async () => {
    await backend("success").run(req(dir));
    expect(JSON.parse(readFileSync(out, "utf8")).argv).not.toContain("--max-budget-usd");
    const res = await backend("max_budget").run({ ...req(dir), maxBudgetUsd: 2.5 } as ReturnType<typeof req>);
    expect(res).toMatchObject({ ok: false, error: "error_max_budget_usd" });
    const { argv } = JSON.parse(readFileSync(out, "utf8")) as { argv: string[] };
    expect(argv[argv.indexOf("--max-budget-usd") + 1]).toBe("2.5");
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

  describe("process groups", () => {
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      // A killed process whose parent has gone stays a zombie until init reaps it; it no longer runs.
      try {
        return !/^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
      } catch {
        return true;
      }
    };
    const waitDead = async (pid: number): Promise<boolean> => {
      for (let i = 0; i < 100; i++) {
        if (!alive(pid)) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    };

    it("kills a tool subprocess left behind when the session times out", async () => {
      const pidfile = path.join(dir, "child.pid");
      const res = await backend("orphan_hang", { FAKE_CLAUDE_PIDFILE: pidfile }).run(req(dir, { timeoutMs: 500 }));
      expect(res.error).toBe("timeout");
      const pid = Number(readFileSync(pidfile, "utf8"));
      expect(pid).toBeGreaterThan(1);
      expect(await waitDead(pid)).toBe(true);
    });

    it("kills a tool subprocess left behind when the session is aborted", async () => {
      const pidfile = path.join(dir, "child.pid");
      const ac = new AbortController();
      const p = backend("orphan_hang", { FAKE_CLAUDE_PIDFILE: pidfile }).run(req(dir, { signal: ac.signal, timeoutMs: 30_000 }));
      for (let i = 0; i < 100 && !existsSync(pidfile); i++) await new Promise((r) => setTimeout(r, 50));
      ac.abort();
      expect((await p).error).toBe("aborted");
      expect(await waitDead(Number(readFileSync(pidfile, "utf8")))).toBe(true);
    });

    it("reaps a stray child when the session ends normally, and does not wait for it", async () => {
      const pidfile = path.join(dir, "child.pid");
      const started = Date.now();
      const res = await backend("orphan_exit", { FAKE_CLAUDE_PIDFILE: pidfile }).run(req(dir));
      expect(res.ok).toBe(true);
      // The child sleeps for 60 s and would hold stdout open; the group kill frees it at once.
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(await waitDead(Number(readFileSync(pidfile, "utf8")))).toBe(true);
    });
  });

  describe("process group tracking", () => {
    it("tracks the group while the session runs and untracks it afterwards", async () => {
      tracked.live.clear();
      tracked.everTracked.length = 0;
      const ac = new AbortController();
      const p = backend("hang").run(req(dir, { signal: ac.signal, timeoutMs: 30_000 }));
      for (let i = 0; i < 100 && tracked.live.size === 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(tracked.live.size).toBe(1);
      ac.abort();
      await p;
      expect(tracked.live.size).toBe(0);
      expect(tracked.everTracked).toHaveLength(1);
    });

    it("untracks after a normal finish and after a spawn failure", async () => {
      tracked.live.clear();
      tracked.everTracked.length = 0;
      await backend("success").run(req(dir));
      expect(tracked.live.size).toBe(0);
      expect(tracked.everTracked).toHaveLength(1);
      await expect(createCliBackend({ claudePath: path.join(dir, "missing") }).run(req(dir))).rejects.toThrow();
      expect(tracked.live.size).toBe(0);
    });
  });
});

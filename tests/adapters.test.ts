import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAdapter } from "../src/adapters/fake.ts";
import { getAdapter, registerAdapter } from "../src/adapters/index.ts";
import { baseEnv, classifyFailure, runProcess, scrubSecrets } from "../src/adapters/process.ts";
import type { AgentRequest, ModelRef } from "../src/types.ts";

const fake = (name: string): string => resolve(import.meta.dirname, "fakes", `${name}.mjs`);
const ref = (adapter: string, extra: Partial<ModelRef> = {}): ModelRef => ({ id: adapter, adapter, lab: "lab", bin: fake(adapter), ...extra });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "adapters-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const req = (prompt: string, extra: Partial<AgentRequest> = {}): AgentRequest => ({
  role: "builder", prompt, cwd: dir, access: "write", timeoutMs: 20_000, ...extra,
});
const run = (adapter: string, prompt: string, extra: Partial<AgentRequest> = {}, m: Partial<ModelRef> = {}) =>
  getAdapter(adapter).run(ref(adapter, m), req(prompt, extra));
const alive = (pid: number): boolean => {
  try {
    // A killed process that nobody has collected yet is dead for our purposes.
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

describe("replies and usage", () => {
  it("claude sums usage over every model", async () => {
    const r = await run("claude", "hello");
    expect(r).toMatchObject({ ok: true, text: "Finished.\nOUTCOME: done", sessionId: "s1", model: "fake-small" });
    expect(r.usage).toEqual({ inputTokens: 205, cachedTokens: 1000, outputTokens: 95, costUsd: 0.001, known: true });
  });
  it("codex sums every turn and takes cached input out", async () => {
    const r = await run("codex", "hello");
    expect(r).toMatchObject({ ok: true, text: "Finished.\nOUTCOME: done", sessionId: "t1" });
    expect(r.usage).toMatchObject({ inputTokens: 90, cachedTokens: 210, outputTokens: 50, known: true });
  });
  it("gemini keeps the reply after the last tool and counts thinking as output", async () => {
    const r = await run("gemini", "hello");
    expect(r).toMatchObject({ ok: true, text: "Finished.\nOUTCOME: done", model: "fake-flash" });
    expect(r.usage).toMatchObject({ inputTokens: 600, cachedTokens: 400, outputTokens: 300 });
  });
  it("antigravity reads the result event, and an empty answer is a failure", async () => {
    const r = await run("antigravity", "hello");
    expect(r).toMatchObject({ ok: true, text: "Finished.\nOUTCOME: done", usage: { inputTokens: 600, cachedTokens: 400, outputTokens: 300 } });
    expect((await run("antigravity", "fake:refused")).failure?.message).toMatch(/without an answer/);
    expect((await getAdapter("antigravity").available(ref("antigravity", { model: "claude-x" }))).ok).toBe(false);
  });
});

describe("failures", () => {
  for (const adapter of ["claude", "codex", "gemini", "antigravity"]) {
    it(`${adapter} tells a limit, a busy server and a missing sign-in apart`, async () => {
      const [limit, busy, auth] = await Promise.all(["limit", "busy", "noauth"].map((s) => run(adapter, `fake:${s}`)));
      expect([limit!.failure?.kind, busy!.failure?.kind, auth!.failure?.kind]).toEqual(["limit", "transient", "auth"]);
      expect(limit!.ok).toBe(false);
      expect(limit!.usage.known).toBe(false);
    });
    it(`${adapter} does not call garbage a success`, async () => {
      const r = await run(adapter, "fake:garbage");
      expect(r.failure?.kind).toBe("error");
      expect(r.usage.known).toBe(false);
    });
  }
  it("passes on a reset time only when it is unambiguous", async () => {
    expect((await run("claude", "fake:limit")).failure?.resetsAt).toBe(new Date(1798707600_000).toISOString());
    expect((await run("codex", "fake:limit")).failure?.resetsAt).toBe(new Date(2026, 11, 27, 15, 5).toISOString());
    expect((await run("gemini", "fake:limit")).failure?.resetsAt).toBeUndefined();
  });
  it("reports a missing binary without throwing", async () => {
    for (const name of ["claude", "codex", "gemini", "antigravity"]) {
      const m = ref(name, { bin: join(dir, "nope") });
      expect((await getAdapter(name).available(m)).ok).toBe(false);
      const r = await getAdapter(name).run(m, req("hi"));
      expect(r.failure).toMatchObject({ kind: "error" });
      expect(r.failure?.message).toContain("Could not start");
    }
  });
});

describe("stopping", () => {
  const grandchild = async (): Promise<number> => {
    const file = join(dir, "grandchild.pid");
    await vi.waitFor(() => expect(readFileSync(file, "utf8")).toMatch(/\d/), { timeout: 10_000 });
    return Number(readFileSync(file, "utf8"));
  };
  it("a timeout kills the grandchildren too, even when SIGTERM is ignored", async () => {
    const r = await run("claude", "fake:hang", { timeoutMs: 1_500 });
    expect(r.failure?.kind).toBe("timeout");
    const pid = await grandchild();
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
  });
  it("an abort stops the session", async () => {
    const stop = new AbortController();
    const pending = run("claude", "fake:hang", { signal: stop.signal });
    const pid = await grandchild();
    stop.abort();
    expect((await pending).failure?.kind).toBe("aborted");
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
    expect((await run("claude", "hi", { signal: stop.signal })).failure?.kind).toBe("aborted");
  });
});

describe("secrets and environment", () => {
  it("keeps secrets out of the log, the reply and the failure", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "plain-value-0123456789");
    const logFile = join(dir, "logs", "s.log");
    const r = await run("claude", "fake:secret", { logFile });
    const log = readFileSync(logFile, "utf8");
    for (const secret of ["ghp_a1B2", "z9z9z9z9", "plain-value-0123456789"]) {
      expect(log).not.toContain(secret);
      expect(r.text).not.toContain(secret);
    }
    expect(log).toContain("[redacted]");
  });
  it("scrubs secret shapes and leaves ordinary text alone", () => {
    expect(scrubSecrets('{"api_key":"abc123def456ghi"} https://bob:hunter2@example.com')).not.toMatch(/abc123|hunter2/);
    const code = 'const password: string = passwordField; {"input_tokens": 123456789012}';
    expect(scrubSecrets(code)).toBe(code);
  });
  it("passes only the allowlist, and API keys only when asked", async () => {
    for (const [k, v] of Object.entries({ GH_TOKEN: "x", AWS_SECRET_ACCESS_KEY: "x", ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "x", GEMINI_API_KEY: "x", LONGRUN_ALLOW_API_KEYS: "" })) vi.stubEnv(k, v);
    expect(baseEnv()).not.toHaveProperty("GH_TOKEN");
    const seen = async (name: string): Promise<string[]> => (JSON.parse((await run(name, "fake:env")).text) as { env: string[] }).env;
    for (const name of ["claude", "codex", "gemini", "antigravity"]) {
      const env = await seen(name);
      expect(env).toContain("PATH");
      for (const banned of ["GH_TOKEN", "AWS_SECRET_ACCESS_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) expect(env).not.toContain(banned);
      expect(env.includes("GEMINI_API_KEY")).toBe(name === "gemini");
    }
    vi.stubEnv("LONGRUN_ALLOW_API_KEYS", "1");
    expect(await seen("claude")).toContain("ANTHROPIC_API_KEY");
    expect(await seen("codex")).toContain("OPENAI_API_KEY");
  });
  it("never puts the prompt in argv and narrows the tools for read access", async () => {
    const seen = async (name: string, access: "read" | "write") =>
      JSON.parse((await run(name, "fake:env please", { access })).text) as { args: string[]; prompt: string; policy?: string | null };
    for (const name of ["claude", "codex", "gemini", "antigravity"]) {
      const got = await seen(name, "write");
      expect(got.prompt).toContain("please");
      expect(got.args.join(" ")).not.toContain("please");
    }
    expect((await seen("claude", "read")).args).toContain("Edit,Write,NotebookEdit");
    expect((await seen("codex", "read")).args).toContain("read-only");
    expect((await seen("gemini", "read")).policy).toContain('decision = "deny"');
    expect((await seen("antigravity", "read")).args.join(" ")).toMatch(/"deny":\["write_file/);
  });
});

describe("volume and odd input", () => {
  it("still finds the result after more output than is kept", async () => {
    const r = await run("claude", "fake:flood");
    expect(r).toMatchObject({ ok: true, text: "after the flood" });
  });
  it("survives a child that never reads a large prompt", async () => {
    const r = await runProcess({ argv: ["true"], cwd: dir, env: baseEnv(), stdin: "x".repeat(5_000_000), timeoutMs: 10_000 });
    expect(r.code).toBe(0);
  });
  it("does not hang on a background process that holds the pipes", async () => {
    const r = await runProcess({ argv: ["sh", "-c", "sleep 60 & echo $!"], cwd: dir, env: baseEnv(), timeoutMs: 30_000 });
    expect(r.durationMs).toBeLessThan(10_000);
    await vi.waitFor(() => expect(alive(Number(r.stdout))).toBe(false));
  });
});

describe("generic, fake and the registry", () => {
  const sh = (script: string): ModelRef => ({ id: "own", adapter: "generic", lab: "me", model: "m1", command: ["sh", "-c", script, "sh", "{access}", "{model}"] });
  it("reads the reply from stdout and an optional usage line", async () => {
    const r = await getAdapter("generic").run(sh(`cat; echo " $1 $2"; echo '{"longrun_usage":{"input":1,"cached":2,"output":3}}'`), req("hi"));
    expect(r).toMatchObject({ ok: true, text: "hi write m1", usage: { inputTokens: 1, cachedTokens: 2, outputTokens: 3, known: true } });
  });
  it("leaves usage unknown and classifies a failure from the output", async () => {
    expect((await getAdapter("generic").run(sh("echo done"), req("hi"))).usage.known).toBe(false);
    const r = await getAdapter("generic").run(sh("echo 'usage limit reached' >&2; exit 1"), req("hi"));
    expect(r.failure?.kind).toBe("limit");
  });
  it("registers fakes and names the adapters it knows", async () => {
    registerAdapter(new FakeAdapter("scripted", (_ref, _req, call) => ({ text: `call ${call}` })));
    expect((await getAdapter("scripted").run(ref("claude"), req("hi"))).text).toBe("call 1");
    expect(() => getAdapter("nope")).toThrow(/Unknown adapter "nope"/);
    expect(existsSync(fake("claude"))).toBe(true);
  });
  it("checks sign-in without a model call", async () => {
    for (const name of ["claude", "codex", "antigravity"]) {
      expect((await getAdapter(name).available(ref(name))).ok).toBe(true);
      expect((await getAdapter(name).available(ref(name, { env: { FAKE_SCENARIO: "noauth" } }))).ok).toBe(false);
    }
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "");
    expect((await getAdapter("gemini").available(ref("gemini"))).ok).toBe(false);
    vi.stubEnv("GEMINI_API_KEY", "x");
    expect((await getAdapter("gemini").available(ref("gemini"))).ok).toBe(true);
  });
  it("classifies shared wording", () => {
    expect(classifyFailure("You’ve hit your usage limit").kind).toBe("limit");
    expect(classifyFailure("429 Too Many Requests").kind).toBe("transient");
    expect(classifyFailure("syntax error").kind).toBe("error");
  });
});

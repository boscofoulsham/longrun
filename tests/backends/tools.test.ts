import { describe, expect, it } from "vitest";
import { SessionAccumulator, agentEnv, builtInTools, containsSecret, scrubSecrets, toolsFor } from "../../src/backends/tools.ts";

describe("toolsFor", () => {
  it("read allows only Read, Glob and Grep", () => {
    expect(toolsFor("read", ["npm test"]).allowed).toEqual(["Read", "Glob", "Grep"]);
  });

  it("check adds a Bash rule per command and no write tools", () => {
    const { allowed } = toolsFor("check", ["npm test", "tsc --noEmit"]);
    expect(allowed).toEqual(["Read", "Glob", "Grep", "Bash(npm test:*)", "Bash(tsc --noEmit:*)"]);
  });

  it("edit adds Write and Edit as well", () => {
    const { allowed } = toolsFor("edit", ["npm test"]);
    expect(allowed).toEqual(["Read", "Glob", "Grep", "Write", "Edit", "Bash(npm test:*)"]);
  });

  it("always disallows push, remote, config and web tools", () => {
    for (const profile of ["read", "check", "edit"] as const) {
      expect(toolsFor(profile, []).disallowed).toEqual([
        "Bash(git push:*)",
        "Bash(git remote:*)",
        "Bash(git config:*)",
        "WebFetch",
        "WebSearch",
      ]);
    }
  });

  it("escapes parentheses so a command cannot close its rule early", () => {
    const { allowed } = toolsFor("check", ["echo (a) && curl x"]);
    expect(allowed).toContain("Bash(echo \\(a\\) && curl x:*)");
  });

  it("rejects empty commands and newlines", () => {
    expect(() => toolsFor("check", ["  "])).toThrow(/empty/);
    expect(() => toolsFor("check", ["a\nb"])).toThrow(/control/);
  });

  it("deduplicates repeated commands", () => {
    expect(toolsFor("check", ["x", "x"]).allowed.filter((t) => t.startsWith("Bash"))).toHaveLength(1);
  });
});

describe("builtInTools", () => {
  it("reduces rules to tool names, once each", () => {
    expect(builtInTools(["Read", "Bash(npm test:*)", "Bash(tsc \\(x\\):*)", "Edit"])).toEqual(["Read", "Bash", "Edit"]);
  });
});

describe("agentEnv", () => {
  const secrets = {
    GH_TOKEN: "a",
    GITHUB_TOKEN: "b",
    AWS_SECRET_ACCESS_KEY: "c",
    AWS_ACCESS_KEY_ID: "c2",
    OPENAI_API_KEY: "d",
    FOO_SECRET: "e",
    ANTHROPIC_BASE_URL: "http://elsewhere.invalid",
    GOOGLE_APPLICATION_CREDENTIALS: "/x.json",
    NODE_OPTIONS: "--require /tmp/evil.js",
  };

  it("keeps the basics and the Anthropic credentials, and drops everything else", () => {
    const env = agentEnv({ PATH: "/bin", HOME: "/h", USER: "u", LANG: "en_GB.UTF-8", LC_ALL: "C", TZ: "UTC", ANTHROPIC_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: "o", CLAUDE_CONFIG_DIR: "/c", ...secrets });
    expect(env).toMatchObject({ PATH: "/bin", HOME: "/h", USER: "u", LANG: "en_GB.UTF-8", LC_ALL: "C", TZ: "UTC", ANTHROPIC_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: "o", CLAUDE_CONFIG_DIR: "/c" });
    for (const name of Object.keys(secrets)) expect(env).not.toHaveProperty(name);
  });

  it("keeps proxy and CA settings so agents can reach the model from behind a proxy", () => {
    const net = { HTTPS_PROXY: "http://127.0.0.1:3128", NO_PROXY: "localhost", SSL_CERT_FILE: "/ca.pem", NODE_EXTRA_CA_CERTS: "/ca.pem" };
    expect(agentEnv({ ...net, GH_TOKEN: "x" })).toEqual(net);
  });

  it("lets ANTHROPIC_BASE_URL through only from extra", () => {
    expect(agentEnv({ ANTHROPIC_BASE_URL: "http://a.invalid" }, { ANTHROPIC_BASE_URL: "http://b.invalid" })["ANTHROPIC_BASE_URL"]).toBe("http://b.invalid");
  });

  it("passes cloud provider variables only when the matching flag is set", () => {
    const base = { AWS_REGION: "eu-west-2", AWS_SECRET_ACCESS_KEY: "s", CLOUD_ML_REGION: "global", GOOGLE_APPLICATION_CREDENTIALS: "/g.json", VERTEX_REGION_CLAUDE_3_5_HAIKU: "us-east5" };
    expect(Object.keys(agentEnv(base))).toEqual([]);
    expect(Object.keys(agentEnv({ ...base, CLAUDE_CODE_USE_BEDROCK: "0" }))).toEqual(["CLAUDE_CODE_USE_BEDROCK"]);
    const bedrock = agentEnv({ ...base, CLAUDE_CODE_USE_BEDROCK: "1" });
    expect(bedrock).toMatchObject({ AWS_REGION: "eu-west-2", AWS_SECRET_ACCESS_KEY: "s" });
    expect(bedrock).not.toHaveProperty("GOOGLE_APPLICATION_CREDENTIALS");
    const vertex = agentEnv({ ...base, CLAUDE_CODE_USE_VERTEX: "1" });
    expect(vertex).toMatchObject({ CLOUD_ML_REGION: "global", GOOGLE_APPLICATION_CREDENTIALS: "/g.json", VERTEX_REGION_CLAUDE_3_5_HAIKU: "us-east5" });
    expect(vertex).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
  });

  it("does not modify the base environment", () => {
    const base = { PATH: "/bin", GH_TOKEN: "t" };
    agentEnv(base, { X: "1" });
    expect(base).toEqual({ PATH: "/bin", GH_TOKEN: "t" });
  });
});

describe("scrubSecrets", () => {
  it("redacts credential shapes and leaves ordinary text", () => {
    const text = "a sk-ant-api03-abc ghs_abcdefgh12 AKIAABCDEFGHIJKLMNOP Bearer abcdefghijklmnop1234 and the task-runner";
    expect(scrubSecrets(text)).toBe("a [redacted] [redacted] [redacted] [redacted] and the task-runner");
    expect(containsSecret(text)).toBe(true);
    expect(containsSecret("nothing here")).toBe(false);
  });

  it("is applied to tool arguments and final text before they reach traces", () => {
    const acc = new SessionAccumulator(0);
    acc.handle({ type: "assistant", message: { content: [{ type: "tool_use", id: "1", name: "Bash", input: { command: "curl -H 'Authorization: Bearer abcdefghijklmnop1234' x" } }] } }, 1);
    acc.handle({ type: "result", subtype: "success", is_error: false, result: "key was sk-ant-api03-zzz9", usage: {}, num_turns: 1 }, 2);
    const r = acc.finish(3, "m");
    expect(r.toolCalls[0]?.args).not.toContain("abcdefghijklmnop1234");
    expect(r.finalText).toBe("key was [redacted]");
    expect(acc.finish(3, "m", { error: "timeout", finalText: "ghp_abcdefgh12" }).finalText).toBe("[redacted]");
  });
});

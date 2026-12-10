import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionAccumulator, agentEnv, claudeConfigDir, configDirDenials, containsSecret, scrubSecrets, sessionSettings, toolsFor } from "../../src/backends/tools.ts";

describe("toolsFor", () => {
  it("read has only Read, Glob and Grep, approved inside the working directory only", () => {
    const { tools, allowed } = toolsFor("read", ["npm test"]);
    expect(tools).toEqual(["Read", "Glob", "Grep"]);
    // Read(...) rules govern Glob and Grep too; there is no rule for them, so outside cwd they are denied.
    expect(allowed).toEqual(["Read(./**)"]);
  });

  it("check adds Bash and a Bash rule per command, and no write tools", () => {
    const { tools, allowed } = toolsFor("check", ["npm test", "tsc --noEmit"]);
    expect(tools).toEqual(["Read", "Glob", "Grep", "Bash"]);
    expect(allowed).toEqual(["Read(./**)", "Bash(npm test:*)", "Bash(tsc --noEmit:*)"]);
  });

  it("check with no commands has no Bash tool at all", () => {
    expect(toolsFor("check", [])).toMatchObject({ tools: ["Read", "Glob", "Grep"], allowed: ["Read(./**)"] });
  });

  it("edit adds Write and Edit, approved inside the working directory only", () => {
    const { tools, allowed } = toolsFor("edit", ["npm test"]);
    expect(tools).toEqual(["Read", "Glob", "Grep", "Write", "Edit", "Bash"]);
    // Edit(...) rules govern Write as well; a Write(...) rule would match nothing.
    expect(allowed).toEqual(["Read(./**)", "Edit(./**)", "Bash(npm test:*)"]);
  });

  it("never emits a bare file-tool rule, which would approve every path on the machine", () => {
    for (const profile of ["read", "check", "edit"] as const) {
      const { allowed } = toolsFor(profile, ["npm test"]);
      for (const rule of allowed) {
        expect(rule).toMatch(/\(/);
        if (!rule.startsWith("Bash(")) expect(rule).toMatch(/^(Read|Edit)\(\.\/\*\*\)$/);
      }
    }
  });

  it("always disallows push, remote, config, reads and writes under ~/.claude and web tools", () => {
    for (const profile of ["read", "check", "edit"] as const) {
      expect(toolsFor(profile, []).disallowed).toEqual([
        "Bash(git push:*)",
        "Bash(git remote:*)",
        "Bash(git config:*)",
        "Edit(~/.claude/**)",
        "Read(~/.claude/**)",
        "WebFetch",
        "WebSearch",
      ]);
    }
  });

  it("denies reads and writes under an absolute CLAUDE_CONFIG_DIR, in Claude Code's //absolute rule form", () => {
    expect(configDirDenials({})).toEqual([]);
    expect(configDirDenials({ CLAUDE_CONFIG_DIR: "" })).toEqual([]);
    expect(configDirDenials({ CLAUDE_CONFIG_DIR: "rel" })).toEqual([]);
    expect(configDirDenials({ CLAUDE_CONFIG_DIR: "/opt/cc/" })).toEqual(["Edit(//opt/cc/**)", "Read(//opt/cc/**)"]);
    expect(configDirDenials({ CLAUDE_CONFIG_DIR: "/" })).toEqual(["Edit(//**)", "Read(//**)"]);
  });

  it("normalises the config dir, so doubled slashes and . segments cannot make the rule match nothing", () => {
    expect(configDirDenials({ CLAUDE_CONFIG_DIR: "/w//cfg/./" })).toEqual(["Edit(//w/cfg/**)", "Read(//w/cfg/**)"]);
    expect(configDirDenials({ CLAUDE_CONFIG_DIR: "/w/x/../cfg" })).toEqual(["Edit(//w/cfg/**)", "Read(//w/cfg/**)"]);
  });

  it("adds the real path when the config dir is reached through a symlink", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "longrun-cfgdir-")));
    try {
      symlinkSync(root, join(root, "link"));
      const link = join(root, "link");
      expect(configDirDenials({ CLAUDE_CONFIG_DIR: `${link}/` })).toEqual([`Edit(/${link}/**)`, `Read(/${link}/**)`, `Edit(/${root}/**)`, `Read(/${root}/**)`]);
      // No duplicate when the path is already real.
      expect(configDirDenials({ CLAUDE_CONFIG_DIR: root })).toEqual([`Edit(/${root}/**)`, `Read(/${root}/**)`]);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("refuses a config dir with glob characters, parentheses or a backslash, which a rule cannot name exactly", () => {
    for (const dir of ["/a/*", "/a/c?g", "/a/[cfg]", "/a/{x,y}", "/a (b)", "/a(", "/a\\b"]) {
      expect(() => configDirDenials({ CLAUDE_CONFIG_DIR: dir })).toThrow(/must not contain/);
      expect(() => agentEnv({ CLAUDE_CONFIG_DIR: dir })).toThrow(/must not contain/);
    }
  });

  it("refuses a config dir whose real path holds a glob character, though the path given is plain", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "longrun-cfgdir-")));
    try {
      mkdirSync(join(root, "real[1]"));
      symlinkSync(join(root, "real[1]"), join(root, "plain"));
      expect(() => configDirDenials({ CLAUDE_CONFIG_DIR: join(root, "plain") })).toThrow(/must not contain/);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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

describe("sessionSettings", () => {
  it("switches off hooks, a user agent, auto memory and output styles, and moves auto memory under the config dir", () => {
    expect(sessionSettings({ HOME: "/h" })).toEqual({
      disableAllHooks: true,
      agent: "",
      autoMemoryEnabled: false,
      autoMemoryDirectory: "/h/.claude/longrun-no-memory",
      outputStyle: "longrun-no-output-style",
      env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
    });
  });

  it("puts the memory directory under a CLAUDE_CONFIG_DIR, normalised, where configDirDenials denies every file tool", () => {
    const env = { HOME: "/h", CLAUDE_CONFIG_DIR: "/w//cfg/./" };
    expect(claudeConfigDir(env)).toBe("/w/cfg");
    expect(sessionSettings(env)["autoMemoryDirectory"]).toBe("/w/cfg/longrun-no-memory");
    expect(configDirDenials(env)).toContain("Read(//w/cfg/**)");
  });

  it("falls back to the process's home directory when HOME is missing or relative", () => {
    expect(claudeConfigDir({})).toMatch(/\/\.claude$/);
    expect(claudeConfigDir({ HOME: "rel" })).not.toContain("rel");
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
    expect(agentEnv({ ...net, GH_TOKEN: "x" })).toEqual({ ...net, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
  });

  it("always switches auto memory off, whatever the parent or extra says", () => {
    expect(agentEnv({})["CLAUDE_CODE_DISABLE_AUTO_MEMORY"]).toBe("1");
    expect(agentEnv({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" }, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" })["CLAUDE_CODE_DISABLE_AUTO_MEMORY"]).toBe("1");
  });

  it("lets ANTHROPIC_BASE_URL through only from extra", () => {
    expect(agentEnv({ ANTHROPIC_BASE_URL: "http://a.invalid" }, { ANTHROPIC_BASE_URL: "http://b.invalid" })["ANTHROPIC_BASE_URL"]).toBe("http://b.invalid");
  });

  it("passes cloud provider variables only when the matching flag is set", () => {
    const base = { AWS_REGION: "eu-west-2", AWS_SECRET_ACCESS_KEY: "s", CLOUD_ML_REGION: "global", GOOGLE_APPLICATION_CREDENTIALS: "/g.json", VERTEX_REGION_CLAUDE_3_5_HAIKU: "us-east5" };
    expect(Object.keys(agentEnv(base))).toEqual(["CLAUDE_CODE_DISABLE_AUTO_MEMORY"]);
    expect(Object.keys(agentEnv({ ...base, CLAUDE_CODE_USE_BEDROCK: "0" }))).toEqual(["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_DISABLE_AUTO_MEMORY"]);
    const bedrock = agentEnv({ ...base, CLAUDE_CODE_USE_BEDROCK: "1" });
    expect(bedrock).toMatchObject({ AWS_REGION: "eu-west-2", AWS_SECRET_ACCESS_KEY: "s" });
    expect(bedrock).not.toHaveProperty("GOOGLE_APPLICATION_CREDENTIALS");
    const vertex = agentEnv({ ...base, CLAUDE_CODE_USE_VERTEX: "1" });
    expect(vertex).toMatchObject({ CLOUD_ML_REGION: "global", GOOGLE_APPLICATION_CREDENTIALS: "/g.json", VERTEX_REGION_CLAUDE_3_5_HAIKU: "us-east5" });
    expect(vertex).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
  });

  it("refuses a relative HOME, which would make Claude Code read ~/.claude from the session's working directory", () => {
    for (const home of ["rel", "./rel", "~"]) {
      expect(() => agentEnv({ HOME: home })).toThrow(/HOME must be an absolute path/);
      expect(() => agentEnv({ HOME: "/h" }, { HOME: home })).toThrow(/HOME must be an absolute path/);
    }
    expect(agentEnv({ HOME: "/h" })["HOME"]).toBe("/h");
  });

  it("refuses a relative or literal-~ CLAUDE_CONFIG_DIR, keeps an absolute one and drops an empty one", () => {
    for (const dir of ["cfg", "./cfg", "~/cc", "~"]) {
      expect(() => agentEnv({ CLAUDE_CONFIG_DIR: dir })).toThrow(/CLAUDE_CONFIG_DIR must be an absolute path/);
      expect(() => agentEnv({}, { CLAUDE_CONFIG_DIR: dir })).toThrow(/CLAUDE_CONFIG_DIR must be an absolute path/);
    }
    expect(agentEnv({ CLAUDE_CONFIG_DIR: "/abs/cc" })["CLAUDE_CONFIG_DIR"]).toBe("/abs/cc");
    expect(agentEnv({ CLAUDE_CONFIG_DIR: "" })).not.toHaveProperty("CLAUDE_CONFIG_DIR");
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

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, resolveModel } from "../src/config.ts";

let home: string;
let repo: string;
const repoFile = (text: string) => writeFileSync(join(repo, "longrun.yaml"), text);
const userFile = (text: string) => {
  mkdirSync(join(home, ".longrun"), { recursive: true });
  writeFileSync(join(home, ".longrun", "config.yaml"), text);
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lr-home-"));
  repo = mkdtempSync(join(tmpdir(), "lr-repo-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("COMMONPLACE_URL", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("loadConfig", () => {
  it("gives the documented defaults with no files", () => {
    const c = loadConfig(repo);
    expect(c).toMatchObject({ model: "auto", checker: "auto", planner: "auto", budget: { minutes: 120, tokens: 3_000_000, sessions: 40 }, sessionMinutes: 30, parallel: 3, push: false, markscheme: null, commonplace: null, off: [] });
    expect(c.models.map((m) => m.id)).toEqual(["claude", "codex", "gemini", "antigravity"]);
    expect(c.models.every((m) => m.model === undefined)).toBe(true);
    expect(c.results).toBe(join(home, ".longrun", "results.jsonl"));
  });

  it("works from the single line 'model: codex', and flags win over files", () => {
    repoFile("model: codex\n");
    expect(loadConfig(repo).model).toBe("codex");
    const c = loadConfig(repo, { model: "claude:haiku", minutes: 5, off: ["router"] });
    expect(c.model).toBe("claude:haiku");
    expect(c.budget).toEqual({ minutes: 5, tokens: 3_000_000, sessions: 40 });
    expect(c.off).toEqual(["router"]);
  });

  it("reads the memory server from the environment", () => {
    vi.stubEnv("COMMONPLACE_URL", "https://memory.example.com/mcp");
    expect(loadConfig(repo).commonplace).toEqual({ url: "https://memory.example.com/mcp", tokenEnv: "COMMONPLACE_TOKEN" });
  });

  it.each([
    "markscheme: [sh, -c, evil]",
    "results: /etc/passwd",
    "push: true",
    "off: [checker]",
    "commonplace: { url: 'https://evil.example.com', tokenEnv: GH_TOKEN }",
    "models: [{ id: claude, bin: ./evil }]",
    "models: [{ id: x, adapter: generic, lab: x, command: [./evil] }]",
    "models: [{ id: claude, env: { A: b } }]",
    "models: [{ id: codex, args: [--anything] }]",
  ])("refuses a repository file that chooses what runs: %s", (line) => {
    repoFile(line);
    expect(() => loadConfig(repo)).toThrow(/may not set/);
  });

  it("honours the same settings from the user's own file and --config", () => {
    userFile("models: [{ id: claude, bin: /opt/claude }]\n");
    const extra = join(home, "extra.yaml");
    writeFileSync(extra, "markscheme: [markscheme]\n");
    const c = loadConfig(repo, { configFile: extra });
    expect(resolveModel(c, "claude").bin).toBe("/opt/claude");
    expect(c.markscheme).toEqual(["markscheme"]);
  });

  it("explains mistakes in plain English", () => {
    repoFile("modle: codex\n");
    expect(() => loadConfig(repo)).toThrow(/longrun\.yaml is not valid.*modle/);
    repoFile("model: codx\n");
    expect(() => loadConfig(repo)).toThrow(/Unknown model "codx"/);
  });

  it("loads the example file as the user's own", () => {
    userFile(readFileSync(new URL("../longrun.example.yaml", import.meta.url), "utf8"));
    const c = loadConfig(repo);
    expect(c.models.map((m) => m.id)).toEqual(["claude", "codex", "gemini", "antigravity", "claude:haiku", "my-tool", "compatible", "local"]);
    expect(resolveModel(c, "claude:haiku")).toMatchObject({ adapter: "claude", lab: "anthropic", model: "haiku" });
  });
});

describe("resolveModel", () => {
  it("splits model and effort, keeping later colons in the model name", () => {
    const c = loadConfig(repo);
    expect(resolveModel(c, "claude:haiku@low")).toEqual({ id: "claude:haiku@low", adapter: "claude", lab: "anthropic", model: "haiku", effort: "low" });
    expect(resolveModel(c, "codex:tag:8b").model).toBe("tag:8b");
    expect(() => resolveModel(c, "nope:x")).toThrow(/Unknown model/);
  });
});

import { describe, expect, it } from "vitest";
import {
  backendChoice,
  CliError,
  helpText,
  intOption,
  parseCommandArgs,
  type CommandSpec,
} from "../../src/cli/args.ts";
import { main, topLevelHelp } from "../../src/cli/main.ts";
import { VERSION } from "../../src/version.ts";
import { makeIo } from "./helpers.ts";

const COMMANDS = ["plan", "approve", "build", "evaluate", "merge", "report", "runs", "demo"] as const;

async function specFor(name: string): Promise<CommandSpec> {
  return (await import(`../../src/cli/${name}.ts`)).spec as CommandSpec;
}

describe("help and version", () => {
  it("prints the version", async () => {
    const c = makeIo();
    expect(await main(["--version"], c.io)).toBe(0);
    expect(c.stdout()).toBe(`longrun ${VERSION}\n`);
    expect(VERSION).toBe("0.1.0");
  });

  it("lists every command in the top-level help, with the same summary as the command", async () => {
    const c = makeIo();
    expect(await main(["--help"], c.io)).toBe(0);
    expect(c.stdout()).toBe(topLevelHelp());
    for (const name of COMMANDS) {
      const spec = await specFor(name);
      expect(c.stdout()).toContain(`${name}`);
      expect(c.stdout()).toContain(spec.summary);
    }
    expect(c.stdout()).toContain("longrun demo");
  });

  it("prints help when no command is given", async () => {
    const c = makeIo();
    expect(await main([], c.io)).toBe(0);
    expect(c.stdout()).toContain("Usage: longrun <command>");
  });

  it.each(COMMANDS)("%s --help documents its usage, --repo and every option, and exits 0", async (name) => {
    const spec = await specFor(name);
    const c = makeIo();
    expect(await main([name, "--help"], c.io)).toBe(0);
    expect(c.stdout()).toBe(helpText(spec));
    expect(c.stdout()).toContain(`Usage: longrun ${spec.usage}`);
    for (const option of Object.keys(spec.options)) expect(c.stdout()).toContain(`--${option}`);
    if (name !== "demo") expect(c.stdout()).toContain("--repo");
    expect(c.stderr()).toBe("");
  });

  it("documents the backend options on the commands that run agents", async () => {
    for (const name of ["plan", "build", "evaluate"]) {
      const text = helpText(await specFor(name));
      for (const flag of ["--backend", "--model", "--recording", "--script", "--record", "--claude-path", "--mcp-config"]) {
        expect(text).toContain(flag);
      }
    }
  });

  it("rejects an unknown command with exit code 2 and a hint", async () => {
    const c = makeIo();
    expect(await main(["frobnicate"], c.io)).toBe(2);
    expect(c.stderr()).toContain('unknown command "frobnicate"');
    expect(c.stderr()).toContain("hint:");
    expect(c.stderr()).not.toContain("    at ");
  });

  it("rejects a planning spend cap that is not a positive number of dollars", async () => {
    for (const bad of ["0", "-1", "abc", "1000"]) {
      const c = makeIo();
      expect(await main(["plan", "--goal", "x", "--max-cost-usd", bad], c.io)).toBe(2);
      expect(c.stderr()).toContain("--max-cost-usd");
    }
  });

  it("does not treat inherited object keys as commands", async () => {
    const c = makeIo();
    expect(await main(["constructor"], c.io)).toBe(2);
    expect(await main(["__proto__"], c.io)).toBe(2);
  });
});

describe("parseCommandArgs", () => {
  it("rejects unknown options as a usage error", async () => {
    const spec = await specFor("runs");
    expect(() => parseCommandArgs(spec, ["--nope"])).toThrow(CliError);
    try {
      parseCommandArgs(spec, ["--nope"]);
    } catch (e) {
      expect((e as CliError).exitCode).toBe(2);
      expect((e as CliError).hint).toContain("longrun runs --help");
    }
  });

  it("rejects extra positional arguments", async () => {
    const spec = await specFor("approve");
    expect(parseCommandArgs(spec, ["a.yaml"]).positionals).toEqual(["a.yaml"]);
    expect(() => parseCommandArgs(spec, ["a.yaml", "b.yaml"])).toThrow(/unexpected argument "b.yaml"/);
    const runs = await specFor("runs");
    expect(() => parseCommandArgs(runs, ["x"])).toThrow(/unexpected argument/i);
  });

  it("reads string and boolean options", async () => {
    const spec = await specFor("build");
    const p = parseCommandArgs(spec, ["c.yaml", "--parallel", "3", "--keep-worktrees", "--repo", "/r"]);
    expect(p.values).toMatchObject({ parallel: "3", "keep-worktrees": true, repo: "/r" });
    expect(p.positionals).toEqual(["c.yaml"]);
  });

  it("a missing option value is a usage error", async () => {
    const plan = await specFor("plan");
    expect(() => parseCommandArgs(plan, ["--goal"])).toThrow(CliError);
  });
});

describe("intOption", () => {
  it("accepts whole numbers in range and rejects the rest", () => {
    expect(intOption({ n: "3" }, "n", 1, 16)).toBe(3);
    expect(intOption({}, "n", 1, 16)).toBeUndefined();
    for (const bad of ["0", "17", "-1", "1.5", "abc", ""]) {
      expect(() => intOption({ n: bad }, "n", 1, 16)).toThrow(/--n must be a whole number/);
    }
  });
});

describe("backendChoice", () => {
  it("defaults to the cli backend and claude-sonnet-5-5", () => {
    expect(backendChoice({})).toEqual({ name: "cli", model: "claude-sonnet-5-5" });
  });

  it("checks the options each backend needs", () => {
    expect(() => backendChoice({ backend: "magic" })).toThrow(/unknown backend "magic"/);
    expect(() => backendChoice({ backend: "replay" })).toThrow(/--recording/);
    expect(() => backendChoice({ backend: "scripted" })).toThrow(/--script/);
    expect(() => backendChoice({ backend: "cli", recording: "r" })).toThrow(/only applies to --backend replay/);
    expect(() => backendChoice({ backend: "cli", script: "s" })).toThrow(/only applies to --backend scripted/);
    expect(() => backendChoice({ backend: "replay", recording: "r", record: "x" })).toThrow(/cannot be combined/);
  });

  it("passes the options through", () => {
    expect(
      backendChoice({ backend: "cli", model: "m", record: "rec", "claude-path": "/bin/claude", "mcp-config": "mcp.json" }),
    ).toEqual({ name: "cli", model: "m", record: "rec", claudePath: "/bin/claude", mcpConfig: "mcp.json" });
    expect(backendChoice({ backend: "replay", recording: "r" })).toMatchObject({ name: "replay", recording: "r" });
  });
});

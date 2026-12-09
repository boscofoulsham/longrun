import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createScriptedBackend, loadScript } from "../../src/backends/scripted.ts";
import { ScriptSchema } from "../../src/recording/format.ts";
import { req, rmDir, tmpDir } from "./helpers.ts";

describe("scripted backend", () => {
  let root: string;
  let cwd: string;
  beforeEach(() => {
    root = tmpDir();
    cwd = path.join(root, "repo");
    mkdirSync(cwd);
  });
  afterEach(() => rmDir(root));

  const run = (script: unknown, over = {}) => createScriptedBackend(ScriptSchema.parse(script)).run(req(cwd, over));

  it("writes files, creates parents, deletes and creates symlinks", async () => {
    writeFileSync(path.join(cwd, "gone.txt"), "x");
    const res = await run({
      "worker:a:r1:s1": {
        finalText: "built",
        writes: { "src/deep/new.ts": "export {};\n", "gone.txt": null },
        symlinks: { link: "src/deep/new.ts" },
        inputTokens: 10,
        outputTokens: 5,
        costUsd: 0.01,
        toolCalls: [{ name: "Write" }],
      },
    });
    expect(readFileSync(path.join(cwd, "src/deep/new.ts"), "utf8")).toBe("export {};\n");
    expect(existsSync(path.join(cwd, "gone.txt"))).toBe(false);
    expect(readlinkSync(path.join(cwd, "link"))).toBe("src/deep/new.ts");
    expect(res).toMatchObject({ ok: true, finalText: "built", model: "scripted", costUsd: 0.01, usage: { inputTokens: 10, outputTokens: 5 } });
    expect(res.toolCalls[0]).toMatchObject({ name: "Write", args: "{}", ok: true });
  });

  it("returns script_missing for an unknown key", async () => {
    const res = await run({}, {});
    expect(res).toMatchObject({ ok: false, error: "script_missing" });
    expect(res.finalText).toContain("worker:a:r1:s1");
  });

  it("carries a scripted failure through", async () => {
    const res = await run({ "worker:a:r1:s1": { ok: false, error: "max_turns" } });
    expect(res).toMatchObject({ ok: false, error: "max_turns" });
  });

  for (const bad of ["../x", "/tmp/longrun-abs-test", "a/../../x", "", "."]) {
    it(`refuses the write path ${JSON.stringify(bad)} and changes nothing`, async () => {
      const res = await run({ "worker:a:r1:s1": { writes: { "fine.txt": "ok", [bad]: "evil" } } });
      expect(res).toMatchObject({ ok: false, error: "script_path_refused" });
      expect(existsSync(path.join(cwd, "fine.txt"))).toBe(false);
      expect(existsSync(path.join(root, "x"))).toBe(false);
    });
  }

  it("refuses a symlink path outside cwd and a delete outside cwd", async () => {
    writeFileSync(path.join(root, "outside.txt"), "keep");
    expect(await run({ "worker:a:r1:s1": { symlinks: { "../ln": "x" } } })).toMatchObject({ error: "script_path_refused" });
    expect(await run({ "worker:a:r1:s1": { writes: { "../outside.txt": null } } })).toMatchObject({ error: "script_path_refused" });
    expect(readFileSync(path.join(root, "outside.txt"), "utf8")).toBe("keep");
  });

  it("refuses to write through an existing symlinked directory that leads out of cwd", async () => {
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, path.join(cwd, "hop"));
    const res = await run({ "worker:a:r1:s1": { writes: { "hop/pwn.txt": "evil" } } });
    expect(res.error).toBe("script_path_refused");
    expect(existsSync(path.join(outside, "pwn.txt"))).toBe(false);
  });

  it("replaces an existing symlink and may point it anywhere (the link itself is inside cwd)", async () => {
    symlinkSync("old", path.join(cwd, "ln"));
    await run({ "worker:a:r1:s1": { symlinks: { ln: "/etc/passwd" } } });
    expect(lstatSync(path.join(cwd, "ln")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(path.join(cwd, "ln"))).toBe("/etc/passwd");
  });

  it("loads YAML and JSON scripts and rejects invalid ones", async () => {
    const y = path.join(root, "s.yml");
    writeFileSync(y, 'worker:a:r1:s1:\n  finalText: hi\n  writes:\n    a.txt: "1"\n');
    expect((await loadScript(y))["worker:a:r1:s1"]?.finalText).toBe("hi");
    const j = path.join(root, "s.json");
    writeFileSync(j, JSON.stringify({ k: { finalText: "j" } }));
    expect((await loadScript(j))["k"]?.finalText).toBe("j");
    writeFileSync(y, "k:\n  nonsense: 1\n");
    await expect(loadScript(y)).rejects.toThrow();
  });
});

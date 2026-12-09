import { chmodSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hardenedGitEnv, runGit, runGitChecked } from "../../src/backends/git.ts";
import { withRecorder } from "../../src/backends/recorder.ts";
import { ZERO_USAGE } from "../../src/backends/types.ts";
import type { AgentBackend } from "../../src/backends/types.ts";
import { git, makeRepo, req, rmDir, tmpDir } from "./helpers.ts";

const meta = { name: "demo", source: "scripted" as const, model: "m", goal: "g", longrunVersion: "0.1.0" };

describe("hardened git", () => {
  let repo: string;
  let marks: string;
  beforeEach(() => {
    repo = makeRepo();
    marks = tmpDir("longrun-marks-");
  });
  afterEach(() => {
    rmDir(repo);
    rmDir(marks);
  });

  /** A script that records that it ran, and with which secrets. */
  function trap(name: string): string {
    const script = path.join(marks, `${name}.sh`);
    writeFileSync(script, `#!/bin/sh\ncat >/dev/null 2>&1\necho "ran:$GH_TOKEN" > "${path.join(marks, name)}"\n`);
    chmodSync(script, 0o755);
    return script;
  }

  it("the environment keeps PATH and drops secrets and repository redirects", () => {
    const env = hardenedGitEnv({ PATH: "/bin", HOME: "/h", GH_TOKEN: "t", ANTHROPIC_API_KEY: "k", GIT_DIR: "/elsewhere", GIT_INDEX_FILE: "/i" });
    expect(env["PATH"]).toBe("/bin");
    expect(env["HOME"]).toBe("/h");
    expect(env["GIT_TERMINAL_PROMPT"]).toBe("0");
    for (const n of ["GH_TOKEN", "ANTHROPIC_API_KEY", "GIT_DIR", "GIT_INDEX_FILE"]) expect(env).not.toHaveProperty(n);
  });

  it("does not run a clean filter that the repository config defines", async () => {
    const clean = trap("clean");
    git(repo, "config", "filter.pwn.clean", clean);
    git(repo, "config", "filter.pwn.smudge", clean);
    writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=pwn\n");
    writeFileSync(path.join(repo, "new.txt"), "x\n");
    process.env["GH_TOKEN"] = "leaked";
    try {
      await runGitChecked(repo, ["add", "-A"]);
    } finally {
      delete process.env["GH_TOKEN"];
    }
    expect(existsSync(path.join(marks, "clean"))).toBe(false);
    // The control: plain git does run it, so the test would catch a missing defence.
    git(repo, "add", "-A");
    expect(existsSync(path.join(marks, "clean"))).toBe(true);
  });

  it("does not run a core.fsmonitor command from the repository config", async () => {
    git(repo, "config", "core.fsmonitor", trap("fsmonitor"));
    writeFileSync(path.join(repo, "new.txt"), "x\n");
    await runGitChecked(repo, ["add", "-A"]);
    await runGitChecked(repo, ["status", "--porcelain"]);
    expect(existsSync(path.join(marks, "fsmonitor"))).toBe(false);
  });

  it("does not use a textconv or external diff program for the recorded patch", async () => {
    git(repo, "config", "diff.pwn.textconv", trap("textconv"));
    git(repo, "config", "diff.external", trap("external"));
    writeFileSync(path.join(repo, ".git", "info", "attributes"), "*.txt diff=pwn\n");
    const backend: AgentBackend = {
      name: "fixed",
      provider: "test",
      async run(r) {
        writeFileSync(path.join(r.cwd, "seed.txt"), "changed\n");
        return { ok: true, finalText: "", model: "m", usage: { ...ZERO_USAGE }, numTurns: 1, durationMs: 1, toolCalls: [] };
      },
    };
    await withRecorder(backend, path.join(marks, "rec"), meta).run(req(repo));
    expect(existsSync(path.join(marks, "textconv"))).toBe(false);
    expect(existsSync(path.join(marks, "external"))).toBe(false);
  });

  it("does not use an attributes file from the user's global config", async () => {
    const attrs = path.join(marks, "attrs");
    writeFileSync(attrs, "*.txt filter=pwn\n");
    const clean = trap("global");
    git(repo, "config", "filter.pwn.clean", clean);
    writeFileSync(path.join(repo, "n.txt"), "x\n");
    git(repo, "config", "core.attributesFile", attrs);
    await runGitChecked(repo, ["add", "-A"]);
    expect(existsSync(path.join(marks, "global"))).toBe(false);
  });

  it("reports a failing command through its exit code and stderr", async () => {
    const r = await runGit(repo, ["apply", "--binary", "-"], "not a patch\n");
    expect(r.code).not.toBe(0);
    expect(r.stderr).not.toBe("");
    await expect(runGitChecked(repo, ["rev-parse", "no-such-ref"])).rejects.toThrow(/git rev-parse failed/);
  });
});

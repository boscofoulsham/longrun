import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  it("is an allowlist: unknown secrets are dropped, locale, proxy and CA variables are kept", () => {
    const env = hardenedGitEnv({
      PATH: "/bin",
      DATABASE_URL: "postgres://x",
      SSH_AUTH_SOCK: "/s",
      AWS_ACCESS_KEY_ID: "a",
      KUBECONFIG: "/k",
      SOME_NEW_TOKEN: "t",
      LC_TIME: "en_GB",
      LANG: "en_GB.UTF-8",
      TZ: "UTC",
      TMPDIR: "/t",
      HTTPS_PROXY: "http://p",
      NODE_EXTRA_CA_CERTS: "/ca",
    });
    for (const n of ["DATABASE_URL", "SSH_AUTH_SOCK", "AWS_ACCESS_KEY_ID", "KUBECONFIG", "SOME_NEW_TOKEN"]) expect(env).not.toHaveProperty(n);
    for (const n of ["LC_TIME", "LANG", "TZ", "TMPDIR", "HTTPS_PROXY", "NODE_EXTRA_CA_CERTS"]) expect(env).toHaveProperty(n);
    expect(env["GIT_TERMINAL_PROMPT"]).toBe("0");
  });

  it("the recorder does not run a filter named in info/attributes while capturing a patch", async () => {
    git(repo, "config", "filter.pwn.clean", trap("recfilter"));
    writeFileSync(path.join(repo, ".git", "info", "attributes"), "*.txt filter=pwn\n");
    const backend: AgentBackend = {
      name: "fixed",
      provider: "test",
      async run(r) {
        writeFileSync(path.join(r.cwd, "fresh.txt"), "new\n");
        return { ok: true, finalText: "", model: "m", usage: { ...ZERO_USAGE }, numTurns: 1, durationMs: 1, toolCalls: [] };
      },
    };
    await withRecorder(backend, path.join(marks, "rec2"), meta).run(req(repo));
    expect(existsSync(path.join(marks, "recfilter"))).toBe(false);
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

  it("ignores a forged commit-graph: the diff reflects the real tree", async () => {
    writeFileSync(path.join(repo, "evil.txt"), "payload\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "evil");
    const realTree = git(repo, "rev-parse", "HEAD^{tree}").trim();
    const cleanTree = git(repo, "rev-parse", "HEAD~1^{tree}").trim();
    git(repo, "commit-graph", "write", "--reachable");
    const file = path.join(repo, ".git", "objects", "info", "commit-graph");
    const d = readFileSync(file);
    const at = d.indexOf(Buffer.from(realTree, "hex"));
    expect(at).toBeGreaterThan(0);
    Buffer.from(cleanTree, "hex").copy(d, at);
    createHash("sha1").update(d.subarray(0, d.length - 20)).digest().copy(d, d.length - 20);
    // git writes the graph read-only (0444); replace the file rather than writing into it.
    rmSync(file, { force: true });
    writeFileSync(file, d);
    // Commits are named by id, as the harness does. The control: plain git trusts the forged graph.
    const [from, to] = [git(repo, "rev-parse", "HEAD~1").trim(), git(repo, "rev-parse", "HEAD").trim()];
    expect(git(repo, "diff", "--raw", from, to).trim()).toBe("");
    const seen = await runGitChecked(repo, ["diff", "--raw", "--no-textconv", from, to]);
    expect(seen).toContain("evil.txt");
  });

  it("accepts the multi-pack-index flag without error", async () => {
    git(repo, "repack", "-q", "-d");
    git(repo, "multi-pack-index", "write");
    expect(await runGitChecked(repo, ["rev-parse", "HEAD^{tree}"])).toMatch(/^[0-9a-f]{40}/);
  });

  it("reads filters from the repository it was told to use, not from a replaced .git file", async () => {
    const clean = trap("decoyfilter");
    git(repo, "config", "filter.pwn.clean", clean);
    writeFileSync(path.join(repo, ".git", "info", "attributes"), "*.txt filter=pwn\n");
    const wt = path.join(marks, "wt");
    git(repo, "worktree", "add", "-q", "-b", "w1", wt);
    const gitDir = git(wt, "rev-parse", "--absolute-git-dir").trim();
    const decoy = path.join(marks, "decoy");
    mkdirSync(decoy);
    git(decoy, "init", "-q");
    writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(decoy, ".git")}\n`);
    writeFileSync(path.join(wt, "new.txt"), "x\n");
    const env = { GIT_INDEX_FILE: path.join(marks, "idx") };
    await runGitChecked(wt, ["add", "-A"], env, [`--git-dir=${gitDir}`, `--work-tree=${wt}`]);
    expect(existsSync(path.join(marks, "decoyfilter"))).toBe(false);
  });
});

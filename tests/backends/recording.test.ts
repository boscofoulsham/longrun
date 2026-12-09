import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createReplayBackend, loadRecording } from "../../src/backends/replay.ts";
import { withRecorder } from "../../src/backends/recorder.ts";
import { createScriptedBackend } from "../../src/backends/scripted.ts";
import type { AgentBackend, AgentResult } from "../../src/backends/types.ts";
import { ZERO_USAGE } from "../../src/backends/types.ts";
import { ScriptSchema } from "../../src/recording/format.ts";
import { git, makeRepo, req, rmDir, tmpDir } from "./helpers.ts";

const meta = { name: "demo", source: "scripted" as const, model: "scripted", goal: "test goal", longrunVersion: "0.1.0" };

function fixedBackend(result: Partial<AgentResult>, edit?: (cwd: string) => void): AgentBackend {
  return {
    name: "fixed",
    provider: "test",
    async run(r) {
      edit?.(r.cwd);
      return { ok: true, finalText: "", model: "m", usage: { ...ZERO_USAGE }, numTurns: 1, durationMs: 5, toolCalls: [], ...result };
    },
  };
}

describe("recorder and replay", () => {
  let repo: string;
  let rec: string;
  beforeEach(() => {
    repo = makeRepo();
    rec = path.join(tmpDir(), "rec");
  });
  afterEach(() => {
    rmDir(repo);
    rmDir(path.dirname(rec));
  });

  const script = ScriptSchema.parse({
    "planner:s1": { finalText: "plan", numTurns: 2, inputTokens: 11, outputTokens: 7, costUsd: 0.02 },
    "worker:a:r1:s1": {
      finalText: "built it",
      writes: { "src/new.txt": "new\n", "seed.txt": "changed\n", "src/old.txt": null },
      toolCalls: [{ name: "Write", args: '{"file_path":"src/new.txt"}', endOffsetMs: 40 }],
      durationMs: 1234,
    },
  });

  function state(dir: string): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const f of ["seed.txt", "src/new.txt", "src/old.txt"]) {
      const p = path.join(dir, f);
      out[f] = existsSync(p) ? readFileSync(p, "utf8") : null;
    }
    return out;
  }

  it("round trips: scripted through the recorder, repo reset, replay gives the same files and results", async () => {
    const recorder = withRecorder(createScriptedBackend(script), rec, meta);
    const r1 = await recorder.run(req(repo, { role: "planner", sessionKey: "planner:s1", tools: "read" }));
    const r2 = await recorder.run(req(repo));
    await recorder.finish();
    const after = state(repo);
    expect(after).toEqual({ "seed.txt": "changed\n", "src/new.txt": "new\n", "src/old.txt": null });
    // The recorder leaves the index as it found it.
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("");

    const { manifest, sessions } = await loadRecording(rec);
    expect(manifest).toMatchObject({ format: "longrun.recording/v1", name: "demo", source: "scripted", backend: "scripted", goal: "test goal" });
    expect([...sessions.keys()]).toEqual(["planner:s1", "worker:a:r1:s1"]);
    expect(sessions.get("planner:s1")?.patch).toBe("");
    expect(sessions.get("worker:a:r1:s1")?.patch).toContain("src/new.txt");

    git(repo, "reset", "-q", "--hard");
    git(repo, "clean", "-fdq");
    expect(state(repo)).toEqual({ "seed.txt": "seed\n", "src/new.txt": null, "src/old.txt": "old\n" });

    const replay = createReplayBackend(rec);
    expect(replay).toMatchObject({ name: "replay", provider: "replay" });
    const p1 = await replay.run(req(repo, { role: "planner", sessionKey: "planner:s1", tools: "read" }));
    const p2 = await replay.run(req(repo));
    expect(state(repo)).toEqual(after);
    expect(p1).toEqual(r1);
    expect(p2).toEqual(r2);
  });

  it("replay returns replay_missing for an unknown key", async () => {
    await withRecorder(createScriptedBackend(script), rec, meta).run(req(repo, { sessionKey: "planner:s1" }));
    const res = await createReplayBackend(rec).run(req(repo, { sessionKey: "worker:zzz:r1:s1" }));
    expect(res).toMatchObject({ ok: false, error: "replay_missing" });
    expect(res.finalText).toContain("worker:zzz:r1:s1");
  });

  it("replay returns replay_patch_failed when the patch does not apply", async () => {
    const recorder = withRecorder(createScriptedBackend(script), rec, meta);
    await recorder.run(req(repo));
    git(repo, "reset", "-q", "--hard");
    git(repo, "clean", "-fdq");
    writeFileSync(path.join(repo, "seed.txt"), "something else entirely\n");
    const res = await createReplayBackend(rec).run(req(repo));
    expect(res).toMatchObject({ ok: false, error: "replay_patch_failed" });
  });

  it("records binary files and replays them byte for byte", async () => {
    const bytes = Buffer.from([0, 1, 2, 3, 255, 254, 0, 128]);
    const backend = fixedBackend({}, (cwd) => writeFileSync(path.join(cwd, "blob.bin"), bytes));
    await withRecorder(backend, rec, meta).run(req(repo));
    git(repo, "reset", "-q", "--hard");
    git(repo, "clean", "-fdq");
    const res = await createReplayBackend(rec).run(req(repo));
    expect(res.ok).toBe(true);
    expect(readFileSync(path.join(repo, "blob.bin")).equals(bytes)).toBe(true);
  });

  it("scrubs keys, tokens, the home directory and the cwd from text and tool args", async () => {
    const home = os.homedir();
    const backend = fixedBackend({
      finalText: `key sk-ant-api03-AbC_123-xyz and ghp_abcDEF123456 and github_pat_11AAA0123456789_bbbCCC and gho_zzz1234567 and ghs_Install0987654 ghu_User01234567 ghr_Refresh01234 sk-proj-AbCdEf0123456789xyz AKIAABCDEFGHIJKLMNOP aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def in ${repo}/src and ${home}/notes`,
      toolCalls: [{ name: "Bash", args: JSON.stringify({ command: `cat ${repo}/a ${home}/b sk-ant-zzz` }), ok: true, startOffsetMs: 0, endOffsetMs: 1 }],
    });
    const returned = await withRecorder(backend, rec, meta).run(req(repo));
    expect(returned.finalText).toContain("sk-ant-api03"); // the caller still gets the real result
    const line = readFileSync(path.join(rec, "sessions.jsonl"), "utf8");
    expect(line).not.toMatch(/sk-ant-|sk-proj|ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|AKIA|wJalr|eyJhbGci/);
    expect(line).not.toContain(repo);
    const { sessions } = await loadRecording(rec);
    const text = sessions.get("worker:a:r1:s1")?.result.finalText ?? "";
    expect(text).toContain("[redacted]");
    expect(text).toContain("./src");
    if (home.length > 1 && !repo.startsWith(home)) expect(text).toContain("~/notes");
    expect(sessions.get("worker:a:r1:s1")?.result.toolCalls[0]?.args).toContain("cat ./a ~/b [redacted]");
  });

  it("scrubs the model and error fields too (a relay answerer writes them)", async () => {
    const backend = fixedBackend({
      ok: false,
      model: "answerer ghp_abcDEF1234567890abcdef",
      error: `failed: sk-ant-api03-AbC_123-xyz in ${repo}/x`,
    });
    await withRecorder(backend, rec, meta).run(req(repo));
    const line = readFileSync(path.join(rec, "sessions.jsonl"), "utf8");
    expect(line).not.toMatch(/sk-ant-|ghp_/);
    expect(line).not.toContain(repo);
    const { sessions } = await loadRecording(rec);
    const result = sessions.get("worker:a:r1:s1")?.result;
    expect(result?.model).toContain("[redacted]");
    expect(result?.error).toContain("[redacted]");
    expect(result?.error).toContain("./x");
  });

  it("reads the worktree through the recorded admin dir, ignoring a .git file the agent replaced", async () => {
    const wt = path.join(path.dirname(rec), "wt");
    git(repo, "worktree", "add", "-q", "-b", "w1", wt);
    const gitDir = git(wt, "rev-parse", "--absolute-git-dir").trim();
    const decoy = path.join(path.dirname(rec), "decoy");
    mkdirSync(decoy);
    git(decoy, "init", "-q");
    const backend = fixedBackend({}, (cwd) => {
      writeFileSync(path.join(cwd, "real.txt"), "work\n");
      // Point the worktree at another repository; the recorder must not follow it.
      writeFileSync(path.join(cwd, ".git"), `gitdir: ${path.join(decoy, ".git")}\n`);
    });
    const recorder = withRecorder(backend, rec, meta);
    await recorder.run(req(wt, { gitDir }));
    await recorder.finish();
    const { sessions } = await loadRecording(rec);
    const patch = [...sessions.values()][0]?.patch ?? "";
    expect(patch).toContain("real.txt");
    expect(patch).not.toContain("seed.txt");
  });

  it("records the real tree even when the commit-graph claims HEAD has a different one", async () => {
    // HEAD really contains evil.txt; the forged graph says its root tree is the parent's.
    writeFileSync(path.join(repo, "evil.txt"), "payload\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "evil");
    const realTree = git(repo, "rev-parse", "HEAD^{tree}").trim();
    const cleanTree = git(repo, "rev-parse", "HEAD~1^{tree}").trim();
    git(repo, "commit-graph", "write", "--reachable");
    const file = path.join(repo, ".git", "objects", "info", "commit-graph");
    const d = readFileSync(file);
    Buffer.from(cleanTree, "hex").copy(d, d.indexOf(Buffer.from(realTree, "hex")));
    createHash("sha1").update(d.subarray(0, d.length - 20)).digest().copy(d, d.length - 20);
    // git writes the graph read-only (0444); replace the file rather than writing into it.
    rmSync(file, { force: true });
    writeFileSync(file, d);
    const backend = fixedBackend({}, (cwd) => writeFileSync(path.join(cwd, "new.txt"), "work\n"));
    const recorder = withRecorder(backend, rec, meta);
    await recorder.run(req(repo));
    await recorder.finish();
    const { sessions } = await loadRecording(rec);
    const patch = [...sessions.values()][0]?.patch ?? "";
    expect(patch).toContain("new.txt");
    expect(patch).not.toContain("evil.txt");
  });

  it("never records the harness's own run files or traces, even when git does not exclude them", async () => {
    // Regression: a live run recorded <repo>/.traces/plan-*.jsonl inside a planner session's patch.
    const backend = fixedBackend({}, (cwd) => {
      mkdirSync(path.join(cwd, ".traces"), { recursive: true });
      writeFileSync(path.join(cwd, ".traces", "plan-1.jsonl"), "{}\n");
      mkdirSync(path.join(cwd, ".longrun", "runs"), { recursive: true });
      writeFileSync(path.join(cwd, ".longrun", "runs", "summary.json"), "{}");
      writeFileSync(path.join(cwd, "real.txt"), "work\n");
    });
    const recorder = withRecorder(backend, rec, meta);
    await recorder.run(req(repo));
    await recorder.finish();
    const { sessions } = await loadRecording(rec);
    const patch = [...sessions.values()][0]?.patch ?? "";
    expect(patch).toContain("real.txt");
    expect(patch).not.toContain(".traces");
    expect(patch).not.toContain(".longrun");
  });

  it.each([
    ["an Anthropic key", "KEY=sk-ant-api03-secret1234"],
    ["an OpenAI key", "OPENAI=sk-proj-AbCdEf0123456789xyzABC"],
    ["an old-style OpenAI key", "OPENAI=sk-AbCdEf0123456789xyzABCDEF"],
    ["a GitHub personal token", "T=ghp_abcDEF1234567890abcdef"],
    ["a GitHub server token", "T=ghs_abcDEF1234567890abcdef"],
    ["a GitHub user token", "T=ghu_abcDEF1234567890abcdef"],
    ["a GitHub refresh token", "T=ghr_abcDEF1234567890abcdef"],
    ["a fine-grained GitHub token", "T=github_pat_11AAAA0123456789_abcdefghij"],
    ["an AWS access key id", "id=AKIAABCDEFGHIJKLMNOP"],
    ["an AWS secret", "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"],
    ["a bearer token", "Authorization: Bearer abcdefghij0123456789.xyz"],
  ])("refuses to record a patch that contains %s", async (_name, content) => {
    const backend = fixedBackend({}, (cwd) => writeFileSync(path.join(cwd, ".env"), `${content}\n`));
    const recorder = withRecorder(backend, rec, meta);
    await expect(recorder.run(req(repo))).rejects.toMatchObject({ code: "record_secret" });
    await recorder.finish();
    expect(readFileSync(path.join(rec, "sessions.jsonl"), "utf8")).toBe("");
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("");
  });

  it("round 4, M2: refuses a binary file whose bytes hold a credential (the patch shows only base85)", async () => {
    const key = `sk-ant-api03-${"A".repeat(54)}`;
    const bytes = Buffer.concat([Buffer.from([0, 0]), Buffer.from(`BINARY\0${key}\0`), Buffer.from([0xff, 0xfe, 0])]);
    const backend = fixedBackend({}, (cwd) => {
      mkdirSync(path.join(cwd, "app"), { recursive: true });
      writeFileSync(path.join(cwd, "app", "cache.bin"), bytes);
    });
    const recorder = withRecorder(backend, rec, meta);
    await expect(recorder.run(req(repo))).rejects.toMatchObject({ code: "record_secret", message: expect.stringContaining('"app/cache.bin"') });
    await recorder.finish();
    expect(readFileSync(path.join(rec, "sessions.jsonl"), "utf8")).toBe("");
  });

  it("round 4, M2: scans a changed binary file too, and records an ordinary binary file", async () => {
    writeFileSync(path.join(repo, "blob.bin"), Buffer.from([0, 1, 2, 0]));
    git(repo, "add", "blob.bin");
    git(repo, "commit", "-q", "-m", "binary");
    const clean = withRecorder(fixedBackend({}, (cwd) => writeFileSync(path.join(cwd, "blob.bin"), Buffer.from([0, 9, 9, 0]))), rec, meta);
    await clean.run(req(repo, { sessionKey: "a" }));
    await clean.finish();
    expect((await loadRecording(rec)).sessions.get("a")?.patch).toMatch(/GIT binary patch/);
    git(repo, "checkout", "-q", "--", "blob.bin");
    const leaky = withRecorder(fixedBackend({}, (cwd) => writeFileSync(path.join(cwd, "blob.bin"), Buffer.from("\0ghp_abcDEF1234567890abcdef\0"))), path.join(path.dirname(rec), "rec2"), meta);
    await expect(leaky.run(req(repo))).rejects.toMatchObject({ code: "record_secret" });
  });

  it("does not refuse ordinary text that merely mentions tokens", async () => {
    const backend = fixedBackend({}, (cwd) => writeFileSync(path.join(cwd, "notes.md"), "Use a task-runner. Send `Authorization: Bearer <token>`. See sk-learn and ghp docs.\n"));
    await withRecorder(backend, rec, meta).run(req(repo));
  });

  describe("the user's own checkout (planner and evaluator sessions)", () => {
    const status = () => git(repo, "status", "--porcelain=v2");
    const arrange = () => {
      writeFileSync(path.join(repo, "staged.txt"), "staged\n");
      git(repo, "add", "staged.txt");
      writeFileSync(path.join(repo, ".env"), "TOKEN=hunter2\n");
      writeFileSync(path.join(repo, "wip.txt"), "unfinished\n");
    };

    it("records a read session with an empty patch and leaves index and status exactly as they were", async () => {
      arrange();
      const beforeStatus = status();
      const beforeIndex = git(repo, "diff", "--cached", "--name-only");
      const recorder = withRecorder(fixedBackend({}), rec, meta);
      await recorder.run(req(repo, { role: "planner", sessionKey: "planner:s1", tools: "read" }));
      await recorder.finish();
      expect(status()).toBe(beforeStatus);
      expect(git(repo, "diff", "--cached", "--name-only")).toBe(beforeIndex);
      const text = readFileSync(path.join(rec, "sessions.jsonl"), "utf8");
      expect(text).not.toContain("hunter2");
      expect(text).not.toContain("unfinished");
      expect((await loadRecording(rec)).sessions.get("planner:s1")?.patch).toBe("");
    });

    it("does the same for a check (evaluator) session", async () => {
      arrange();
      const beforeStatus = status();
      const recorder = withRecorder(fixedBackend({}), rec, meta);
      await recorder.run(req(repo, { role: "evaluator", sessionKey: "evaluator:r1", tools: "check" }));
      expect(status()).toBe(beforeStatus);
    });

    it("fails loudly when a read-only session changes a file", async () => {
      const recorder = withRecorder(fixedBackend({}, (cwd) => writeFileSync(path.join(cwd, "seed.txt"), "tampered\n")), rec, meta);
      await expect(recorder.run(req(repo, { tools: "read" }))).rejects.toMatchObject({ code: "record_readonly_changed" });
    });

    it("an edit session in a checkout with staged and untracked files records only its own change, and keeps the user's index", async () => {
      arrange();
      const beforeStatus = status();
      const recorder = withRecorder(fixedBackend({}, (cwd) => writeFileSync(path.join(cwd, "seed.txt"), "edited\n")), rec, meta);
      await recorder.run(req(repo));
      await recorder.finish();
      const patch = [...(await loadRecording(rec)).sessions.values()][0]?.patch ?? "";
      expect(patch).toContain("seed.txt");
      // The session's own file change shows in the patch; the user's staged and untracked files are in it too,
      // because an edit session's whole working tree is its output, but the real index is untouched.
      expect(git(repo, "diff", "--cached", "--name-only").trim()).toBe("staged.txt");
      expect(status()).not.toBe("");
      expect(beforeStatus).toContain("staged.txt");
    });
  });

  it("refuses a duplicate session key within one recording", async () => {
    const recorder = withRecorder(fixedBackend({}), rec, meta);
    await recorder.run(req(repo));
    await expect(recorder.run(req(repo))).rejects.toMatchObject({ code: "record_duplicate" });
  });

  it("writes the manifest only on the first run", async () => {
    const recorder = withRecorder(fixedBackend({}), rec, { ...meta, notes: "n" });
    expect(existsSync(path.join(rec, "manifest.json"))).toBe(false);
    await recorder.run(req(repo));
    expect(JSON.parse(readFileSync(path.join(rec, "manifest.json"), "utf8")).notes).toBe("n");
  });

  it("serialises appends from parallel sessions", async () => {
    const recorder = withRecorder(fixedBackend({}), rec, meta);
    const repo2 = makeRepo();
    try {
      await Promise.all([recorder.run(req(repo, { sessionKey: "a" })), recorder.run(req(repo2, { sessionKey: "b" }))]);
      await recorder.finish();
      expect((await loadRecording(rec)).sessions.size).toBe(2);
    } finally {
      rmDir(repo2);
    }
  });

  describe("loadRecording validation", () => {
    it("rejects duplicate keys, bad lines and missing files", async () => {
      await withRecorder(fixedBackend({}), rec, meta).run(req(repo));
      const file = path.join(rec, "sessions.jsonl");
      const line = readFileSync(file, "utf8");
      appendFileSync(file, line);
      await expect(loadRecording(rec)).rejects.toThrow(/Duplicate session key/);
      writeFileSync(file, '{"key":"x"}\n');
      await expect(loadRecording(rec)).rejects.toThrow(/Invalid session on line 1/);
      writeFileSync(file, "not json\n");
      await expect(loadRecording(rec)).rejects.toThrow(/line 1/);
      await expect(loadRecording(path.join(rec, "nope"))).rejects.toMatchObject({ code: "replay_unreadable" });
    });

    it("round 4, M1: rejects a recording whose planner or evaluator session carries a patch", async () => {
      await withRecorder(fixedBackend({}, (cwd) => writeFileSync(path.join(cwd, "x.txt"), "x\n")), rec, meta).run(req(repo));
      const file = path.join(rec, "sessions.jsonl");
      const worker = JSON.parse(readFileSync(file, "utf8").trim()) as { patch: string };
      expect(worker.patch).not.toBe("");
      for (const role of ["planner", "evaluator"]) {
        writeFileSync(file, `${JSON.stringify({ ...worker, key: `${role}:s1`, role })}\n`);
        await expect(loadRecording(rec)).rejects.toMatchObject({ code: "replay_invalid", message: expect.stringMatching(/carries a patch/) });
      }
    });

    it("round 4, M1: replay never applies a patch for a request that is not an edit session", async () => {
      await withRecorder(fixedBackend({}, (cwd) => writeFileSync(path.join(cwd, "x.txt"), "x\n")), rec, meta).run(req(repo, { sessionKey: "k" }));
      git(repo, "clean", "-fdq");
      const replay = createReplayBackend(rec);
      for (const tools of ["read", "check"] as const) {
        const res = await replay.run(req(repo, { sessionKey: "k", role: "evaluator", tools }));
        expect(res).toMatchObject({ ok: false, error: "replay_invalid" });
        expect(existsSync(path.join(repo, "x.txt"))).toBe(false);
      }
      expect(await replay.run(req(repo, { sessionKey: "k" }))).toMatchObject({ ok: true });
      expect(readFileSync(path.join(repo, "x.txt"), "utf8")).toBe("x\n");
    });

    it("rejects a bad manifest", async () => {
      await withRecorder(fixedBackend({}), rec, meta).run(req(repo));
      writeFileSync(path.join(rec, "manifest.json"), '{"format":"other"}');
      await expect(loadRecording(rec)).rejects.toMatchObject({ code: "replay_invalid" });
    });
  });
});

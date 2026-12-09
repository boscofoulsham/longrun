import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBackend } from "../../src/backends/index.ts";
import { makeRepo, req, rmDir, tmpDir } from "./helpers.ts";

describe("createBackend", () => {
  let root: string;
  let repo: string;
  beforeEach(() => {
    root = tmpDir();
    repo = makeRepo();
  });
  afterEach(() => {
    rmDir(root);
    rmDir(repo);
  });

  it("validates required options", async () => {
    await expect(createBackend({ name: "replay" })).rejects.toMatchObject({ code: "bad_spec" });
    await expect(createBackend({ name: "scripted" })).rejects.toMatchObject({ code: "bad_spec" });
    const script = path.join(root, "s.yml");
    writeFileSync(script, "k:\n  finalText: x\n");
    await expect(createBackend({ name: "scripted", script, record: path.join(root, "r") })).rejects.toMatchObject({ code: "bad_spec" });
  });

  it("creates sdk and cli backends with their names", async () => {
    expect((await createBackend({ name: "sdk" })).name).toBe("sdk");
    expect((await createBackend({ name: "cli", claudePath: "claude" })).name).toBe("cli");
  });

  it("scripted without a recorder has a no-op finish", async () => {
    const script = path.join(root, "s.yml");
    writeFileSync(script, "worker:a:r1:s1:\n  finalText: x\n  writes:\n    f.txt: hi\n");
    const b = await createBackend({ name: "scripted", script });
    expect((await b.run(req(repo))).finalText).toBe("x");
    await b.finish();
  });

  it("records when asked, then replays through the same factory", async () => {
    const script = path.join(root, "s.yml");
    writeFileSync(script, "worker:a:r1:s1:\n  finalText: x\n  writes:\n    f.txt: hi\n");
    const record = path.join(root, "rec");
    const b = await createBackend({ name: "scripted", script, record, recordMeta: { name: "d", source: "scripted", model: "scripted", goal: "g", longrunVersion: "0" } });
    await b.run(req(repo));
    await b.finish();
    expect(existsSync(path.join(record, "sessions.jsonl"))).toBe(true);
    const r = await createBackend({ name: "replay", recording: record });
    expect(r.name).toBe("replay");
  });
});

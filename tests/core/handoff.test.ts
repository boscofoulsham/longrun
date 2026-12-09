import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentResult } from "../../src/backends/types.ts";
import { HANDOFF_FILE, PROGRESS_FILE, synthesiseHandoff, takeHandoff } from "../../src/core/handoff.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "longrun-handoff-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("takeHandoff", () => {
  it("reads a valid handoff and progress notes, then deletes both files", async () => {
    await writeFile(join(dir, HANDOFF_FILE), JSON.stringify({ status: "partial", summary: "parser half done", remaining: ["quoting"] }));
    await writeFile(join(dir, PROGRESS_FILE), "# notes\n- tokenizer works\n");
    const out = await takeHandoff(dir);
    expect(out.handoff).toEqual({ status: "partial", summary: "parser half done", remaining: ["quoting"], notes_for_next: "" });
    expect(out.progress).toBe("# notes\n- tokenizer works\n");
    expect(existsSync(join(dir, HANDOFF_FILE))).toBe(false);
    expect(existsSync(join(dir, PROGRESS_FILE))).toBe(false);
  });

  it("gives null for both when there are no files", async () => {
    expect(await takeHandoff(dir)).toEqual({ handoff: null, progress: null });
  });

  it("gives null for invalid JSON and still deletes the file", async () => {
    await writeFile(join(dir, HANDOFF_FILE), "{ status: done");
    expect((await takeHandoff(dir)).handoff).toBeNull();
    expect(existsSync(join(dir, HANDOFF_FILE))).toBe(false);
  });

  it("gives null for JSON that does not match the schema", async () => {
    await writeFile(join(dir, HANDOFF_FILE), JSON.stringify({ status: "finished", summary: "x" }));
    expect((await takeHandoff(dir)).handoff).toBeNull();
  });

  it("ignores files over 64 KB", async () => {
    await writeFile(join(dir, HANDOFF_FILE), JSON.stringify({ status: "done", summary: "x".repeat(70_000) }));
    await writeFile(join(dir, PROGRESS_FILE), "y".repeat(70_000));
    expect(await takeHandoff(dir)).toEqual({ handoff: null, progress: null });
    expect(existsSync(join(dir, HANDOFF_FILE))).toBe(false);
  });

  it("does not follow a symlink planted as the handoff, and removes the link", async () => {
    const outside = await mkdtemp(join(tmpdir(), "longrun-outside-"));
    try {
      await writeFile(join(outside, "secret.json"), JSON.stringify({ status: "done", summary: "read through a link" }));
      await symlink(join(outside, "secret.json"), join(dir, HANDOFF_FILE));
      expect((await takeHandoff(dir)).handoff).toBeNull();
      expect(existsSync(join(outside, "secret.json"))).toBe(true);
      expect(existsSync(join(dir, HANDOFF_FILE))).toBe(false);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

const result = (over: Partial<AgentResult>): AgentResult => ({
  ok: true,
  finalText: "",
  model: "m",
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  numTurns: 1,
  durationMs: 1,
  toolCalls: [],
  ...over,
});

describe("synthesiseHandoff", () => {
  it("is partial, with the final text as the summary", () => {
    const h = synthesiseHandoff(result({ finalText: "  I wrote the parser.  " }));
    expect(h.status).toBe("partial");
    expect(h.summary).toBe("I wrote the parser.");
    expect(h.remaining).toEqual([]);
    expect(h.notes_for_next).toMatch(/No handoff file was written/);
  });

  it("keeps only the last 1,000 characters", () => {
    const h = synthesiseHandoff(result({ finalText: `${"a".repeat(5000)}THE END` }));
    expect(h.summary.endsWith("THE END")).toBe(true);
    expect(h.summary.length).toBe(1003);
    expect(h.summary.startsWith("...")).toBe(true);
  });

  it("says when the session failed and had no text", () => {
    const h = synthesiseHandoff(result({ ok: false, error: "timeout" }));
    expect(h.summary).toBe("(the session produced no final text)");
    expect(h.notes_for_next).toContain("the session failed (timeout)");
  });
});

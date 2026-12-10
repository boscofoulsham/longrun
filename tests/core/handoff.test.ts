import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentResult } from "../../src/backends/types.ts";
import { HANDOFF_FILE, PROGRESS_FILE, readSmallRegularFile, synthesiseHandoff, takeHandoff } from "../../src/core/handoff.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "longrun-handoff-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
      await rm(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("the progress file swapped for a symlink between check and read", () => {
  it("reads nothing when a regular file is replaced by a symlink to /proc/self/environ before the open", async () => {
    process.env.LONGRUN_TEST_HARNESS_SECRET = "ghp_harnessenvironmentvalue0123";
    try {
      await writeFile(join(dir, PROGRESS_FILE), "notes\n");
      // What the old lstat-then-readFile code checked, and passed:
      expect((await lstat(join(dir, PROGRESS_FILE))).isFile()).toBe(true);
      // The race, made deterministic: the parallel session renames a symlink over the file now.
      await symlink("/proc/self/environ", join(dir, "swap"));
      await rename(join(dir, "swap"), join(dir, PROGRESS_FILE));
      await writeFile(join(dir, HANDOFF_FILE), JSON.stringify({ status: "partial", summary: "more" }));
      const out = await takeHandoff(dir);
      expect(out.progress).toBeNull();
      expect(out.handoff?.summary).toBe("more");
      expect(existsSync(join(dir, PROGRESS_FILE))).toBe(false);
    } finally {
      delete process.env.LONGRUN_TEST_HARNESS_SECRET;
    }
  });

  it("does not block on a FIFO planted as the handoff", async () => {
    execFileSync("mkfifo", [join(dir, HANDOFF_FILE)]);
    expect(await readSmallRegularFile(join(dir, HANDOFF_FILE))).toBeNull();
    expect((await takeHandoff(dir)).handoff).toBeNull();
  });

  it("refuses a directory and a symlink to a regular file", async () => {
    const outside = join(dir, "real.md");
    await writeFile(outside, "fine\n");
    await symlink(outside, join(dir, "link.md"));
    expect(await readSmallRegularFile(join(dir, "link.md"))).toBeNull();
    expect(await readSmallRegularFile(dir)).toBeNull();
    expect(await readSmallRegularFile(outside)).toBe("fine\n");
  });
});

describe("handoff and progress text is scrubbed", () => {
  it("replaces anything shaped like a credential before the text is stored or prompted", async () => {
    const key = `sk-ant-api03-${"Z".repeat(30)}`;
    await writeFile(
      join(dir, HANDOFF_FILE),
      JSON.stringify({ status: "partial", summary: `found ${key}`, remaining: ["use ghp_abcdefghijklmnop"], notes_for_next: "AKIAABCDEFGHIJKLMNOP" }),
    );
    await writeFile(join(dir, PROGRESS_FILE), `token Bearer ${"t".repeat(30)}\n`);
    const out = await takeHandoff(dir);
    expect(out.handoff).toEqual({ status: "partial", summary: "found [redacted]", remaining: ["use [redacted]"], notes_for_next: "[redacted]" });
    expect(out.progress).toBe("token [redacted]\n");
    expect(synthesiseHandoff(result({ finalText: `done ${key}` })).summary).toBe("done [redacted]");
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

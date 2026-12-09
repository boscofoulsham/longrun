// Worker handoffs: the note a worker leaves for its next session (after a context reset) and for the
// harness. The files live in the worktree root only for the length of a session: the harness reads
// them, then deletes them so they are never committed.
import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AgentResult } from "../backends/types.ts";
import { HandoffSchema } from "./types.ts";
import type { Handoff } from "./types.ts";

export const HANDOFF_FILE = ".longrun-handoff.json";
export const PROGRESS_FILE = ".longrun-progress.md";

const MAX_BYTES = 64 * 1024;

/**
 * Reads a file the agent wrote, or null if it is missing, too large or not a regular file.
 * lstat, not stat: a symlink planted as the handoff must not make the harness read a file outside the worktree.
 */
async function readSmallRegularFile(path: string): Promise<string | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > MAX_BYTES) return null;
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/** Reads and validates the handoff in the worktree root, then deletes it and the progress file so neither is committed. Files over 64 KB or invalid JSON give null. */
export async function takeHandoff(worktree: string): Promise<{ handoff: Handoff | null; progress: string | null }> {
  const handoffPath = join(worktree, HANDOFF_FILE);
  const progressPath = join(worktree, PROGRESS_FILE);
  const [handoffText, progress] = await Promise.all([readSmallRegularFile(handoffPath), readSmallRegularFile(progressPath)]);
  await Promise.all([rm(handoffPath, { force: true, recursive: true }), rm(progressPath, { force: true, recursive: true })]);

  let handoff: Handoff | null = null;
  if (handoffText !== null) {
    try {
      const parsed = HandoffSchema.safeParse(JSON.parse(handoffText));
      if (parsed.success) handoff = parsed.data;
    } catch {
      handoff = null;
    }
  }
  return { handoff, progress };
}

/** Fallback when the agent wrote no handoff: status partial, summary from the last 1,000 characters of its final text. */
export function synthesiseHandoff(result: AgentResult): Handoff {
  const text = result.finalText.trim();
  const tail = text.length > 1000 ? `...${text.slice(-1000)}` : text;
  const why = result.ok ? "the session ended" : `the session failed (${result.error ?? "unknown error"})`;
  return {
    status: "partial",
    summary: tail || "(the session produced no final text)",
    remaining: [],
    notes_for_next: `No handoff file was written: ${why} without one. The summary is the end of the previous session's final message. Check the files in the worktree to see what was done.`.slice(0, 4000),
  };
}

// Worker handoffs: the note a worker leaves for its next session (after a context reset) and for the
// harness. The files live in the worktree root only for the length of a session: the harness reads
// them, then deletes them so they are never committed.
import { constants } from "node:fs";
import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import { scrubSecrets } from "../backends/tools.ts";
import type { AgentResult } from "../backends/types.ts";
import { HandoffSchema } from "./types.ts";
import type { Handoff } from "./types.ts";

export const HANDOFF_FILE = ".longrun-handoff.json";
export const PROGRESS_FILE = ".longrun-progress.md";

const MAX_BYTES = 64 * 1024;

/**
 * Reads a file the agent wrote, or null if it is missing, too large or not a regular file. The file is
 * opened with O_NOFOLLOW (a symlink, planted or swapped in at any moment before the open, fails to open)
 * and O_NONBLOCK (a FIFO cannot stall the harness), then checked and read through the descriptor, so the
 * bytes read are the bytes of the regular file that was checked. A parallel session once raced an
 * lstat-then-read by swapping the progress file for a symlink to /proc/self/environ.
 */
export async function readSmallRegularFile(path: string): Promise<string | null> {
  let fh;
  try {
    fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const info = await fh.stat();
    if (!info.isFile() || info.size > MAX_BYTES) return null;
    // Read at most one byte past the limit, in case the file grew after the stat.
    const buf = Buffer.alloc(MAX_BYTES + 1);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return bytesRead > MAX_BYTES ? null : buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

/** A handoff with anything shaped like a credential replaced in every text field. */
function scrubHandoff(h: Handoff): Handoff {
  return { ...h, summary: scrubSecrets(h.summary), remaining: h.remaining.map(scrubSecrets), notes_for_next: scrubSecrets(h.notes_for_next) };
}

/**
 * Reads and validates the handoff in the worktree root, then deletes it and the progress file so neither
 * is committed. Files over 64 KB, symlinks, non-regular files or invalid JSON give null. Both are scrubbed
 * of anything shaped like a credential (scrubSecrets) before they are returned, since they are stored in
 * the run directory and put into the next session's prompt.
 */
export async function takeHandoff(worktree: string): Promise<{ handoff: Handoff | null; progress: string | null }> {
  const handoffPath = join(worktree, HANDOFF_FILE);
  const progressPath = join(worktree, PROGRESS_FILE);
  const [handoffText, progress] = await Promise.all([readSmallRegularFile(handoffPath), readSmallRegularFile(progressPath)]);
  await Promise.all([rm(handoffPath, { force: true, recursive: true }), rm(progressPath, { force: true, recursive: true })]);

  let handoff: Handoff | null = null;
  if (handoffText !== null) {
    try {
      const parsed = HandoffSchema.safeParse(JSON.parse(handoffText));
      if (parsed.success) handoff = scrubHandoff(parsed.data);
    } catch {
      handoff = null;
    }
  }
  return { handoff, progress: progress === null ? null : scrubSecrets(progress) };
}

/** Fallback when the agent wrote no handoff: status partial, summary from the last 1,000 characters of its final text. */
export function synthesiseHandoff(result: AgentResult): Handoff {
  const text = scrubSecrets(result.finalText).trim();
  const tail = text.length > 1000 ? `...${text.slice(-1000)}` : text;
  const why = result.ok ? "the session ended" : `the session failed (${result.error ?? "unknown error"})`;
  return {
    status: "partial",
    summary: tail || "(the session produced no final text)",
    remaining: [],
    notes_for_next: `No handoff file was written: ${why} without one. The summary is the end of the previous session's final message. Check the files in the worktree to see what was done.`.slice(0, 4000),
  };
}

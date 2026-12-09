// Small file helpers shared by the core modules.
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** True if anything (file, directory, symlink, even a dangling one) exists at path. */
export async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

const TEMP_ATTEMPTS = 16;

/**
 * Writes via a temporary file and rename, so a reader never sees half a file. The temporary name is
 * random and created with O_CREAT|O_EXCL ("wx") in the same directory: code running alongside the
 * harness cannot predict it, and a name that is already taken (a planted file, directory or symlink)
 * is never written through; another name is tried instead.
 */
export async function writeAtomic(path: string, text: string, mode = 0o644): Promise<void> {
  const dir = dirname(path);
  const name = basename(path);
  for (let attempt = 0; attempt < TEMP_ATTEMPTS; attempt++) {
    const tmp = join(dir, `.${name}.${randomBytes(8).toString("hex")}.tmp`);
    let handle;
    try {
      handle = await open(tmp, "wx", mode);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    try {
      try {
        await handle.writeFile(text, "utf8");
      } finally {
        await handle.close();
      }
      await rename(tmp, path);
    } catch (err) {
      // Best effort: the temporary file may already be gone.
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
    return;
  }
  throw new Error(`could not create a temporary file next to ${path}: ${TEMP_ATTEMPTS} random names were all taken`);
}

/** What readRegularFile found: nothing yet, a regular file's text, or something that is not one. */
export type RegularFileRead = { kind: "missing" } | { kind: "ok"; text: string; uid: number } | { kind: "bad"; reason: string };

/**
 * Reads a file another process wrote, without trusting what sits at the path. The file is opened with
 * O_NOFOLLOW (a symlink, planted or swapped in at any moment before the open, fails to open) and
 * O_NONBLOCK (a FIFO cannot stall the caller), then checked and read through the descriptor, so the
 * bytes read are the bytes of the regular file that was checked. Only a missing path is "missing";
 * a symlink, FIFO, device, directory or a file over maxBytes is "bad". The reason never quotes content.
 */
export async function readRegularFile(path: string, maxBytes: number): Promise<RegularFileRead> {
  let fh;
  try {
    fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "missing" };
    return { kind: "bad", reason: code === "ELOOP" ? "it is a symlink" : `it cannot be opened (${code ?? "unknown error"})` };
  }
  try {
    const info = await fh.stat();
    if (!info.isFile()) return { kind: "bad", reason: "it is not a regular file" };
    if (info.size > maxBytes) return { kind: "bad", reason: `it is larger than ${maxBytes} bytes` };
    // Read at most one byte past the limit, in case the file grew after the stat.
    const buf = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead > maxBytes) return { kind: "bad", reason: `it is larger than ${maxBytes} bytes` };
    return { kind: "ok", text: buf.subarray(0, bytesRead).toString("utf8"), uid: info.uid };
  } catch (err) {
    return { kind: "bad", reason: `it cannot be read (${(err as NodeJS.ErrnoException).code ?? "unknown error"})` };
  } finally {
    await fh.close();
  }
}

/** Pretty JSON with a trailing newline, the format of every run file. */
export const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

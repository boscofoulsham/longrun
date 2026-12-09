// Small file helpers shared by the core modules.
import { randomBytes } from "node:crypto";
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
export async function writeAtomic(path: string, text: string): Promise<void> {
  const dir = dirname(path);
  const name = basename(path);
  for (let attempt = 0; attempt < TEMP_ATTEMPTS; attempt++) {
    const tmp = join(dir, `.${name}.${randomBytes(8).toString("hex")}.tmp`);
    let handle;
    try {
      handle = await open(tmp, "wx", 0o644);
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

/** Pretty JSON with a trailing newline, the format of every run file. */
export const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

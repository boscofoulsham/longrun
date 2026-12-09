// Small file helpers shared by the core modules.
import { lstat, rename, writeFile } from "node:fs/promises";

/** True if anything (file, directory, symlink, even a dangling one) exists at path. */
export async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** Writes via a temporary file and rename, so a reader never sees half a file. */
export async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, path);
}

/** Pretty JSON with a trailing newline, the format of every run file. */
export const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

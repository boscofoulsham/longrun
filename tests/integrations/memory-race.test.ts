// The window between the realpath check and the read: a memory file swapped for a symlink to a file
// outside the memory directory must not be followed. realpath is mocked to return the checked path, as
// it would have just before the swap.
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const swapped = vi.hoisted(() => ({ paths: new Set<string>() }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, realpath: async (p: string) => (swapped.paths.has(p) ? p : real.realpath(p)) };
});

const { loadMemoryContext } = await import("../../src/integrations/memory.ts");

let dir: string;
let outside: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "longrun-memrace-"));
  outside = await mkdtemp(join(tmpdir(), "longrun-memrace-out-"));
  await mkdir(join(dir, "topics"));
  swapped.paths.clear();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await rm(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("memory reader, check-then-read race", () => {
  it("refuses a file that became a symlink after the realpath check", async () => {
    await writeFile(join(outside, "secret.md"), "OUTSIDE-SECRET\n");
    const leak = join(dir, "topics", "leak.md");
    await symlink(join(outside, "secret.md"), leak);
    swapped.paths.add(leak);
    await expect(loadMemoryContext(dir, ["topics/leak.md"])).rejects.toThrow(/became a symlink/);
  });

  it("treats a FIFO as missing instead of blocking on it", async () => {
    execFileSync("mkfifo", [join(dir, "topics", "pipe.md")]);
    const out = await loadMemoryContext(dir, ["topics/pipe.md"]);
    expect(out).toContain("[memory:topics/pipe.md is missing]");
  });
});

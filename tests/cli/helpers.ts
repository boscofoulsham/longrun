import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import type { Io } from "../../src/cli/output.ts";

export interface Captured {
  io: Io;
  stdout: () => string;
  stderr: () => string;
}

export function makeIo(opts: { cwd?: string; env?: Record<string, string>; tty?: boolean; answer?: boolean; now?: () => number } = {}): Captured {
  let out = "";
  let err = "";
  const tty = opts.tty ?? false;
  let clock = 1_000_000;
  const io: Io = {
    stdout: (t) => void (out += t),
    stderr: (t) => void (err += t),
    stdoutIsTTY: tty,
    stdinIsTTY: tty,
    env: opts.env ?? {},
    cwd: opts.cwd ?? process.cwd(),
    now: opts.now ?? (() => (clock += 1000)),
    confirm: async (q) => {
      out += q;
      return opts.answer ?? false;
    },
  };
  return { io, stdout: () => out, stderr: () => err };
}

const dirs: string[] = [];

export function tempDir(prefix = "longrun-cli-test-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

export function cleanupTempDirs(): void {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** A throwaway git repo with one commit. */
export function tempRepo(files: Record<string, string> = { "README.md": "# test\n" }): string {
  const dir = tempDir();
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return dir;
}

export function contractObject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    goal: "Write hello.txt",
    status: "draft",
    base: "HEAD",
    deliverables: [{ id: "hello", description: "A file called hello.txt", owner: "writer" }],
    checks: [{ id: "file-exists", description: "hello.txt exists", run: "test -f hello.txt", deliverables: ["hello"] }],
    workers: [{ id: "writer", role: "Writes hello.txt", owns: ["hello.txt"], brief: "Create hello.txt." }],
    budgets: { max_rounds: 1 },
    ...overrides,
  };
}

export function writeContract(path: string, overrides: Record<string, unknown> = {}): void {
  writeFileSync(path, stringify(contractObject(overrides)));
}

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentRequest } from "../../src/backends/types.ts";

export function tmpDir(prefix = "longrun-be-"): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
}

/** A throwaway repo with one commit containing seed.txt. */
export function makeRepo(): string {
  const dir = tmpDir("longrun-repo-");
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "seed.txt"), "seed\n");
  mkdirSync(path.join(dir, "src"));
  writeFileSync(path.join(dir, "src", "old.txt"), "old\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "seed");
  return dir;
}

export function req(cwd: string, over: Partial<AgentRequest> = {}): AgentRequest {
  return {
    role: "worker",
    agentName: "worker:a",
    sessionKey: "worker:a:r1:s1",
    cwd,
    systemPrompt: "You are a worker.",
    prompt: "Do the thing.",
    model: "claude-test",
    maxTurns: 7,
    tools: "edit",
    allowedCommands: ["npm test"],
    timeoutMs: 10_000,
    ...over,
  };
}

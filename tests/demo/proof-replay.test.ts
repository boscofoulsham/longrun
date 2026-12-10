// Replays the committed proof runs (proof/relay-2026-12-09/h1..h3) exactly as that directory's README
// says, and checks the outcomes it claims: h1 and h3 pass, h2 fails with no_progress after 2 rounds,
// and each integration branch passes all 28 held-out acceptance tests. Replay calls no model.
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { runAcceptance } from "../../scripts/acceptance.ts";

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "..", "..");
const PROOF = join(ROOT, "proof", "relay-2026-12-09");
const dirs: string[] = [];

afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function replay(name: string): Promise<{ status: string; stopReason: string | undefined; rounds: number; acceptance: { passed: number; total: number } }> {
  const tmp = await mkdtemp(join(tmpdir(), `longrun-proof-${name}-`));
  dirs.push(tmp);
  const repo = join(tmp, "repo");
  const home = join(tmp, "home");
  await cp(join(ROOT, "examples", "demo-goal", "repo"), repo, { recursive: true });
  const git = (...args: string[]) => run("git", ["-c", "user.name=demo", "-c", "user.email=demo@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
  await git("init", "-q", "-b", "main");
  await git("add", "-A");
  await git("commit", "-qm", "base");
  // A throwaway HOME, so the run guard snapshots an empty ~/.claude and nothing reads the real one.
  const env = { PATH: process.env["PATH"], HOME: home, LANG: "C.UTF-8" };
  const args = [join(ROOT, "src", "cli.ts"), "build", join(PROOF, name, "contract-1.yaml"), "--backend", "replay", "--recording", join(PROOF, name, "recording")];
  // A failed run exits 1; the summary is what is checked.
  await run(process.execPath, args, { cwd: repo, env }).catch(() => undefined);
  const [runId] = await readdir(join(repo, ".longrun", "runs"));
  const summary = JSON.parse(await readFile(join(repo, ".longrun", "runs", runId as string, "summary.json"), "utf8")) as { status: string; stopReason?: string; rounds: unknown[]; integrationBranch: string };
  const result = join(tmp, "result");
  await git("worktree", "add", "-q", result, summary.integrationBranch);
  const acceptance = await runAcceptance(result);
  return { status: summary.status, stopReason: summary.stopReason, rounds: summary.rounds.length, acceptance };
}

describe("the proof run replays as its README says", () => {
  it.each([
    ["h1", "passed", undefined],
    ["h2", "failed", "no_progress"],
    ["h3", "passed", undefined],
  ] as const)("%s replays to %s", async (name, status, stopReason) => {
    const r = await replay(name);
    expect(r.status).toBe(status);
    if (stopReason !== undefined) {
      expect(r.stopReason).toBe(stopReason);
      expect(r.rounds).toBe(2);
    }
    expect(r.acceptance).toMatchObject({ passed: 28, total: 28 });
  }, 60_000);
});

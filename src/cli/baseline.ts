// Baseline review: run every acceptance check on the untouched base commit before a human approves.
// A check that already passes there proves nothing about whether the goal is done.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Contract } from "../contract/schema.ts";
import { CliError, type OptionSpec } from "./args.ts";
import type { Output } from "./output.ts";

export const BASELINE_OPTIONS: Record<string, OptionSpec> = {
  strict: { type: "boolean", description: "Refuse approval when any check already passes on the base commit" },
  "skip-baseline": {
    type: "boolean",
    description: "Do not run the checks on the base commit first (use when they are slow, need services, or the base cannot be checked out)",
  },
};

export const BASELINE_NOTE =
  "Before approving, every check runs once on the untouched base commit in a throwaway worktree. A check that\n" +
  "already passes there cannot show the goal is done, so each one is listed as a warning.";

const execFileAsync = promisify(execFile);

async function git(repo: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", repo, ...args], { maxBuffer: 16 * 1024 * 1024 });
    return stdout.trim();
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim();
    throw new CliError(`git ${args[0] ?? ""} failed: ${stderr || (err as Error).message}`, {
      hint: "The baseline run needs the contract's base ref to exist in the repository. Use --skip-baseline to approve without it.",
    });
  }
}

/** Ids of the checks that pass on the base commit, run in a throwaway detached worktree that is always removed. */
export async function passingOnBase(repo: string, contract: Contract): Promise<string[]> {
  const { runChecks } = await import("../core/checks.ts");
  const base = await git(repo, ["rev-parse", "--verify", "--end-of-options", `${contract.base}^{commit}`]);
  const tmp = await mkdtemp(join(tmpdir(), "longrun-baseline-"));
  const wt = join(tmp, "wt");
  try {
    await git(repo, ["worktree", "add", "--detach", wt, base]);
    const runs = await runChecks(contract.checks, wt);
    return runs.filter((r) => r.passed).map((r) => r.checkId);
  } finally {
    await execFileAsync("git", ["-C", repo, "worktree", "remove", "--force", wt]).catch(() => undefined);
    await rm(tmp, { recursive: true, force: true });
    await execFileAsync("git", ["-C", repo, "worktree", "prune"]).catch(() => undefined);
  }
}

export interface BaselineOptions {
  repo: string;
  contract: Contract;
  out: Output;
  strict: boolean;
  skip: boolean;
}

/** Warns about checks that pass before any work. Throws when strict and any do. Does nothing when skipped. */
export async function reviewBaseline(opts: BaselineOptions): Promise<void> {
  if (opts.skip) return;
  opts.out.progress(`running every check on the base commit (${opts.contract.base}) before approval`);
  const passing = await passingOnBase(opts.repo, opts.contract);
  if (passing.length === 0) {
    opts.out.line("Baseline: every check fails on the base commit, as it should before any work.");
    return;
  }
  opts.out.warn(opts.out.style("bold", "WARNING: some checks already pass on the base commit."));
  for (const id of passing) opts.out.warn(`  ${id}: passes before any work, so it cannot show this goal is done`);
  if (opts.strict) {
    throw new CliError(`${passing.length} check${passing.length === 1 ? "" : "s"} already pass on the base commit, so approval is refused (--strict)`, {
      hint: "Tighten those checks so they fail until the work is done, then try again.",
      details: passing,
    });
  }
}

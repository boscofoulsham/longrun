// Baseline review: run every acceptance check on the untouched base commit before a human approves.
// A check that already passes there proves nothing about whether the goal is done.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  "Before approving, every check runs once on the untouched base commit, each in its own throwaway checkout. A\n" +
  "check that already passes there cannot show the goal is done, so each one is listed as a warning.";

/**
 * Ids of the checks that pass on the base commit. Like the build, each check runs in its own fresh
 * detached checkout (removed right after) with the hardened git wrapper and the checks' allowlisted
 * environment, so one check cannot leave files for the next.
 */
export async function passingOnBase(repo: string, contract: Contract): Promise<string[]> {
  const { GitError, resolveRef } = await import("../core/git.ts");
  const { addDetachedWorktree, removeWorktree } = await import("../core/worktree.ts");
  const { runCheck } = await import("../core/checks.ts");
  let base: string;
  try {
    base = await resolveRef(repo, contract.base);
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    throw new CliError(`cannot resolve the contract's base ${JSON.stringify(contract.base)}: ${err.stderr.trim() || err.message}`, {
      hint: "The baseline run needs the contract's base ref to exist in the repository. Use --skip-baseline to approve without it.",
    });
  }
  const tmp = await mkdtemp(join(tmpdir(), "longrun-baseline-"));
  const passing: string[] = [];
  try {
    for (const [i, check] of contract.checks.entries()) {
      const wt = await addDetachedWorktree(repo, { path: join(tmp, `check-${i + 1}`), commit: base });
      try {
        const run = await runCheck(check, wt.path, { env: contract.check_env });
        if (run.passed) passing.push(run.checkId);
      } finally {
        await removeWorktree(repo, wt.path, { gitDir: wt.gitDir });
      }
    }
    return passing;
  } finally {
    await rm(tmp, { recursive: true, force: true });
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

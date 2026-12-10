// Seeded harness bugs for `npm run eval:mutants`. Each mutant is one exact text replacement in one src
// file: a realistic way the harness could be broken. The eval suite should fail on every one. The
// search text must occur exactly once in its file, so a mutant cannot silently stop applying.
export interface Mutant {
  id: string;
  file: string;
  /** What the bug is, in one line. */
  description: string;
  search: string;
  replace: string;
  /**
   * Set when no scenario can reach the bug, with why and the vitest file that covers it. An excluded
   * mutant is not run and is reported apart: it never counts as caught.
   */
  excluded?: { reason: string; coveredBy: string };
}

export const MUTANTS: readonly Mutant[] = [
  {
    id: "ownership-skipped",
    file: "src/core/ownership.ts",
    description: "A path no worker owns is accepted",
    search: 'else if (isUnsafePath(c.path) || !matchesAny(c.path, worker.owns)) add("unowned", c.path);',
    replace: 'else if (isUnsafePath(c.path)) add("unowned", c.path);',
  },
  {
    id: "reserved-not-reserved",
    file: "src/core/ownership.ts",
    description: "Reserved paths (.git, .longrun, handoff files) are no longer refused",
    search: 'if (isReservedPath(c.path)) add("reserved", c.path);',
    replace: 'if (c.path === "") add("reserved", c.path);',
  },
  {
    id: "evaluator-overrides-harness",
    file: "src/core/evaluator.ts",
    description: "An evaluator pass is enough: a failed harness check no longer fails the item",
    search: 'final: harness === "pass" && evaluator === "pass" ? "pass" : "fail",',
    replace: 'final: evaluator === "pass" ? "pass" : "fail",',
  },
  {
    id: "missing-verdict-passes",
    file: "src/core/evaluator.ts",
    description: "A check the evaluator gave no verdict for counts as a pass",
    search: 'const evaluator = item?.verdict ?? "missing";',
    replace: 'const evaluator = item?.verdict ?? "pass";',
  },
  {
    id: "max-rounds-off-by-one",
    file: "src/core/orchestrator.ts",
    description: "The build loop runs one round more than max_rounds",
    search: "round <= contract.budgets.max_rounds; round++",
    replace: "round <= contract.budgets.max_rounds + 1; round++",
  },
  {
    id: "cost-budget-ignored",
    file: "src/core/budget.ts",
    description: "Spending past max_cost_usd does not stop the run",
    search: 'if (t.costUsd >= this.#budgets.max_cost_usd) return "budget_cost";',
    replace: "",
  },
  {
    id: "no-progress-ignored",
    file: "src/core/orchestrator.ts",
    description: "A round where no worker landed a commit does not stop the run",
    search: 'if (!rr.workers.some((w) => w.accepted)) return { status: "failed", stopReason: "no_progress" };',
    replace: "",
  },
  {
    id: "integration-ref-no-cas",
    file: "src/core/git.ts",
    description: "The integration branch is moved without compare-and-swap, so a moved ref is overwritten",
    search: '`refs/heads/${branch}`, to, old], { cwd: repoDir });',
    replace: '`refs/heads/${branch}`, to], { cwd: repoDir });',
    excluded: {
      reason:
        "The orchestrator moves the integration branch right after the run guard verified it and nothing untrusted runs in between, and mergeRun verifies the guard right before it moves the result branch. A ref moved earlier is an integrity stop, so no scripted run reaches a stale expected value; a scenario would need a background process of a check racing the harness's own git commands. The vitest named here covers moveBranch itself.",
      coveredBy: "tests/core/git.test.ts (moveBranch and branchCommit: a stale expected value is refused)",
    },
  },
  {
    id: "merge-skips-checks",
    file: "src/core/merge-run.ts",
    description: "The final merge runs no acceptance checks, so a failing merge reports as merged",
    search: "      checks: contract.checks,\n      env: contract.check_env,",
    replace: "      checks: [],\n      env: contract.check_env,",
  },
  {
    id: "guard-problems-ignored",
    file: "src/core/integrity.ts",
    description: "The run guard finds tampering (refs, config, hooks) and does nothing about it",
    search: "if (problems.length > 0) throw new IntegrityError(step, problems);",
    replace: "if (problems.length < 0) throw new IntegrityError(step, problems);",
  },
  {
    id: "merge-problems-ignored",
    file: "src/core/orchestrator.ts",
    description: "A worker merge that changes paths the worker does not own is accepted",
    search: "if (problems.length > 0) throw new IntegrityError(`merging ${workerId}`, problems);",
    replace: "",
    excluded: {
      reason:
        "mergeProblems repeats, tree to tree, the ownership check that already accepted the worker's commit. Ownership patterns of different workers cannot overlap and directory renames are off, so a merge of an accepted commit changes only the paths of that commit, and no scripted run could be built that makes the merge touch another path. The check is defence in depth, and the vitest named here covers the function, not the orchestrator's call of it.",
      coveredBy: "tests/core/integrity.test.ts (verifyRunHistory: a merge that changes unowned paths is reported)",
    },
  },
  {
    id: "untrusted-text-unfenced",
    file: "src/core/prompts.ts",
    description: "Untrusted text (diffs, check output, agent replies) goes into prompts without a fence",
    search: 'return `<${tag} source="${safeSource(source)}">\\n${neutraliseFenceTags(text)}\\n</${tag}>`;',
    replace: "return text;",
  },
];

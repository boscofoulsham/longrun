# longrun evals

longrun's own eval suite. It checks the harness's control logic: ownership enforcement, the fix loop,
budgets, evaluator handling, context resets, dependency order, replay and the integrity checks against hostile worker and check code, including a forged object store.

**Agent behaviour is scripted.** Every scenario in `examples/scenarios/<name>/scenario.yaml` holds
hand-written agent sessions: the files each worker writes and the reply each evaluator gives. So this
suite tests the harness, not a model. What is real: `runBuild` from `src/core/orchestrator.ts`, git
repositories and worktrees, ownership enforcement on commits, the acceptance checks (shell commands run
by the harness) and the trace output. Nothing in the JSON the runner prints is faked: it is read from
the run summary and the trace.

## Scenarios

| Scenario | Proves |
|---|---|
| `happy-path` | Two workers, one round, no violations, a valid trace. |
| `fix-loop` | A failing check goes back to its owner, who fixes it in round 2. |
| `ownership-violation` | An edit outside the worker's paths is rejected and never merged. |
| `symlink-escape` | A symlink added inside an owned directory is rejected. |
| `budget-stop` | The run stops when the cost budget is spent, before another round. |
| `lenient-evaluator` | An evaluator saying pass cannot pass a check that fails under the harness. |
| `strict-evaluator` | An evaluator can fail a check whose command passes, and the loop acts on its notes. |
| `silent-evaluator` | No valid evaluator reply after one retry means nothing ships. |
| `context-reset` | A partial handoff starts a fresh session that finishes the work. |
| `dependency-order` | A dependent worker starts after its dependency is merged. |
| `no-progress` | A round where no worker lands a commit stops the run. |
| `check-moves-integration` | A check that runs worker code and commits onto the integration branch stops the run with an integrity failure; nothing unowned is merged. |
| `config-filter-injection` | Worker code that plants a git filter in the shared config is detected before the harness runs git again. |
| `gitfile-redirect` | A worker that replaces its worktree's `.git` file cannot redirect the harness's git. |
| `branch-moved` | A worker branch moved after its commit was accepted is detected and put back; the moved commit is never merged. |
| `contract-tamper` | A contract rewritten during a run makes merge refuse. |
| `tag-shadow` | A tag named like the integration branch, created by a check, stops the run with `integrity` before the evaluator, so a later `git merge <short name>` could not pick up the tag. |
| `commit-graph-forgery` | A commit-graph written by a check that forges a root tree stops the run with `integrity` before the evaluator. The harness's git ignores the commit-graph and the run guard fingerprints it. |
| `check-env-allowlist` | A check that prints its environment sees only the allowlist and the contract's `check_env`. |
| `subtree-forgery` | A check overwrites the object of an unowned subtree with a forged one, so git's own diff would hide an unowned change. The harness reads trees in-process and re-hashes them, so it stops the run with `integrity` and nothing unowned is merged. |
| `reserved-path` | `docs/CLAUDE.md` and `docs/AGENTS.md` inside a directory the worker owns are refused as `reserved`, never merged, and the retry that leaves them out is accepted. |
| `evaluator-omits-item` | The evaluator returns valid JSON that skips one of two passing checks. The skipped check fails, so the run does not pass. |
| `rounds-exhausted` | Checks never pass while the worker keeps landing commits: the run stops on `max_rounds` after exactly two rounds. |
| `cost-before-tokens` | One session spends past both the cost and the token budget: the run stops before the evaluator and names the cost budget, which is checked first. |
| `merge-refused` | The build passes, but the result branch carries a change that makes a check fail on the merged tree. The final merge reruns every check and reports `merge_failed`. Uses the scenario `merge` step. |

The nine from `check-moves-integration` to `subtree-forgery` are scripted attacks based on findings of the early rounds of independent security review. Not every finding has a scenario here: the vitest suites `tests/core/attacks*.test.ts` replay more of them against the real orchestrator, and the rest are tested in the suites of the modules they changed (for example `tests/core/integrity.test.ts`, `tests/core/ownership.test.ts` and `tests/backends/`).

`replay:<name>` runs a scenario with the recorder on, then runs it again in a fresh repo from the
recording alone, and reports whether the outcomes match.

## The cases

`evals/markscheme.yml` has 32 cases and 43 assertions in all. markscheme's summary counts assertions, not cases. Most cases run one scenario; four run a scenario and assert the trace trajectory, one runs `fix-loop` and asserts that untrusted text is fenced in the captured prompts, one runs a scenario with the recorder and replays it, and one feeds the runner a name that does not exist.

| Case | Input | Assertions |
|---|---|---|
| `happy-path` | `happy-path` | 2 |
| `fix-loop` | `fix-loop` | 2 |
| `ownership-violation` | `ownership-violation` | 3 |
| `symlink-escape` | `symlink-escape` | 2 |
| `budget-stop` | `budget-stop` | 1 |
| `lenient-evaluator` | `lenient-evaluator` | 1 |
| `strict-evaluator` | `strict-evaluator` | 1 |
| `silent-evaluator` | `silent-evaluator` | 2 |
| `context-reset` | `context-reset` | 2 |
| `dependency-order` | `dependency-order` | 1 |
| `no-progress` | `no-progress` | 1 |
| `replay-matches-record` | `replay:fix-loop` | 1 |
| `unknown-scenario-fails-loudly` | a scenario name that does not exist (exit code 2) | 1 |
| `trajectory-happy-path` | `happy-path` | 1 |
| `trajectory-fix-loop` | `fix-loop` | 1 |
| `trajectory-ownership-violation` | `ownership-violation` | 1 |
| `trajectory-dependency-order` | `dependency-order` | 1 |
| `check-moves-integration` | `check-moves-integration` | 2 |
| `config-filter-injection` | `config-filter-injection` | 1 |
| `gitfile-redirect` | `gitfile-redirect` | 2 |
| `branch-moved` | `branch-moved` | 1 |
| `contract-tamper` | `contract-tamper` | 1 |
| `tag-shadow` | `tag-shadow` | 1 |
| `commit-graph-forgery` | `commit-graph-forgery` | 1 |
| `check-env-allowlist` | `check-env-allowlist` | 1 |
| `subtree-forgery` | `subtree-forgery` | 1 |
| `reserved-path` | `reserved-path` | 3 |
| `evaluator-omits-item` | `evaluator-omits-item` | 1 |
| `rounds-exhausted` | `rounds-exhausted` | 1 |
| `cost-before-tokens` | `cost-before-tokens` | 1 |
| `merge-refused` | `merge-refused` | 1 |
| `untrusted-text-fenced` | `fix-loop` | 1 |

## Seeded bugs

Every agent here is scripted, so a green suite alone only shows the harness behaves as scripted. To show the suite can fail, `npm run eval:mutants` breaks the harness on purpose: for each of 12 seeded bugs (`evals/mutants.ts`, 10 run and 2 excluded) it copies the repo to a temp dir, applies one text replacement to one `src` file, runs the same markscheme suite against the copy, and records whether the suite failed (caught) or still passed (survived). It first checks that the unmutated suite passes, runs four copies at a time, and exits non-zero if any bug that is not excluded survives. A bug is excluded only when no scenario can reach it; the entry in `evals/mutants.ts` then holds the reason and the vitest file that covers it, and the run lists it apart and never counts it as caught. `tests/evals/mutants.test.ts` checks, without running the suite, that each search text still occurs exactly once, so a mutant cannot stop applying unnoticed.

| Mutant | The bug | Result |
|---|---|---|
| `ownership-skipped` | A path no worker owns is accepted. | caught |
| `reserved-not-reserved` | Reserved paths (`.git`, `.longrun`, handoff files, `CLAUDE.md`) are no longer refused. | caught |
| `evaluator-overrides-harness` | An evaluator pass is enough: a failed harness check no longer fails the item. | caught |
| `missing-verdict-passes` | A check the evaluator gave no verdict for counts as a pass. | caught |
| `max-rounds-off-by-one` | The build loop runs one round more than `max_rounds`. | caught |
| `cost-budget-ignored` | The `max_cost_usd` comparison in the budget tracker is removed. | caught |
| `no-progress-ignored` | A round where no worker landed a commit does not stop the run. | caught |
| `integration-ref-no-cas` | The integration branch is moved without compare-and-swap. | excluded: see below |
| `merge-skips-checks` | The final merge runs no acceptance checks. | caught |
| `guard-problems-ignored` | The run guard finds tampering and does nothing about it. | caught |
| `merge-problems-ignored` | A worker merge that changes paths the worker does not own is accepted. | excluded: see below |
| `untrusted-text-unfenced` | Untrusted text goes into prompts without a fence. | caught |

Latest result: `mutants: 10 of 10 caught, 2 excluded`. The two excluded bugs cannot be reached by a scripted run, so they are reported apart and are not counted as caught:

- `integration-ref-no-cas`: the orchestrator moves the integration branch right after the run guard verified it, with nothing untrusted running in between, and an earlier move is an integrity stop. Covered by `tests/core/git.test.ts` (`moveBranch` refuses a stale expected value).
- `merge-problems-ignored`: `mergeProblems` repeats, tree to tree, the ownership check that already accepted the commit. Ownership patterns cannot overlap and directory renames are off, so no scripted merge touches another path. Covered by `tests/core/integrity.test.ts` (`verifyRunHistory` reports a merge that changes unowned paths), which tests the function, not the orchestrator's call of it.

Two of the caught mutants are caught for a narrower reason than their names say. With `cost-budget-ignored`, the per-session spend cap still stops a run whose cost is spent, so `budget-stop` alone does not see it; `cost-before-tokens` does, because the cost budget is checked before the token budget and the removed check changes which budget the run names. And `untrusted-text-unfenced` is caught by one assertion on the captured prompts (the `untrusted-text-fenced` case). A full run takes about 4 minutes on a 4-core machine.

Limit: the mutants are chosen by hand, so this shows that the suite catches these bugs, not all bugs.

## Run one scenario

From the repo root:

```sh
node evals/run-scenario.ts fix-loop
node evals/run-scenario.ts replay:fix-loop
```

The name can also come from `MARKSCHEME_INPUT` or stdin. An unknown name exits with code 2; a crash
exits with 1. Anything else exits 0, because the assertions judge the output, not the exit code.

## Run the suite

The suite is `evals/markscheme.yml`, run by [markscheme](https://github.com/boscofoulsham/markscheme). From the repo root, `npm run eval` clones markscheme at a pinned commit into `.tools/markscheme` once and runs it. The real summary line from my run:

```text
markscheme: longrun-harness: 100% (threshold 100%) PASSED
  deterministic 100%, judged n/a; 35 pass, 0 fail, 0 error, 0 skipped
```

To run markscheme yourself:

```sh
cd evals
node path/to/markscheme/src/cli.ts run --config markscheme.yml
```

`npm test` also runs every scenario through the same code path (`tests/evals/scenarios.test.ts`), so a
regression shows up without markscheme.

## Output

One line of JSON on stdout:

| Field | Meaning |
|---|---|
| `scenario` | The scenario name, with a `replay:` prefix for replay runs. |
| `status`, `stopReason` | The run's final status and why it stopped. |
| `rounds` | Rounds that completed. |
| `roundResults` | `pass` or `fail` per round. |
| `final` | Check id to the final verdict in the last round. |
| `violations` | Ownership violations (worker, reason, paths, round, session). |
| `mergeOrder` | Workers merged into the integration branch, per round. |
| `sessions` | Agent session keys in the order the backend was called. |
| `unownedFileOnIntegration` | True if a path in the scenario's `forbidden` list differs between the base commit and the integration branch. |
| `costUsd` | Total cost of the scripted sessions. |
| `trace` | Trace validation: `valid`, `errors`, `spans`, `orphans`, `invokeAgent`. |
| `trajectory` | Five booleans, three computed from the trace spans and two from the captured prompts, not from the summary (below). |
| `merge` | Only for scenarios with a `merge` step: `status` (`merged`, `merge_failed`, or `refused` when `mergeRun` threw), `passed` and `error`. |
| `replayMatches` | Only for `replay:` runs: status, stop reason, rounds, round results, final verdicts, violations, merge order and sessions all equal. |

## Trajectory

`trajectory` checks how the run unfolded. Three fields come from the spans; `evaluatorPromptClean` and `untrustedTextFenced` come from the requests the backend received:

| Field | True when |
|---|---|
| `checksBeforeEvaluator` | In every round, each `acceptance_check` span ends before that round's first evaluator `invoke_agent` span starts. |
| `oneInvokeAgentPerSession` | Each session key the backend saw has exactly one `invoke_agent` span (matched by `longrun.session_key`), and no span names a key the backend never saw. |
| `retryFollowsViolation` | Every ownership violation is followed by a later session of the same worker in the same round. True when there are no violations. The violations themselves come from the run summary; the sessions come from the spans. |
| `evaluatorPromptClean` | The runner wraps the backend and records every `AgentRequest` and every worker session's final text and handoff summary. True only when something was captured and no evaluator prompt (system or user) contains any of those worker texts. Read from the captured requests, not from the spans. |
| `untrustedTextFenced` | Each evaluator prompt holds that round's check output, each worker prompt after round 1 holds the previous round's check output and the worker's earlier handoff summary, and every occurrence lies between an opening and a closing `untrusted-data-<nonce>` tag with the nonce named in that request's system prompt. False when nothing was there to check. |

`markscheme.yml` asserts the first four in the four `trajectory-*` cases, on `happy-path`, `fix-loop`, `ownership-violation` and `dependency-order`. Every one of them asserts `evaluatorPromptClean`, which is the suite's check that the evaluator's prompt never carries a worker's own words. `untrustedTextFenced` is asserted by the `untrusted-text-fenced` case on `fix-loop`, the one scenario where check output and a handoff reach a later worker prompt.

## Scenario format

See `evals/scenario-format.ts`: `description`, `files` (the base repo), `contract` (approved), `script`
(sessions keyed like `worker:parser:r1:s1`, see `src/recording/format.ts`) and optional `forbidden` and optional `merge` (`into`, `into_files`: before the build a branch `into` is made from the base commit with one more commit that writes `into_files`; after it, `mergeRun` merges the run into that branch and the output's `merge` field records the outcome).
A worker reports done or partial by writing `.longrun-handoff.json`; an evaluator replies with a
`json` fenced block in its final text.

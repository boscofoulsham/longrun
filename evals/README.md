# longrun evals

longrun's own eval suite. It checks the harness's control logic: ownership enforcement, the fix loop,
budgets, evaluator handling, context resets, dependency order and replay.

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

`replay:<name>` runs a scenario with the recorder on, then runs it again in a fresh repo from the
recording alone, and reports whether the outcomes match.

## Run one scenario

From the repo root:

```sh
node evals/run-scenario.ts fix-loop
node evals/run-scenario.ts replay:fix-loop
```

The name can also come from `MARKSCHEME_INPUT` or stdin. An unknown name exits with code 2; a crash
exits with 1. Anything else exits 0, because the assertions judge the output, not the exit code.

## Run the suite

The suite is `evals/markscheme.yml`, run by [markscheme](https://github.com/boscofoulsham/markscheme):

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
| `trajectory` | Four booleans computed from the trace spans, not the summary (below). |
| `replayMatches` | Only for `replay:` runs: status, stop reason, rounds, round results, final verdicts, violations, merge order and sessions all equal. |

## Trajectory

`trajectory` checks how the run unfolded, from the spans:

| Field | True when |
|---|---|
| `checksBeforeEvaluator` | In every round, each `acceptance_check` span ends before that round's first evaluator `invoke_agent` span starts. |
| `oneInvokeAgentPerSession` | Each session key the backend saw has exactly one `invoke_agent` span (matched by `longrun.session_key`), and no span names a key the backend never saw. |
| `retryFollowsViolation` | Every ownership violation is followed by a later session of the same worker in the same round. True when there are no violations. The violations themselves come from the run summary; the sessions come from the spans. |
| `evaluatorNeverSeesWorkerKeys` | No attribute of an evaluator session's spans mentions a worker session key. |

`markscheme.yml` asserts these on `happy-path`, `fix-loop`, `ownership-violation` and `dependency-order`.

## Scenario format

See `evals/scenario-format.ts`: `description`, `files` (the base repo), `contract` (approved), `script`
(sessions keyed like `worker:parser:r1:s1`, see `src/recording/format.ts`) and optional `forbidden`.
A worker reports done or partial by writing `.longrun-handoff.json`; an evaluator replies with a
`json` fenced block in its final text.

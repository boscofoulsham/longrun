# longrun report: 20261209-193629-bd1a

> Note added after the run: this report predates two fixes. Its cost reads `$0.0000 (est.)`, but no cost was measured (the relay backend reports none; current reports say "unreported"), and its planner time reads `<1 ms`, but the planner sessions took one to three minutes. See [the proof run's README](../README.md).

- Goal: Build a Node built-ins-only CLI (node src/weekly.mjs <input.csv> [--week-start monday|sunday]) that turns a CSV of daily product metrics into a weekly Markdown summary, with node --test tests run by npm test.
- Status: merged
- Stop reason: all_checks_passed
- Duration: 3m 29s
- Total cost: $0.0000 (est.)
- Backend: relay
- Integration branch: longrun/20261209-193629-bd1a/integration (base 53928f9)

## Rounds

### Round 1: passed

| Check | Harness | Evaluator | Final |
| --- | --- | --- | --- |
| tests-present-and-pass | pass | pass | pass |
| sample-monday | pass | pass | pass |
| sunday-weeks | pass | pass | pass |
| empty-and-messy-input | pass | pass | pass |
| error-handling | pass | pass | pass |
| no-dependencies | pass | pass | pass |

_Harness: the harness ran the check itself. Evaluator: a separate agent's verdict. Final: pass only if both passed._

Evaluator: All six checks pass when run independently in the merged checkout, and the deliverables are really met: the CLI follows the specified layout, validation and exit-code rules, uses integer pence for revenue, avoids -0.0%, and the 18-test node:test suite is substantive (exact-output assertions and spawned-process error assertions), not trivial or skipped. No defects found.

Merge order: tool

## Cost by role

| Role | Sessions | Tokens in | Tokens out | Cache tokens | Cost | Time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| planner | 2 | 0 | 0 | 0 | $0.0000 (est.) | <1 ms |
| worker | 1 | 0 | 0 | 0 | $0.0000 (est.) | 2m 2s |
| evaluator | 1 | 0 | 0 | 0 | $0.0000 (est.) | 1m 24s |
| total | 4 | 0 | 0 | 0 | $0.0000 (est.) | 3m 26s |

## Timeline

- +128ms: worker:tool (worker), 2m 2s
- +2m 5s: evaluator (evaluator), 1m 24s

## Merge

Merged into longrun/20261209-193629-bd1a/result at a935f44: final checks passed.

| Check | Harness | Evaluator | Final |
| --- | --- | --- | --- |
| tests-present-and-pass | pass | n/a | pass |
| sample-monday | pass | n/a | pass |
| sunday-weeks | pass | n/a | pass |
| empty-and-messy-input | pass | n/a | pass |
| error-handling | pass | n/a | pass |
| no-dependencies | pass | n/a | pass |

_n/a in the evaluator column: the evaluator does not run at merge; the harness re-runs every check._

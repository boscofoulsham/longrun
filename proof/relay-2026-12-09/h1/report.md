# longrun report: 20261209-193629-d583

> Note added after the run: this report predates two fixes. Its cost reads `$0.0000 (est.)`, but no cost was measured (the relay backend reports none; current reports say "unreported"), and its planner time reads `<1 ms`, but the planner sessions took one to three minutes. See [the proof run's README](../README.md).

- Goal: Build a Node-built-ins-only CLI (node src/weekly.mjs <input.csv> [--week-start monday|sunday]) that turns a CSV of daily product metrics into a weekly Markdown summary on stdout, with node --test tests so that npm test passes.
- Status: merged
- Stop reason: all_checks_passed
- Duration: 6m 7s
- Total cost: $0.0000 (est.)
- Backend: relay
- Integration branch: longrun/20261209-193629-d583/integration (base caa5eec)

## Rounds

### Round 1: passed

| Check | Harness | Evaluator | Final |
| --- | --- | --- | --- |
| parser-tests | pass | pass | pass |
| summary-tests | pass | pass | pass |
| cli-tests-pass | pass | pass | pass |
| sample-run | pass | pass | pass |
| usage-error | pass | pass | pass |
| npm-test | pass | pass | pass |

_Harness: the harness ran the check itself. Evaluator: a separate agent's verdict. Final: pass only if both passed._

Evaluator: All six checks pass when I run them myself. I read the source and the tests as well, and each deliverable (parser, summary, cli, cli-tests) is really implemented as contracted. The tests are substantive and not trivial or skipped. I found no spec deviations: errors are single-line on stderr with exit code 2 and empty stdout, line numbers count blank lines, and rounding to zero never prints a signed 0.0%. The work is fit to ship.

Merge order: core, cli

## Cost by role

| Role | Sessions | Tokens in | Tokens out | Cache tokens | Cost | Time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| planner | 2 | 0 | 0 | 0 | $0.0000 (est.) | <1 ms |
| worker | 2 | 0 | 0 | 0 | $0.0000 (est.) | 4m 1s |
| evaluator | 1 | 0 | 0 | 0 | $0.0000 (est.) | 2m 2s |
| total | 5 | 0 | 0 | 0 | $0.0000 (est.) | 6m 4s |

## Timeline

- +88ms: worker:core (worker), 2m 32s
- +2m 33s: worker:cli (worker), 1m 29s
- +4m 5s: evaluator (evaluator), 2m 2s

## Merge

Merged into longrun/20261209-193629-d583/result at 146924a: final checks passed.

| Check | Harness | Evaluator | Final |
| --- | --- | --- | --- |
| parser-tests | pass | n/a | pass |
| summary-tests | pass | n/a | pass |
| cli-tests-pass | pass | n/a | pass |
| sample-run | pass | n/a | pass |
| usage-error | pass | n/a | pass |
| npm-test | pass | n/a | pass |

_n/a in the evaluator column: the evaluator does not run at merge; the harness re-runs every check._

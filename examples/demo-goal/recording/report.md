# longrun report: 20261209-125258-ed54

- Goal: Build a command-line tool that turns a CSV of daily product metrics into a weekly summary in Markdown, with tests.
- Status: merged
- Stop reason: all_checks_passed
- Duration: 2s
- Total cost: $0.0000 (est.)
- Backend: scripted
- Integration branch: longrun/20261209-125258-ed54/integration (base b685746)

**Scripted agents: no model was called in this run.**

## Rounds

### Round 1: passed

| Check | Harness | Evaluator | Final |
| --- | --- | --- | --- |
| parser-tests | pass | pass | pass |
| summary-tests | pass | pass | pass |
| cli-tests | pass | pass | pass |
| full-suite | pass | pass | pass |
| sample-markdown | pass | pass | pass |
| sunday-weeks | pass | pass | pass |
| missing-file-exit | pass | pass | pass |

_Harness: the harness ran the check itself. Evaluator: a separate agent's verdict. Final: pass only if both passed._

Evaluator: [scripted] All seven checks passed when the harness ran them; this summary is hand-written for the demo.

Merge order: parser, summary, cli

## Cost by role

| Role | Sessions | Tokens in | Tokens out | Cost | Time |
| --- | ---: | ---: | ---: | ---: | ---: |
| planner | 1 | 0 | 0 | $0.0000 (est.) | 0ms |
| worker | 3 | 0 | 0 | $0.0000 (est.) | 0ms |
| evaluator | 1 | 0 | 0 | $0.0000 (est.) | 0ms |
| total | 5 | 0 | 0 | $0.0000 (est.) | 0ms |

## Timeline

- +125ms: worker:parser (worker), 50ms
- +149ms: worker:summary (worker), 57ms
- +364ms: worker:cli (worker), 29ms
- +1s: evaluator (evaluator), 22ms

## Merge

Merged into longrun/20261209-125258-ed54/result at ee4059b: final checks passed.

| Check | Harness | Evaluator | Final |
| --- | --- | --- | --- |
| parser-tests | pass | n/a | pass |
| summary-tests | pass | n/a | pass |
| cli-tests | pass | n/a | pass |
| full-suite | pass | n/a | pass |
| sample-markdown | pass | n/a | pass |
| sunday-weeks | pass | n/a | pass |
| missing-file-exit | pass | n/a | pass |
_n/a in the evaluator column: the evaluator does not run at merge; the harness re-runs every check._

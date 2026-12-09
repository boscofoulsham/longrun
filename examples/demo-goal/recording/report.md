# longrun report: 20261209-122738-d5d3

- Goal: Build a command-line tool that turns a CSV of daily product metrics into a weekly summary in Markdown, with tests.
- Status: merged
- Stop reason: all_checks_passed
- Duration: 1s
- Total cost: $0.0000 (est.)
- Backend: scripted
- Integration branch: longrun/20261209-122738-d5d3/integration (base 4b99a8b)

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

Evaluator: All seven checks pass in my own run as well as the harness's. The diff touches only owned files and the three modules keep to the row shape in the briefs.

Merge order: parser, summary, cli

## Cost by role

| Role | Sessions | Tokens in | Tokens out | Cost | Time |
| --- | ---: | ---: | ---: | ---: | ---: |
| planner | 1 | 0 | 0 | $0.0000 (est.) | 0ms |
| worker | 3 | 0 | 0 | $0.0000 (est.) | 0ms |
| evaluator | 1 | 0 | 0 | $0.0000 (est.) | 0ms |
| total | 5 | 0 | 0 | $0.0000 (est.) | 0ms |

## Timeline

- +107ms: worker:parser (worker), 28ms
- +150ms: worker:summary (worker), 32ms
- +298ms: worker:cli (worker), 14ms
- +1s: evaluator (evaluator), 11ms

## Merge

Merged into longrun/20261209-122738-d5d3/result at 37261da: final checks passed.

| Check | Harness | Evaluator | Final |
| --- | --- | --- | --- |
| parser-tests | pass | n/a | pass |
| summary-tests | pass | n/a | pass |
| cli-tests | pass | n/a | pass |
| full-suite | pass | n/a | pass |
| sample-markdown | pass | n/a | pass |
| sunday-weeks | pass | n/a | pass |
| missing-file-exit | pass | n/a | pass |

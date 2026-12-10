# Demo goal: weekly metrics summary

The goal used by `longrun demo` and by the proof runs: build a command-line tool that turns a CSV of daily product metrics into a weekly Markdown summary, with tests. It is small enough to run for a few dollars and awkward enough to need a plan: a parser, the week arithmetic and a command line, with edge cases around week boundaries, blank lines and error messages.

| Path | What it is |
|---|---|
| `goal.md` | The goal as a user would write it, including the exact interface. This is all the agents are given. |
| `repo/` | The starting repository: `package.json`, a README, `samples/metrics.csv` (five weeks of data for a fictional product, Snoozly) and nothing else. No implementation. |
| `acceptance/` | Held-out acceptance tests. They run `node src/weekly.mjs` as a child process against their own fixture CSVs. They are not given to the agents: they are not in `repo/`, and the scripts copy them to a temporary directory outside the repo the agents work in. An agent with file and shell access could still find them on the same host, so this keeps them out of the agents' way rather than proving they cannot be read. |
| `scripted.yaml` | A hand-written session script for the scripted backend. Not model output. |
| `recording/` | The recording the no-key quick start replays (`longrun demo`). Its manifest says whether it is `scripted` or `live`. |

## Held-out acceptance

```sh
node scripts/acceptance.ts <repoDir>
# {"passed":28,"failed":0,"total":28}
```

The runner copies `acceptance/` to a temporary directory, points it at `<repoDir>` and runs `node --test`. It prints the counts and exits 0 whenever the tests ran, whether or not they passed. The tests check the output format exactly, the Sunday-start option, unsorted input, blank lines and CRLF, a single week, a week crossing a month or a year, and every error path with its exit code and line number. One test also checks that the repo has its own tests and that `node --test` passes there, because the goal asks for tests.

`tests/demo/acceptance.test.ts` proves the tests are fair: a reference implementation, which lives only in that test file, passes all of them, and deliberately broken variants fail the ones they should.

## The scripted recording

`recording/` is made by the real harness, with the agents replaced by `scripted.yaml`:

```sh
node scripts/make-demo-recording.ts
```

The planner, ownership checks, parallel worktrees, merge, acceptance checks, evaluator handling and final merge all run for real. Only the agent behaviour is hand-written: the contract the "planner" returns, the files each "worker" writes and the evaluator's replies. Its manifest says `"source": "scripted"`, it reports no cost, and nothing should present it as model output. The held-out acceptance result of that run is in `recording/run.json`.

## Live runs

`scripts/proof-run.ts` runs the full harness on this goal with a real model, several times, each from a fresh copy of `repo/`, and records each run. `scripts/solo-run.ts` runs the comparison: one agent session with a plain system prompt, no planner and no evaluator. Both finish by running the held-out acceptance tests, and both write JSON with the cost and duration the backend reported.

```sh
node scripts/proof-run.ts --runs 3 --backend cli --model claude-sonnet-5-5 --max-cost-usd 2.5 --out proof/
node scripts/solo-run.ts --runs 3 --backend cli --model claude-sonnet-5-5 --max-budget-usd 2.5 --out proof/
```

They refuse to start without `ANTHROPIC_API_KEY` or, for `--backend cli`, a working `claude` login. The GitHub Actions workflow `.github/workflows/proof-run.yml` runs both on a push to the `proof-run` branch and commits `proof/` back. Three runs on one small goal are an anecdote, not a benchmark, and are labelled that way wherever they are quoted.

To record a single live run as the demo recording instead:

```sh
node scripts/make-demo-recording.ts --backend cli --source live --out examples/demo-goal/recording
```

## One difference from the solo brief

The solo agent may run `node --test`, `npm test` and `node src/weekly.mjs`. The harness's workers can run the contract's check commands, which include running the tool, so the solo agent gets the same ability to try its own program.

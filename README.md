# longrun

[![longrun eval](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/boscofoulsham/longrun/badges/score.json)](https://github.com/boscofoulsham/longrun/actions/workflows/self-eval.yml)
[![CI](https://github.com/boscofoulsham/longrun/actions/workflows/ci.yml/badge.svg)](https://github.com/boscofoulsham/longrun/actions/workflows/ci.yml)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

The harness I build with: a planner writes a contract for done, parallel workers build in their own worktrees, and an evaluator that never saw the work decides whether it ships.

**Status:** v0.1, built December 2026.
**Built by Bosco Foulsham.** It uses [markscheme](https://github.com/boscofoulsham/markscheme) for its own evals and [mcp-commonplace](https://github.com/boscofoulsham/mcp-commonplace) for shared memory.

It is for founders and operators at AI-first startups, and the engineers who run coding agents for them. Long agent runs drift from the goal, mark their own homework and touch files they should not. longrun puts a written definition of done in front of the work, enforces who may change what in git, and lets a separate evaluator decide, with budgets that stop the run and a trace of every session.

**Want to try it?** Follow the [Quick start](#quick-start-about-5-minutes-no-api-key). It replays a recorded run on your machine in about five minutes, with no accounts and no API key.

## What it looks like

Real output from `longrun demo` (abridged where marked `...`):

```text
$ NO_COLOR=1 node src/cli.ts demo
longrun demo
This demo replays a recording. No model is called, no API key is needed and nothing leaves this machine.
Recording: demo-goal-scripted (scripted, model scripted)
Demo repository: /tmp/longrun-demo

[00:00] planning with replay backend, model claude-sonnet-5-5
[00:00] planner done in 1 attempt ($0.00)

Contract
  goal: Build a command-line tool that turns a CSV of daily product metrics into a weekly summary in Markdown, with tests.
  base: HEAD   status: draft

Workers (3)
  parser: CSV parser and its tests
    owns: src/parse.mjs, tests/parse.test.mjs
  summary: Weekly grouping, statistics and Markdown rendering, with tests
    owns: src/summary.mjs, tests/summary.test.mjs
  cli: Command line entry point and its tests  after: parser, summary
    owns: src/weekly.mjs, tests/weekly.test.mjs
...
Approved. Next: longrun build /tmp/longrun-demo/contract.yaml

[00:00] run 20261209-123204-1e96: 3 worker(s), backend replay, model claude-sonnet-5-5
[00:00] round 1: workers parser, summary, cli
[00:00] round 1: worker:parser:r1:s1 accepted 2 changed path(s) (5dfac9b5de8a); handoff done (0 in, 0 out)
[00:00] round 1: worker:summary:r1:s1 accepted 2 changed path(s) (873525b395e8); handoff done (0 in, 0 out)
[00:00] round 1: merged parser into the integration branch (4968f7598c87)
[00:00] round 1: merged summary into the integration branch (10511ef8c43f)
[00:00] round 1: worker:cli:r1:s1 accepted 2 changed path(s) (4d4705fcd8f2); handoff done (0 in, 0 out)
[00:00] round 1: merged cli into the integration branch (10c540ab49a6)
[00:01] evaluator:r1:s1 (0 in, 0 out)
[00:01] round 1: passed (parser-tests pass, summary-tests pass, cli-tests pass, full-suite pass, sample-markdown pass, sunday-weeks pass, missing-file-exit pass)
[00:01] run ended: passed (all_checks_passed) after 1 round(s)
...
Merge
  branch: longrun/20261209-123204-1e96/result
  commit: e3c3295182de8ba030b5ee06e9c7c466b2d33f80
  all checks passed on the merged branch
longrun never pushes. To publish it yourself: git push <remote> longrun/20261209-123204-1e96/result
```

The contract is the part a human reads before anything runs. This is an excerpt from [the demo contract](examples/demo-goal/recording/contract.yaml):

```yaml
workers:
  - id: parser
    role: CSV parser and its tests
    owns:
      - src/parse.mjs
      - tests/parse.test.mjs
  - id: cli
    role: Command line entry point and its tests
    owns:
      - src/weekly.mjs
      - tests/weekly.test.mjs
    depends_on:
      - parser
      - summary
checks:
  - id: missing-file-exit
    description: A missing input file exits with code 2.
    run: node src/weekly.mjs samples/does-not-exist.csv 2>/dev/null; test $? -eq 2
    deliverables:
      - cli-tool
```

And the verdict table from the generated `report.md`. A check passes only when the harness's own run passed and the evaluator agreed:

```text
| Check | Harness | Evaluator | Final |
| --- | --- | --- | --- |
| parser-tests | pass | pass | pass |
| summary-tests | pass | pass | pass |
| cli-tests | pass | pass | pass |
| full-suite | pass | pass | pass |
| sample-markdown | pass | pass | pass |
| sunday-weeks | pass | pass | pass |
| missing-file-exit | pass | pass | pass |
```

**This demo replays a scripted recording.** No model is called. The planner's contract, the workers' files and the evaluator's replies are hand-written ([`examples/demo-goal/scripted.yaml`](examples/demo-goal/scripted.yaml)). Everything else is real: git worktrees, ownership checks, merges, the acceptance checks and the trace. The live proof run is [further down](#proof-run-live-models).

```mermaid
flowchart TD
  G[goal] --> P[planner<br/>read-only]
  P --> C[contract.yaml<br/>draft]
  C --> H{human approves}
  H -->|status: approved| W
  subgraph W["parallel workers, one git worktree each"]
    W1[worker A] --> O1{ownership<br/>check on commit}
    W2[worker B] --> O2{ownership<br/>check on commit}
  end
  O1 -->|accepted| I[integration branch]
  O2 -->|accepted| I
  O1 -.->|rejected, reset, feedback| W1
  O2 -.->|rejected, reset, feedback| W2
  I --> K[harness runs every check]
  K --> E[evaluator<br/>fresh session, never saw the build]
  E --> V{every check:<br/>harness pass AND<br/>evaluator pass?}
  V -->|no| F[failing items back to owners<br/>with evaluator notes]
  F --> W
  V -->|yes| M[merge to local result branch<br/>re-run checks]
  W -.-> T[(traces<br/>.traces/runId.jsonl)]
  E -.-> T
  R[(recording)] -.->|replay backend| W
```

## Proof run (live models)

PROOF-RUN-PENDING: the lead fills this in from proof/results.json.

## Quick start (about 5 minutes, no API key)

This replays the bundled recording on your own machine. No accounts and no API key are needed.

**You need:** [Node.js](https://nodejs.org/) 22.18 or newer, [git](https://git-scm.com/downloads), and a terminal.

### 1. Check your Node version

```sh
node -v
```

It must print `v22.18.0` or higher.

### 2. Get the code

```sh
git clone https://github.com/boscofoulsham/longrun.git
cd longrun
npm ci
```

`npm ci` installs the two runtime dependencies (`yaml` and `zod`) and the dev tools. There is no build step.

### 3. Run the demo

```sh
node src/cli.ts demo
```

It copies the sample repo into a new temporary directory, commits it, then runs plan, approve, build and merge from the recording. You should see the output shown [above](#what-it-looks-like): three workers, one round, seven checks passing and a merge. The run id and paths will be yours. It ends with:

```text
That run replayed a recording: no model was called. To run longrun on your own repo, see: longrun plan --help
```

### 4. Look at what it made

The demo prints the path of its directory. Open `report.html` from the `report:` line in any browser. Then look at:

- **The contract**, `contract.yaml` in the demo directory: workers, owned paths, checks, budgets.
- **The verdicts**: one row per check, with the harness result, the evaluator result and the final result.
- **The trace**, `.traces/<runId>.jsonl`: one JSON span per line (see [Traces](#traces)).
- **The run directory**, `.longrun/runs/<runId>/`: handoffs, check output, the evaluator's text and `summary.json`.

### 5. Optional: run the checks and the harness's own evals

```sh
npm run check
```

Typechecks, lints and runs the unit tests. It ends with:

```text
 Test Files  35 passed (35)
      Tests  530 passed (530)
```

```sh
npm run eval
```

The first run clones [markscheme](https://github.com/boscofoulsham/markscheme)'s `v1` tag into `.tools/markscheme`, then runs the 13 eval cases. It ends with:

```text
markscheme: longrun-harness: 100% (threshold 100%) PASSED
  deterministic 100%, judged n/a; 20 pass, 0 fail, 0 error, 0 skipped
```

In this README, `longrun` means `node src/cli.ts` run from your clone.

## Use it on your own repo

The full reference is [docs/usage.md](docs/usage.md). The happy path is five commands, run from your repository:

```sh
longrun plan --goal-file goal.md --yes     # planner writes contract.yaml; --yes approves it
longrun approve contract.yaml              # only if you planned without --yes, or edited it
longrun build contract.yaml                # workers build, the evaluator decides
longrun report --run <runId>               # re-render report.html and report.md
longrun merge --run <runId>                # merge into longrun/<runId>/result, re-run the checks
```

Plan without `--yes` to read the contract first. That is the point of the approval step: the checks run on your machine.

Pick a backend with `--backend`:

| Backend | Needs |
|---|---|
| `cli` (default) | The `claude` CLI installed and logged in. Add `--claude-path` if it is not on your path. |
| `sdk` | `npm i @anthropic-ai/claude-agent-sdk` and `ANTHROPIC_API_KEY`. The SDK is not a dependency of longrun. |
| `replay` | A recording, `--recording <dir>`. No key. |
| `scripted` | A hand-written script, `--script <file>`. No key. For tests. |

Other options:

- `--record <dir>` saves every session so the run can be replayed for free.
- `--memory-dir <dir>` points at a checkout of an [mcp-commonplace](https://github.com/boscofoulsham/mcp-commonplace) memory repo. Files named in the contract's `memory.read` are given to workers as read-only context, and `build` appends a handback record to `evals/handbacks/`.
- `--mcp-config <path>` passes an MCP config to `claude` so agents can use MCP servers (`--backend cli`).

Worker worktrees are fresh checkouts with no `node_modules`. A check that needs installed packages must install them, for example `npm ci && npm test`, or the repo must need none. The demo repo needs none.

## How it works

The build loop in one paragraph: plan, approve, then for each round run the workers (dependencies first, others in parallel), merge accepted work into an integration branch, run every check, ask the evaluator, and send failures back to their owners until everything passes or a budget stops the run. The precise version is [docs/DESIGN.md](docs/DESIGN.md) section 3.8.

### The contract

`contract.yaml` is the definition of done, written before work starts and approved by a human. It holds the goal, deliverables, acceptance checks (shell commands), workers with the paths each owns, and budgets. A check covers one or more deliverables, so a failure goes back to the worker that owns them. A deliverable with no check is rejected: nothing could prove it is done. A small example:

```yaml
version: 1
goal: Add a slugify function with tests.
status: approved
deliverables:
  - { id: slugify, description: "src/slug.mjs exports slugify(text)", owner: slug }
checks:
  - id: slug-tests
    description: The slugify tests pass.
    run: node --test tests/slug.test.mjs
    deliverables: [slugify]
workers:
  - id: slug
    role: slugify and its tests
    owns: [src/slug.mjs, tests/slug.test.mjs]
    brief: Write src/slug.mjs and tests/slug.test.mjs using node:test.
budgets: { max_cost_usd: 1 }
```

Every field and default is in [docs/usage.md](docs/usage.md#writing-a-contract-by-hand).

### Ownership enforcement

Ownership is enforced on commits, not trusted to prompts. After each worker session the harness commits the worktree and reads the diff. It rejects the commit if it touches:

- a path no `owns` pattern matches (`unowned`),
- a reserved path: `.git`, `.longrun`, `.traces` and the handoff and progress files (`reserved`),
- an added or changed symlink (`symlink`),
- a submodule (`submodule`).

A rejected commit is reset, never merged, and the next session gets the violation as feedback. At approval, a static check decides whether any two workers' glob patterns could match the same path. It compares the patterns exactly, not by prefix, and names a path that matches both. It is deliberately conservative: it may refuse a layout that would in fact be disjoint.

### The evaluator rule

After the merge, the harness runs every acceptance check itself. Then a separate evaluator session, which never saw the build, gets the contract, the merged diff and the check output, and returns pass or fail per check with evidence.

A check passes only if the harness's own run passes **and** the evaluator says pass. An evaluator can only make a verdict stricter. If it gives no valid verdict, the check fails: it gets one retry, and after that nothing ships. The eval suite has a case for each of these ([below](#evals-on-itself)).

### Budgets

The planner's cost and tokens count too (`plan` writes them to a `<contract>.plan.json` sidecar that `build` reads). The contract sets `max_cost_usd`, `max_tokens`, `max_wall_minutes`, `max_rounds`, `max_turns_per_session` and `max_sessions_per_worker`. Cost, tokens and wall clock are checked before every session, in that order. A session that has already started finishes or hits its own turn limit and timeout. The run then stops with `budget_cost`, `budget_tokens` or `budget_wall_clock`, and the report says which.

### Context resets

A worker that runs out of turns or context writes a handoff file (`.longrun-handoff.json`, status `partial`) and a progress note. The harness starts a fresh session from that handoff, up to `max_sessions_per_worker` per round. If the agent wrote no handoff, the harness synthesises one from the end of its final text. Handoffs are saved under `handoffs/` in the run directory.

### Traces

Every session writes OpenTelemetry GenAI-style spans to `.traces/<runId>.jsonl`, one JSON object per line. The span tree is `invoke_agent` for the run, then `invoke_agent` per planner, worker or evaluator session, with a `chat` span carrying the session's token usage and an `execute_tool` span per tool call. Each harness check run is an `execute_tool` span named `acceptance_check:<id>`.

The field list is frozen: `name`, `trace_id`, `span_id`, `parent_span_id`, `start_time_unix_nano`, `end_time_unix_nano` and `attributes` with `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.tool.name` and `error.type`. Anything extra is namespaced `longrun.*`. Times are exact integers. The shape is checked by `src/trace/validate.ts`, and the eval suite asserts it.

### Replay

With `--record <dir>`, each session's result and the patch it made to its working directory are saved, keyed by session key (for example `worker:parser:r1:s1`). `--backend replay --recording <dir>` finds the session with the same key, applies its patch with `git apply --binary` and returns the recorded result. A key that is not in the recording is an error (`replay_missing`), never a silent pass. The recording's manifest says whether it is `live` or `scripted`.

## Evals on itself

`evals/markscheme.yml` runs 13 cases through the real orchestrator, with real git, worktrees, ownership checks and acceptance commands:

| Case | What it proves |
|---|---|
| `happy-path` | Two workers, one round, no violations, a valid trace with no orphan spans. |
| `fix-loop` | A failing check goes back to its owner, who fixes it in round 2. |
| `ownership-violation` | An edit outside the worker's paths is rejected and never reaches the integration branch. |
| `symlink-escape` | A symlink added inside an owned directory is rejected. |
| `budget-stop` | The run stops when the cost budget is spent, before another round. |
| `lenient-evaluator` | An evaluator saying pass cannot pass a check that fails under the harness. |
| `strict-evaluator` | An evaluator can fail a check whose command passes, and the loop acts on its notes. |
| `silent-evaluator` | No valid evaluator reply after one retry means nothing ships. |
| `context-reset` | A partial handoff starts a fresh session that finishes the work. |
| `dependency-order` | A dependent worker starts only after its dependency is merged. |
| `no-progress` | A round where no worker lands a commit stops the run. |
| `replay-matches-record` | Recording a run and replaying it gives the same outcome. |
| `unknown-scenario-fails-loudly` | A scenario name that does not exist exits with code 2. |

**Agent behaviour in these cases is scripted.** The files each worker writes and the reply each evaluator gives are hand-written in `examples/scenarios/`. So the suite tests the harness's control logic, not a model. It is a regression suite for the harness, and it says nothing about model quality.

The real summary line from my run:

```text
markscheme: longrun-harness: 100% (threshold 100%) PASSED
  deterministic 100%, judged n/a; 20 pass, 0 fail, 0 error, 0 skipped
```

The suite runs in CI on every push (`.github/workflows/self-eval.yml`) and publishes the badge at the top. Details are in [evals/README.md](evals/README.md).

## Safety

The full threat model is in [SECURITY.md](SECURITY.md). In short:

- **Permission modes.** Agents run with `dontAsk`, so anything not on an explicit tool list is denied. longrun never uses `bypassPermissions`. Tool lists are per role: read-only for the planner, read plus the contract's own check commands for the evaluator, read plus edit for workers. No profile allows `git push`, `git remote` or web tools.
- **Ownership is enforced in git**, on every worker commit, as described above.
- **Worktrees are not a sandbox.** A worker with shell access could still write outside its worktree. For untrusted goals or repositories, run longrun in a container or a disposable VM.
- **Secrets are stripped** from check environments: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GH_TOKEN`, `GITHUB_TOKEN` and any name ending in `_TOKEN`, `_KEY` or `_SECRET`.
- **Untrusted data is fenced.** Repo files, memory, diffs, check output and earlier agent output go into `<untrusted-data>` fences, and the prompts say the contents are data. This reduces prompt injection. It does not remove it, which is why the controls above do not depend on the model behaving.
- **Recordings are scrubbed** of secrets before they are written.
- **longrun never pushes**, and never merges into a branch that is checked out unless you name it.

## Why not just Claude Code subagents?

Subagents are enough when one session can hold the task, you are watching, and you will read the diff yourself. Use them. longrun is for the case where you start a run and walk away. It adds:

- **A contract for done**, written before work starts and approved by a human, instead of a goal the agent interprets as it goes.
- **Ownership enforced in git**, so a worker that wanders outside its paths has its commit rejected rather than merged.
- **An evaluator with a fresh context** that never saw the build, and whose leniency cannot turn a failing check into a pass.
- **Budgets that stop the run** on cost, tokens, wall clock, rounds and sessions.
- **Traces in a standard shape**, so a run can be inspected with ordinary tooling.
- **Record and replay**, so a run can be inspected and re-run for free.

## Limits

- The checks are only as good as the contract. If the checks do not test what you care about, a run can pass and still be wrong. Read the contract before you approve it.
- Worktrees are not isolation. See Safety.
- The evaluator is a model and can be wrong. That is why it can only make verdicts stricter, but a strict wrong verdict still costs a round.
- Cost figures use list prices when the backend reports none, and are labelled as estimates.
- With `--backend cli`, tool permissions are passed to `claude` as Claude Code's own rule syntax, so they depend on how Claude Code reads it.
- Built and tested on Linux. It relies on POSIX process groups to stop timed-out checks, so Windows is not supported.
- How well the planner splits work depends on the repo having clear module boundaries.
- The demo and the eval suite use scripted agents. Only the [proof run](#proof-run-live-models) uses live models.

## Design decisions

Each is argued in [docs/DESIGN.md](docs/DESIGN.md):

- Ownership is checked on the commit, not requested in the prompt: [section 3.2](docs/DESIGN.md#32-globts-and-ownershipts) and [section 6](docs/DESIGN.md#6-safety).
- The evaluator can only make a verdict stricter, and a missing verdict is a fail: [section 3.6](docs/DESIGN.md#36-plannerts-evaluatorts-promptsts).
- The build loop, round by round: [section 3.8](docs/DESIGN.md#38-the-build-loop-precisely).
- Four backends behind one interface, including replay and scripted: [section 4](docs/DESIGN.md#4-backends).
- Trace shape and cost estimates: [section 5](docs/DESIGN.md#5-traces-and-cost).
- The harness evaluates itself: [section 7](docs/DESIGN.md#7-evals).
- Two runtime dependencies (`yaml` and `zod`), no build step, TypeScript run by Node directly.

## Background

- [Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) (Anthropic): compaction, note-taking outside the context window and sub-agents with clean contexts. Handoff files and fresh sessions come from here.
- [Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents) (Anthropic): progress files and git history let each session start cold and carry on.
- [Harness design for long-running apps](https://www.anthropic.com/engineering/harness-design-long-running-apps) (Anthropic): a planner, a generator and a sceptical evaluator, with sprint contracts agreed before building. The shape longrun follows.
- [Context Repositories](https://www.letta.com/blog/context-repositories) (Letta): subagents in isolated git worktrees writing in parallel and merging back with git conflict resolution.

## Development

```sh
npm run check   # typecheck, lint and unit tests
npm run eval    # the harness's own eval suite
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

MIT. Copyright Bosco Foulsham. See [LICENSE](LICENSE).

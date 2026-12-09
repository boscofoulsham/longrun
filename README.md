# longrun

[![longrun eval](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/boscofoulsham/longrun/badges/score.json)](https://github.com/boscofoulsham/longrun/actions/workflows/self-eval.yml)
[![CI](https://github.com/boscofoulsham/longrun/actions/workflows/ci.yml/badge.svg)](https://github.com/boscofoulsham/longrun/actions/workflows/ci.yml)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

My way of building with agents, as a tool: a planner writes a contract for done, parallel workers build in their own worktrees, and an evaluator that never saw the work decides whether it ships.

**Status:** v0.1, built December 2026. The package is private: run it from a clone, not from npm.
**Built by Bosco Foulsham.** It uses [markscheme](https://github.com/boscofoulsham/markscheme) for its own evals and [mcp-commonplace](https://github.com/boscofoulsham/mcp-commonplace) for shared memory.

It is for founders and operators at AI-first startups, and the engineers who run coding agents for them. Long agent runs drift from the goal, mark their own homework and touch files they should not. longrun puts a written definition of done in front of the work, enforces who may change what in git, and lets a separate evaluator decide, with budgets that stop the run, spend caps on every session and a trace of each one.

**Want to try it?** Follow the [Quick start](#quick-start). The demo replays a recorded run on your machine in a few seconds, with no accounts and no API key.

## What it looks like

Real output from `longrun demo`. Lines I left out are marked `...`. The temporary directory is shortened to `/tmp/longrun-demo`:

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
Draft written to /tmp/longrun-demo/contract.yaml
[00:00] running every check on the base commit (HEAD) before approval
Baseline: every check fails on the base commit, as it should before any work.
Approved. Next: longrun build /tmp/longrun-demo/contract.yaml

[00:00] run 20261209-145331-7078: 3 worker(s), backend replay, model claude-sonnet-5-5
[00:00] run 20261209-145331-7078 started from 315b62e6d40f with 3 worker(s), backend replay; worktrees in /tmp/longrun-20261209-145331-7078-a4KY7b
[00:00] round 1: workers parser, summary, cli
[00:01] round 1: worker:parser:r1:s1 accepted 2 changed path(s) (8c109bf0fc89); handoff done (0 in, 0 out)
[00:01] round 1: worker:summary:r1:s1 accepted 2 changed path(s) (2dd301ed2e23); handoff done (0 in, 0 out)
[00:01] round 1: merged parser (8c109bf0fc89) into the integration branch (8a89a2e5c192)
[00:01] round 1: merged summary (2dd301ed2e23) into the integration branch (aa5d3f5148a6)
[00:01] round 1: worker:cli:r1:s1 accepted 2 changed path(s) (c30f2f6b24bb); handoff done (0 in, 0 out)
[00:01] round 1: merged cli (c30f2f6b24bb) into the integration branch (7fd9581bc5d9)
[00:02] round 1: checks parser-tests pass, summary-tests pass, cli-tests pass, full-suite pass, sample-markdown pass, sunday-weeks pass, missing-file-exit pass
[00:02] evaluator:r1:s1 (0 in, 0 out)
[00:02] round 1: passed (parser-tests pass, summary-tests pass, cli-tests pass, full-suite pass, sample-markdown pass, sunday-weeks pass, missing-file-exit pass)
[00:02] run ended: passed (all_checks_passed) after 1 round(s)

Result
  run:      20261209-145331-7078
  status:   passed (all_checks_passed)
  rounds:   1
  cost:     $0.00 (0 in, 0 out)
  duration: 2s
  branch:   longrun/20261209-145331-7078/integration
...
  trace:    /tmp/longrun-demo/.traces/20261209-145331-7078.jsonl
  report:   /tmp/longrun-demo/.longrun/runs/20261209-145331-7078/report.html

Merge
  branch: longrun/20261209-145331-7078/result
  commit: 305b0cd3b630fcfe4189f6fe6030377490a6c555
  final checks on the merged result:
    pass  parser-tests
    pass  summary-tests
    pass  cli-tests
    pass  full-suite
    pass  sample-markdown
    pass  sunday-weeks
    pass  missing-file-exit
  all checks passed on the merged branch
longrun never pushes. To publish it yourself: git push <remote> 305b0cd3b630fcfe4189f6fe6030377490a6c555:refs/heads/longrun/20261209-145331-7078/result
...
That run replayed a recording: no model was called. To run longrun on your own repo, from this clone:
node src/cli.ts plan --help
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

And the verdict table and legend from the generated `report.md`. A check passes only when the harness's own run passed and the evaluator agreed:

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

_Harness: the harness ran the check itself. Evaluator: a separate agent's verdict. Final: pass only if both passed._
```

**This demo replays a scripted recording.** No model is called. The planner's contract, the workers' files and the evaluator's replies are hand-written ([`examples/demo-goal/scripted.yaml`](examples/demo-goal/scripted.yaml)). The report says so too: `Replayed from a recording: no model was called in this run.` Everything else is real: git worktrees, ownership checks, merges, the acceptance checks and the trace. The live proof run is [further down](#proof-run-live-models).

```mermaid
flowchart TD
  G[goal] --> P[planner<br/>read-only]
  P --> C[contract.yaml<br/>draft]
  C --> B[harness runs every check<br/>on the base commit]
  B --> H{human approves}
  H -->|status: approved| W
  subgraph W["parallel workers, one git worktree each"]
    W1[worker A] --> O1{ownership<br/>check on commit}
    W2[worker B] --> O2{ownership<br/>check on commit}
  end
  O1 -->|accepted| I[integration branch<br/>merged by verified SHA]
  O2 -->|accepted| I
  O1 -.->|rejected, reset, feedback| W1
  O2 -.->|rejected, reset, feedback| W2
  I --> K[harness runs every check<br/>one fresh checkout each]
  K --> E[evaluator<br/>fresh session, never saw the build]
  E --> V{every check:<br/>harness pass AND<br/>evaluator pass?}
  V -->|no| F[failing items back to owners<br/>with evaluator notes]
  F --> W
  V -->|yes| M[merge to local result branch<br/>re-verify history, re-run checks]
  W -.-> T[(traces<br/>.traces/runId.jsonl)]
  E -.-> T
  R[(recording)] -.->|replay backend| W
```

## Proof run (live models)

The proof run is not finished, so there are no results here yet. It is meant to answer one question: does the harness do better than a single agent on the same goal? It makes 3 live harness runs and 3 solo runs (one agent, no planner, no evaluator) on the [demo goal](examples/demo-goal/goal.md) with real model calls. Both arms get the same $2.50 budget per run. Each result is judged by the same 28 held-out acceptance tests, which are not given to the agents (they sit outside the agents' repo, though code on the same host could still find them). GitHub Actions runs it from [`.github/workflows/proof-run.yml`](.github/workflows/proof-run.yml). Until its numbers are published here, nothing in this README is a claim about live-model quality.

## Quick start

In this README, `longrun` means `node src/cli.ts`, run from your clone of this repository.

Steps 1 to 4 take a few minutes, and the demo itself takes a few seconds. Step 5 is optional and adds about two more minutes. No accounts and no API key are needed.

**You need:** [Node.js](https://nodejs.org/) 22.18 or newer, [git](https://git-scm.com/downloads), and a terminal.

### 1. Check your Node version

`node -v` must print `v22.18.0` or higher.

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

It copies the sample repo into a new temporary directory, commits it, then runs plan, approve, build and merge from the recording. It took about five seconds on my machine. You should see the output shown [above](#what-it-looks-like): three workers, one round, seven checks passing and a merge. The run id, commit ids and paths will be yours. The last lines are:

```text
That run replayed a recording: no model was called. To run longrun on your own repo, from this clone:
node src/cli.ts plan --help
```

### 4. Look at what it made

The demo directory is the `Demo repository:` path printed at the top of the output. Go there:

```sh
cd <the Demo repository path>
```

- Open `.longrun/runs/<runId>/report.html` in a browser, or read `report.md` beside it. Both hold the verdict table, the cost by role, the timeline and the merge result.
- **The contract**, `contract.yaml` in the demo directory: workers, owned paths, checks, budgets.
- **The run trace**, `.traces/<runId>.jsonl`: one JSON span per line for the build and merge (see [Traces](#traces)).
- **The run directory**, `.longrun/runs/<runId>/`: handoffs, check output, the evaluator's text and `summary.json`.

The demo directory is a normal git repository in your temporary directory. You can delete it afterwards: nothing else refers to it.

### 5. Optional: run the checks and the harness's own evals

```sh
npm run check
```

Typechecks, lints and runs the unit tests. It took about two minutes here. The last lines include:

```text
 Test Files  42 passed (42)
      Tests  744 passed (744)
   Start at  14:53:47
   Duration  111.21s (tests 97%, import 2%, transform 1%)
```

```sh
npm run eval
```

This needs network access once: the first run clones [markscheme](https://github.com/boscofoulsham/markscheme) at a pinned commit into `.tools/markscheme`. The suite then runs 25 cases and took about sixteen seconds, clone included. The last lines include:

```text
markscheme: longrun-harness: 100% (threshold 100%) PASSED
  deterministic 100%, judged n/a; 34 pass, 0 fail, 0 error, 0 skipped
```

The count is individual assertions, not cases. The 25 cases hold 34 assertions between them, so the summary says 34 pass.

## Use it on your own repo

**The default backend needs the `claude` CLI installed and logged in.** With no Claude account and no API key, only the demo and the evals run. The other backends are in the table below.

The package is not published to npm, because Node does not run TypeScript from `node_modules`. So you run longrun from your clone. Either of these works:

```sh
# from your clone, pointing at the repository you want to change
cd /path/to/longrun
node src/cli.ts plan --repo /path/to/your/repo --goal-file /path/to/your/repo/goal.md

# or define an alias once, then work from your repository
alias longrun='node /path/to/longrun/src/cli.ts'
cd /path/to/your/repo
longrun plan --goal-file goal.md
```

The rest of this section writes `longrun` for either form. The full reference is [docs/usage.md](docs/usage.md).

A goal is plain text, one or two sentences. A goal file looks like this:

```text
Add a slugify function to src/slug.mjs that lowercases text, strips accents and
joins words with single hyphens. Cover it with tests that run under `node --test`.
```

For a short goal, pass it inline instead: `--goal "<text>"`. Give exactly one of `--goal` and `--goal-file`.

The happy path is five commands, run from your repository:

```sh
longrun plan --goal-file goal.md --yes     # planner writes contract.yaml; --yes approves it
longrun approve contract.yaml              # only if you planned without --yes, or edited it
longrun build contract.yaml                # workers build, the evaluator decides
longrun report --run <runId>               # re-render report.html and report.md
longrun merge --run <runId>                # merge into longrun/<runId>/result, re-run the checks
```

Plan without `--yes` to read the contract first. That is the point of the approval step: the checks run on your machine. Before approving, `plan` and `approve` also run every check once on the untouched base commit, in a throwaway worktree, and warn about any check that already passes there, because such a check cannot show the goal is done. `--strict` refuses approval when that happens. `--skip-baseline` skips the run (use it when the checks are slow or need services).

Pick a backend with `--backend`:

| Backend | Needs |
|---|---|
| `cli` (default) | The `claude` CLI installed and logged in. Add `--claude-path` if it is not on your path. |
| `sdk` | `npm i @anthropic-ai/claude-agent-sdk` and `ANTHROPIC_API_KEY`. The SDK is not a dependency of longrun. |
| `replay` | A recording, `--recording <dir>`. No key. |
| `scripted` | A hand-written script, `--script <file>`. No key. For tests. |

Other options:

- `--max-cost-usd <usd>` (on `plan`) caps what planning may spend: each planner session gets what is left of it. The default is 1.
- `--record <dir>` saves every session so the run can be replayed for free.
- `--memory-dir <dir>` points at a checkout of an [mcp-commonplace](https://github.com/boscofoulsham/mcp-commonplace) memory repo. Files named in the contract's `memory.read` are given to workers as read-only context, and `build` appends a handback record to `evals/handbacks/`.
- `--mcp-config <path>` passes an MCP config to `claude` so agents can use MCP servers (`--backend cli`).

Worker worktrees are fresh checkouts with no `node_modules`. A check that needs installed packages must install them, for example `npm ci && npm test`, or the repo must need none. The demo repo needs none.

## How it works

The build loop in one paragraph: plan, approve, then for each round run the workers (dependencies first, others in parallel), merge accepted work into an integration branch, run every check, ask the evaluator, and send failures back to their owners until everything passes or a budget stops the run. The precise version is [docs/DESIGN.md](docs/DESIGN.md) section 3.8.

### The contract

`contract.yaml` is the definition of done, written before work starts and approved by a human. It holds the goal, deliverables, acceptance checks (shell commands), workers with the paths each owns, and budgets. A check covers one or more deliverables, so a failure goes back to the worker that owns them. A deliverable with no check is rejected: nothing could prove it is done. A complete small example is in [docs/usage.md](docs/usage.md#a-complete-example). Every field and default is in [docs/usage.md](docs/usage.md#writing-a-contract-by-hand).

### Ownership enforcement

Ownership is enforced in git, not trusted to prompts. After each worker session the harness takes the worktree's content as a tree and compares it with the session's start, tree to tree. It rejects the session if it touches:

- a path no `owns` pattern matches (`unowned`),
- a reserved path: `.git`, `.longrun`, `.traces` and the handoff and progress files (`reserved`),
- an added or changed symlink (`symlink`),
- a submodule (`submodule`).

A rejected session is reset, never merged, and the next session gets the violation as feedback. An accepted session becomes a commit the harness makes itself: one parent, the verified tree, on top of the session's start. Whatever commits the worker made, and their history, are discarded, so a worker controls file contents and nothing else. At approval, a static check decides whether any two workers' glob patterns could match the same path. It compares the patterns exactly, not by prefix, and names a path that matches both. It is deliberately conservative: it may refuse a layout that would in fact be disjoint.

### The integrity guard

Worker sessions, checks and evaluator sessions all run code longrun did not write. After each one, a run guard compares what it recorded with what git and the disk now say:

- the branch tips the harness set and the base commit;
- every ref: a new or moved tag, a new ref that shares a name with the run's branches (so git could resolve it before the branch) or any change to `refs/replace` stops the run;
- the files that steer the harness's git: shared and worktree config, attributes, hooks, grafts, `shallow`, `alternates`, the commit-graph and multi-pack-index files, and the effective config;
- the SHA-256 of two files, the frozen `contract.yaml` and `summary.json` as the harness last wrote it. Other run files (handoffs, check output, `progress.md`) are not hashed.

Any difference stops the run with stop reason `integrity`, moved branches are put back and the summary records what changed. Accepted work is merged by its commit SHA, never by branch name, with the merge base pinned to the commit the worker started from, and each merge is checked tree to tree before the integration branch moves (by compare-and-swap). The harness's own git ignores git's commit-graph and multi-pack-index caches and reads every commit from its hash-checked object. `merge` and `evaluate` re-verify the whole integration history from git before they act. Details are in [docs/DESIGN.md](docs/DESIGN.md) sections 3.1, 3.4, 3.7 and 6.

### The evaluator rule

After the merge, the harness runs every acceptance check itself, each in its own fresh detached checkout of the integration commit, so one check cannot leave files for the next. Then a separate evaluator session, which never saw the build, gets the contract, the merged diff and the check output, and returns pass or fail per check with evidence.

A check passes only if the harness's own run passes **and** the evaluator says pass. An evaluator can only make a verdict stricter. If it gives no valid verdict, the check fails: it gets one retry, and after that nothing ships. The eval suite has a case for each of these ([below](#evals-on-itself)).

### Budgets

The planner's cost and tokens count too (`plan` writes them to a `<contract>.plan.json` sidecar that `build` reads). The contract sets `max_cost_usd`, `max_tokens`, `max_wall_minutes`, `max_rounds`, `max_turns_per_session` and `max_sessions_per_worker`. Tokens are input, output and cache tokens together, because with Claude Code most input is cache reads.

The run budget is checked before each session, in the order cost, tokens, wall clock. Each session is also capped: its spend limit is the remaining cost budget divided by the sessions that can run at once (the workers of a level, bounded by `--parallel`; the evaluator runs alone). The cap goes to Claude Code as `--max-budget-usd` with the `cli` backend and as `maxBudgetUsd` with the `sdk` backend. So a run can overshoot its budget by at most the caps of the sessions already running when it ran out, and only where the backend enforces the cap. When the budget is spent the run stops with `budget_cost`, `budget_tokens` or `budget_wall_clock`, and the report says which. A session already running finishes or hits its own turn limit and timeout.

Ctrl-C (SIGINT) or SIGTERM stops a run cleanly: no new session or check starts, running ones are aborted, worktrees are removed and the run ends `failed` with stop reason `interrupted`. A second signal exits at once.

### Context resets and replay

A worker whose handoff says `partial`, or whose session ends early, gets a fresh session started from its handoff. With `--record <dir>` every session is saved, and `--backend replay` re-runs it for free; a session missing from the recording is an error, never a silent pass. Both are described in [docs/usage.md](docs/usage.md#context-resets) and [docs/usage.md](docs/usage.md#recording-and-replaying).

### Merge

`longrun merge` verifies the integration history from git and the contract hash, creates the result branch from the base commit, merges the integration commit into it with the merge base pinned to the base commit, and re-runs every check in a fresh checkout. The run's status becomes `merged` when they all pass and `merge_failed` when one fails. In both cases the result branch stays for inspection. longrun refuses to merge into any branch that is checked out in any worktree, the main one included, and tells you how to merge by hand. The commands it prints use full verified shas, never a short branch name that a tag could shadow. It never pushes.

### Traces

Every session writes spans to `.traces/<runId>.jsonl` as JSON lines: one span per line, using the span and attribute names from OpenTelemetry's GenAI semantic conventions (operation names `invoke_agent`, `chat` and `execute_tool`, and `gen_ai.*` attributes). It is not the OTLP wire format, and markscheme reads this shape. The planning step writes its own file, `.traces/plan-<id>.jsonl`. The span tree is `invoke_agent` for the run, then `invoke_agent` per planner, worker or evaluator session, with a `chat` span carrying the session's token usage (cache tokens included, as `longrun.*` attributes) and an `execute_tool` span per tool call. Each harness check run is a span named `execute_tool` whose `gen_ai.tool.name` is `acceptance_check:<id>`.

## Evals on itself

`evals/markscheme.yml` runs 25 cases through the real orchestrator, with real git, worktrees, ownership checks and acceptance commands:

The cases, in groups (every case is listed in [evals/README.md](evals/README.md)):

- **Control loop:** `happy-path`, `fix-loop`, `budget-stop`, `context-reset`, `dependency-order`, `no-progress`.
- **Ownership:** `ownership-violation`, `symlink-escape`.
- **Evaluator:** `lenient-evaluator` cannot pass a check that fails under the harness, `strict-evaluator` can fail one that passes, `silent-evaluator` means nothing ships.
- **Replay and failure modes:** `replay-matches-record`, `unknown-scenario-fails-loudly`.
- **Trajectory:** four cases computed from the trace spans, not the summary.
- **Attacks, eight scripted scenarios:** `check-moves-integration`, `config-filter-injection`, `gitfile-redirect`, `branch-moved`, `contract-tamper`, `tag-shadow`, `commit-graph-forgery` and `check-env-allowlist`. Each is an attack that one of the two independent security reviews found.

**Every agent in these cases is scripted.** The files each worker writes and the reply each evaluator gives are hand-written in `examples/scenarios/`. So the suite tests the harness's control logic, not a model. It is a regression suite for the harness, and it says nothing about model quality.

The real summary line from my run (34 assertions across the 25 cases):

```text
markscheme: longrun-harness: 100% (threshold 100%) PASSED
  deterministic 100%, judged n/a; 34 pass, 0 fail, 0 error, 0 skipped
```

The suite runs in CI on every push (`.github/workflows/self-eval.yml`) and publishes the badge at the top. Details are in [evals/README.md](evals/README.md).

## Safety

The full threat model is in [SECURITY.md](SECURITY.md). Here is the short version, in two halves.

### What longrun guarantees

It verifies the integrity of what it merges, and it fails closed: when a check below does not hold, the run stops with `integrity` and nothing is merged.

- **Ownership, on every worker session.** Unowned paths, reserved paths, symlinks and submodules are rejected in git, not in the prompt. Each accepted session becomes a single-parent commit the harness makes; the worker's own commits are discarded, and `merge` refuses a worker commit the harness did not make.
- **Merges by verified SHA, with pinned bases.** Accepted work is merged by commit id, the merge base is pinned, each merge is checked against the pinned result, and the integration branch moves only by compare-and-swap. Ownership and history checks diff verified trees, not commits.
- **An integrity check after every untrusted step.** After each worker, check and evaluator session it compares branch tips, the base commit, a snapshot of every ref (a new tag, or a ref that shadows the run's branch names, stops the run), `refs/replace`, git config, attributes, hooks, the commit-graph files, and the SHA-256 of `contract.yaml` and `summary.json` against what it recorded. Moved branches are put back. The harness's git runs with the commit-graph and multi-pack-index off.
- **Each check in a fresh detached checkout** of a pinned commit, in a temporary work directory outside the repository. Run state stays out of reach of a relative path.
- **Merge re-verifies from git.** `merge` and `evaluate` check the whole integration history and the contract hash before acting. A run that stopped on an integrity failure is never merged, even with `--force`.
- **Merge refuses any branch checked out in any worktree.** The default target is `longrun/<runId>/result`. longrun never pushes.
- **A fixed environment for agents.** The `claude` process and everything it runs see only an allowlist: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `LANG`, `LC_*`, `TMPDIR`, `TZ`, the proxy and CA settings (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`) and the Anthropic credentials (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CONFIG_DIR`, the `CLAUDE_CODE_USE_*` flags). AWS, Google Cloud and Foundry variables pass only when the matching flag is set. `GH_TOKEN`, `GITHUB_TOKEN`, `OPENAI_API_KEY` and everything else are dropped, and `ANTHROPIC_BASE_URL` is dropped unless you pass it explicitly. The Anthropic credential is visible to the agent, so use a key with a spend limit.
- **Checks get an allowlisted environment too**, not the parent's. The contract can name extra variables with `check_env`. Those reach worker code, so name only what the checks need.
- **Check output is scrubbed** for secret shapes before it is written to run files or put in a prompt.
- **Recordings and traces are scrubbed.** These shapes become `[redacted]`: `sk-ant-...`, `sk-proj-...`, `sk-` followed by 20 or more characters, `ghp_`, `gho_`, `ghu_`, `ghs_` and `ghr_` tokens, `github_pat_...`, AWS `AKIA` and `ASIA` key ids, `aws_secret_access_key = ...` and `Bearer <token>`. A recorded patch that contains any of them is refused, not scrubbed. They are patterns, not a guarantee.
- **Untrusted data is fenced** with a random per-prompt nonce in the tag (`<untrusted-data-7f3a9c ...>`), and text inside is normalised so lookalike tags are escaped. This covers text longrun embeds in prompts. Files and command output an agent reads with its own tools are not fenced. It reduces prompt injection and does not remove it, which is why the controls above do not depend on the model behaving.
- **The recorder never touches your index.** It reads a session's patch through a temporary index.
- **Budgets** are checked before every session, and each session has a spend cap (see [Budgets](#budgets)).

### What it cannot do

- **Stop code that workers write.** Check commands, and the commands an agent is allowed to run, execute that code with your permissions. It can read any file you can, use the network and start processes. Worktrees are not a sandbox.
- **Detect everything.** Detection happens between verifications. A change made and undone between two of them goes unseen. A process that outlives its check (a process that calls `setsid` leaves the group that longrun kills) can change state after the last verification, including `summary.json`, which `merge` later reads: it can then trust a different base, because the contract hash is compared against a value in that same file. Something running with your permissions could rewrite every record consistently. The defence is not leaving worker processes running, and a container ends them when the run ends.
- **Make the git denylist a control.** The agent tool rules deny `git push`, `git remote`, `git config` and web tools, but that is a prefix rule. `git -C . push` and `env git push` get past it. What holds is the harness: ownership and integrity checks on what it merges, and merging only locally.
- **Stop a push by environment variables alone.** longrun never pushes, but `HOME` is passed to agents and to checks, so code they run can use your `~/.ssh` keys, git credential helpers and the GitHub CLI's `hosts.yml` to push or call the API. Only a container with no credentials in it stops that.

**For goals or repositories you do not trust, run longrun in a container or a disposable VM** with no credentials it does not need.

## Why not just Claude Code subagents?

Subagents are enough when one session can hold the task, you are watching, and you will read the diff yourself. Use them. longrun is for the case where you start a run and walk away. It adds:

- **A contract for done**, written before work starts and approved by a human, with every check also run on the base commit, instead of a goal the agent interprets as it goes.
- **Ownership enforced in git**, so a worker that wanders outside its paths has its commit rejected rather than merged.
- **Integrity checks on what it merges**, so a check or a worker that tampers with branches or git config stops the run instead of reaching the result. This is not a sandbox, and it does not stop worker code from acting on your machine.
- **An evaluator with a fresh context** that never saw the build, and whose leniency cannot turn a failing check into a pass.
- **Budgets that stop the run** on cost, tokens (cache tokens included), wall clock, rounds and sessions, with a spend cap on each agent session.
- **Traces as JSON lines** with OpenTelemetry GenAI span and attribute names, one span per line, which markscheme reads.
- **Record and replay**, so a run can be inspected and re-run for free.

## Limits

- The checks are only as good as the contract. If the checks do not test what you care about, a run can pass and still be wrong. Read the contract before you approve it, and read the baseline warnings.
- Worktrees are not isolation, detection has gaps, and "no push" holds only for environment variables, because agents and checks get `HOME`. See Safety.
- A run can overshoot its budget by the caps of the sessions already running when it runs out, and only where the backend enforces the cap.
- The evaluator is a model and can be wrong. That is why it can only make verdicts stricter, but a strict wrong verdict still costs a round.
- Cost figures use list prices when the backend reports none, and are labelled as estimates.
- With `--backend cli`, tool permissions are passed to `claude` as Claude Code's own rule syntax, so they depend on how Claude Code reads it.
- The default backend needs a logged-in `claude` CLI. The `sdk` backend needs an API key and a package you install yourself.
- Built and tested on Linux. It relies on POSIX process groups to stop timed-out checks, so Windows is not supported.
- How well the planner splits work depends on the repo having clear module boundaries.
- The demo and the eval suite use scripted agents. Only the [proof run](#proof-run-live-models) uses live models, and its results are not in yet.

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

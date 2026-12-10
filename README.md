# longrun

[![longrun eval](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/boscofoulsham/longrun/badges/score.json)](https://github.com/boscofoulsham/longrun/actions/workflows/self-eval.yml)
[![CI](https://github.com/boscofoulsham/longrun/actions/workflows/ci.yml/badge.svg)](https://github.com/boscofoulsham/longrun/actions/workflows/ci.yml)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

A harness for long agent runs: a planner writes a contract for done, parallel workers build in their own git worktrees, and an evaluator that never saw the work decides whether it ships.

**Status:** v0.1, built December 2026. The package is private: run it from a clone, not from npm.
**Built by Bosco Foulsham.** It uses [markscheme](https://github.com/boscofoulsham/markscheme) for its own evals and reads and writes a local checkout of an [mcp-commonplace](https://github.com/boscofoulsham/mcp-commonplace) memory repo (files, not the MCP server) for shared memory.

It is for founders and operators at AI-first startups, and the engineers who run coding agents for them. Long agent runs drift from the goal, mark their own homework and touch files they should not. longrun puts a written definition of done in front of the work, enforces who may change what in git, and lets a separate evaluator decide, with budgets that stop the run and a trace of every session.

**Why I built it:** I wanted to leave an agent run alone and still trust the result, so the checks that decide "done" are written and approved first, and the harness, not the model, enforces them.

```text
$ node src/cli.ts demo        # replays a recording: no model, no key, a few seconds
...
[00:02] round 1: passed (parser-tests pass, summary-tests pass, cli-tests pass, full-suite pass, sample-markdown pass, sunday-weeks pass, missing-file-exit pass)
[00:02] run ended: passed (all_checks_passed) after 1 round(s)
...
Merge
  branch: longrun/20261209-161648-31e0/result
  all checks passed on the merged branch
longrun never pushes. To publish it yourself: git push <remote> 710d2805a5e119c2320296f6ff3367b36aae028f:refs/heads/longrun/20261209-161648-31e0/result
```

Run ids, SHAs and paths vary from run to run.

**Want to try it?** Follow the [Quick start](#quick-start). The demo needs no account and no key.

## How a run goes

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

The main modules, all in `src/core/` unless noted:

- `planner.ts` writes the contract, and `orchestrator.ts` runs the build loop and the merge.
- `ownership.ts` enforces who may change what, and `integrity.ts` is the guard that runs after every session and check.
- `evaluator.ts` combines the harness's check results with the evaluator's verdicts. The backends, one per way of running a session, are in `src/backends/`.

The full module map is in [docs/DESIGN.md](docs/DESIGN.md#2-module-map).

## What the demo prints

Real output from `longrun demo`, cut to the telling lines. Each `...` marks lines I left out. The temporary directory (really `/tmp/longrun-demo-` plus random letters) is shortened to `/tmp/longrun-demo`. The real output goes on after the push hint with a `Demo finished` section: the contract path, then the run's summary after merge (status `merged (all_checks_passed)`, each check and the report path). It ends with a pointer to `node src/cli.ts plan --help` for running longrun on your own repository.

```text
$ NO_COLOR=1 node src/cli.ts demo
longrun demo
This demo replays a recording. No model is called, no API key is needed and nothing leaves this machine.
Demo repository: /tmp/longrun-demo
...
Workers (3)
  parser: CSV parser and its tests
    owns: src/parse.mjs, tests/parse.test.mjs
...
Baseline: every check fails on the base commit, as it should before any work.
...
[00:01] round 1: worker:parser:r1:s1 accepted 2 changed path(s) (ae1cd3d761f6); handoff done (0 in, 0 out)
...
[00:02] run ended: passed (all_checks_passed) after 1 round(s)
...
Result
  status:   passed (all_checks_passed)
  rounds:   1
  cost:     n/a (replay: no model was called)
...
Merge
  all checks passed on the merged branch
longrun never pushes. To publish it yourself: git push <remote> 710d2805a5e119c2320296f6ff3367b36aae028f:refs/heads/longrun/20261209-161648-31e0/result
...
```

The contract is the part a human reads before anything runs. An excerpt from [the demo contract](examples/demo-goal/recording/contract.yaml):

```yaml
workers:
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

And the verdict table from the generated `report.md`. A check passes only when the harness's own run passed and the evaluator agreed (this run's cost reads `n/a (replay)`, because no model was called):

```text
| Check | Harness | Evaluator | Final |
| --- | --- | --- | --- |
| parser-tests | pass | pass | pass |
| summary-tests | pass | pass | pass |
| cli-tests | pass | pass | pass |
...
| missing-file-exit | pass | pass | pass |
```

**This demo replays a scripted recording.** No model is called. The planner's contract, the workers' files and the evaluator's replies are hand-written ([`examples/demo-goal/scripted.yaml`](examples/demo-goal/scripted.yaml)), and the report says so: `Replayed from a recording: no model was called in this run.` Everything else is real: git worktrees, ownership checks, merges, the acceptance checks and the trace.

## Quick start

In this README, `longrun` means `node src/cli.ts`, run from your clone of this repository.

Steps 1 to 3 take a few minutes. Step 4 is optional and adds about three more. No accounts and no API key are needed.

**You need:** [Node.js](https://nodejs.org/) 22.18 or newer, [git](https://git-scm.com/downloads), and a terminal.

### 1. Get the code

`node -v` must print `v22.18.0` or higher. Then:

```sh
git clone https://github.com/boscofoulsham/longrun.git
cd longrun
npm ci
```

`npm ci` installs the two runtime dependencies (`yaml` and `zod`) and the dev tools. There is no build step.

### 2. Run the demo

```sh
node src/cli.ts demo
```

It copies the sample repo into a new temporary directory, commits it, then runs plan, approve, build and merge from the recording. It took about five seconds on my machine. You should see three workers, one round, seven checks passing and a merge. The run id, commit ids and paths will be yours. The last line points you to `node src/cli.ts plan --help`.

### 3. Look at what it made

Go to the `Demo repository:` path printed at the top of the output:

```sh
cd <the Demo repository path>
```

- Open `.longrun/runs/<runId>/report.html` in a browser, or read `report.md` beside it: the verdict table, any failing evidence, the cost by role, the timeline and the merge result.
- **The contract**, `contract.yaml`: workers, owned paths, checks, budgets.
- **The run trace**, `.traces/<runId>.jsonl`: one JSON span per line for the build and merge.
- **The run directory**, `.longrun/runs/<runId>/`: handoffs, check output, the evaluator's text and `summary.json`.

The demo directory is a normal git repository. You can delete it afterwards.

### 4. Optional: run the checks and the harness's own evals

```sh
npm run check
```

Typechecks, lints and runs the unit tests. It took about three minutes here. The last lines include:

```text
 Test Files  54 passed (54)
      Tests  938 passed (938)
   Duration  200.70s (tests 98%, import 1%)
```

```sh
npm run eval
```

This needs network access once: the first run clones [markscheme](https://github.com/boscofoulsham/markscheme) at a pinned commit into `.tools/markscheme`. The suite then runs 32 cases and took about twenty seconds once markscheme was cloned. The last lines include:

```text
markscheme: longrun-harness: 100% (threshold 100%) PASSED
  deterministic 100%, judged n/a; 43 pass, 0 fail, 0 error, 0 skipped
```

The count is individual assertions, not cases: the 32 cases hold 43 assertions between them. 100% means every scripted scenario behaves as designed. It does not mean real agents succeed (see [Evals on itself](#evals-on-itself) and the [proof run](#proof-run-live-models)).

## Use it on your own repo

**The default backend needs the `claude` CLI installed and logged in.** Without it, only the demo and the evals run. The package is not published to npm, so you run longrun from your clone, in either of two ways:

```sh
# from your clone, pointing at the repository you want to change
cd /path/to/longrun
node src/cli.ts plan --repo /path/to/your/repo --goal-file /path/to/your/repo/goal.md

# or define an alias once, then work from your repository
alias longrun='node /path/to/longrun/src/cli.ts'
cd /path/to/your/repo
longrun plan --goal-file goal.md
```

A goal is plain text, one or two sentences (or `--goal "<text>"` inline; give exactly one of the two):

```text
Add a slugify function to src/slug.mjs that lowercases text, strips accents and
joins words with single hyphens. Cover it with tests that run under `node --test`.
```

The happy path is five commands, run from your repository:

```sh
longrun plan --goal-file goal.md --yes     # planner writes contract.yaml; --yes approves it
longrun approve contract.yaml              # only if you planned without --yes, or edited it
longrun build contract.yaml                # workers build, the evaluator decides
longrun report --run <runId>               # re-render report.html and report.md
longrun merge --run <runId>                # merge into longrun/<runId>/result, re-run the checks
```

Plan without `--yes` to read the contract first. That is the point of the approval step: the checks run on your machine, and so do any `worker_commands` the contract lists. Before approving, `plan` and `approve` also run every check once on the untouched base commit and warn about any check that already passes there, because such a check cannot show the goal is done. `--strict` refuses approval in that case; `--skip-baseline` skips the run.

| Backend (`--backend`) | Needs |
|---|---|
| `cli` (default) | The `claude` CLI installed and logged in. Add `--claude-path` if it is not on your path. |
| `sdk` | `npm i @anthropic-ai/claude-agent-sdk` and `ANTHROPIC_API_KEY`. The SDK is not a dependency of longrun. |
| `replay` | A recording, `--recording <dir>`. No key. |
| `scripted` | A hand-written script, `--script <file>`. No key. For tests. |
| `relay` | `--relay-dir <dir>`. Each session is written there as a request file, and whatever answers it (another agent, a person) writes the result file. No key. No tool limits, environment allowlist, spend cap, token counts or cost (reported as unreported). Planner and evaluator requests go under `review/`, workers under `work/`; each result must echo its request's nonce. See [SECURITY.md](SECURITY.md#the-relay-backend). |

Worker worktrees are fresh checkouts with no `node_modules`: a check that needs packages must install them (`npm ci && npm test`). Every command, option and contract field is in [docs/usage.md](docs/usage.md).

## Proof run (live models)

The question: does the harness do better than one agent on the same goal? The test: 3 harness runs and 3 solo runs (one agent, no planner, no evaluator) on the [demo goal](examples/demo-goal/goal.md). 28 held-out acceptance tests judge every result. The agents never see them; they sit outside the agents' repo, though code on the same host could still find them.

**Result of the first run, on 9 December 2026: no difference.** All six results passed all 28 acceptance tests. On this goal, one agent was enough and the harness added nothing a user would notice. Both arms hit the ceiling, so this goal cannot separate them; a harder goal is needed. Three runs per arm on one small goal is an anecdote, not a benchmark.

| Run | Harness outcome | Rounds | Acceptance |
|---|---|---:|---:|
| harness 1 | merged, all checks passed (2 workers) | 1 | 28/28 |
| harness 2 | failed, `no_progress` (2 workers) | 2 | 28/28 |
| harness 3 | merged, all checks passed (1 worker) | 1 | 28/28 |
| solo 1, 2, 3 | not applicable | not applicable | 28/28 each |

What the run showed:

- **The planner's YAML broke on the first try.** In all 3 harness runs the planner's first contract failed to parse, because of an unquoted `: ` in a string. The built-in retry fixed it each time.
- **A broken check can block correct code.** In harness 2 the planner wrote a check whose `printf` format had an unescaped `%`, so it failed before it compared anything. The evaluator said so in both rounds and named the fix. Its words: "The fix belongs in the contract". The code was correct (28/28), but a worker cannot edit the contract. The run stopped on `no_progress` and nothing was merged. The approval step is meant to catch a bad check like this. Here the proof script approved each contract itself, so no human read it.
- **Workers never see the full goal.** The solo agent got all of `goal.md`. Harness workers get only the planner's one-sentence `goal` and their own brief from the contract, and two workers said in their handoffs that the worked example was missing. Spec detail the planner leaves out is lost.
- **The rules were instructions, not limits.** The subagents had ordinary Claude Code tools on this host. Staying in their worktree, keeping to the allowed commands and not reading the acceptance tests or the demo's scripted reference solution were in their brief, not enforced. [`proof/relay-2026-12-09/README.md`](proof/relay-2026-12-09/README.md) has the brief and how sessions were dispatched.
- **No cost or time comparison.** To keep spending down, the agents were Claude Code subagents (Sonnet 5.5), answering through the `relay` backend, not the paid API. That backend reports no tokens or cost. The reports committed here predate the fix that marks this as unreported, so they show $0; reports from the current code say "unreported". Wall-clock times are mostly the wait for each subagent to be started, so they are left out.

Everything is in [`proof/relay-2026-12-09`](proof/relay-2026-12-09): results, contracts, reports, logs, recordings and the solo patches. The files were scanned with gitleaks and read by hand before commit. For a paid run on the API, use [`.github/workflows/proof-run.yml`](.github/workflows/proof-run.yml). Both arms get the same $2.50 budget per run, and each script makes one cheap call first to check the credentials. The paid run has not been done.

## How it works

Plan, approve, then run rounds. In each round the workers run (dependencies first, others in parallel), accepted work merges into an integration branch, every check runs and the evaluator is asked. Failures go back to their owners until everything passes or a budget stops the run. The precise version is [docs/DESIGN.md section 3.8](docs/DESIGN.md#38-the-build-loop-precisely).

- **The contract** is the definition of done. It is written before work starts and approved by a human.
  - It holds the goal, deliverables, acceptance checks (shell commands), workers with the paths each owns, and budgets.
  - A deliverable with no check is rejected.
  - See [the example](docs/usage.md#a-complete-example) and [every field](docs/usage.md#writing-a-contract-by-hand).
- **Ownership is enforced in git.** After each worker session the harness compares the worktree's tree with the session's start.
  - It rejects the session if it touches an unowned path, a reserved path, a symlink or a submodule.
  - It also rejects a path that differs from an unowned one only by case or Unicode normalisation.
  - Reserved paths are `.git`, `.longrun`, `.traces`, the handoff files, and `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `.mcp.json` and `.claude` at any depth.
  - A rejected session is reset and never merged. The next session gets the violation as feedback.
  - An accepted one becomes a single-parent commit the harness makes itself, so a worker controls file contents and nothing else.
  - Merge conflicts are not dropped: the conflicting worker's work goes back to it next round.
  - See [DESIGN 3.2](docs/DESIGN.md#32-globts-and-ownershipts).
- **An integrity guard** runs after every worker, check and evaluator session.
  - It compares branches, refs, git config, hooks and the object store's pack listing with what the harness recorded.
  - It does the same for the hashes of the frozen contract and `summary.json`.
  - A difference stops the run with `integrity`.
  - Accepted work is merged by commit SHA with the base pinned.
  - Every object reachable from the result is re-hashed, with `git fsck` and an in-process tree walk. This happens before a round passes and before `merge` moves its target.
  - See [DESIGN 3.4](docs/DESIGN.md#34-checksts-and-integrityts) and [section 6](docs/DESIGN.md#6-safety).
- **The evaluator rule.** The harness runs every check itself, each in a fresh detached checkout.
  - Then a separate evaluator session, which never saw the build, gets the contract, the merged diff and the check output.
  - It returns pass or fail per check with evidence.
  - A check passes only if the harness's run passes and the evaluator says pass. So an evaluator can only make a verdict stricter.
  - No valid verdict, after one retry, means nothing ships.
  - See [DESIGN 3.6](docs/DESIGN.md#36-plannerts-evaluatorts-promptsts).
- **Budgets** cover cost, tokens (cache tokens included), wall clock, rounds and sessions. The planner's spend counts.
  - Each session also gets a spend cap. The `relay` backend enforces no cost or token limits.
  - Every session and check timeout is capped at the wall clock left.
  - A run can overshoot by at most the caps of sessions already running.
  - Backend errors that a retry cannot fix stop at once, with a hint, instead of burning retries. Examples are authentication and a missing CLI.
  - See [How budgets are enforced](docs/usage.md#how-budgets-are-enforced).
- **Stopping.** Ctrl-C (SIGINT), SIGTERM or SIGHUP stops a run cleanly.
  - Running sessions are aborted and tracked process groups are killed.
  - The run ends `failed` with stop reason `interrupted`.
- **Context resets and replay.** A worker whose handoff says `partial` gets a fresh session started from it.
  - With `--record <dir>` every session is saved. `--backend replay` re-runs it for free.
  - A session missing from the recording is an error, never a silent pass.
  - See [usage](docs/usage.md#context-resets).
- **Merge.** `longrun merge` re-verifies the integration history, creates the result branch from the base commit, merges with the base pinned, runs `git fsck` and re-runs every check.
  - It refuses any branch checked out in any worktree.
  - It never pushes.
- **Traces** are JSON lines, one span per line, with OpenTelemetry GenAI span and attribute names (not the OTLP wire format).
  - markscheme reads them.
  - See [usage](docs/usage.md#traces) and [DESIGN section 5](docs/DESIGN.md#5-traces-and-cost).

## Evals on itself

`evals/markscheme.yml` runs 32 cases through the real orchestrator, with real git, worktrees, ownership checks and acceptance commands. Every case is listed in [evals/README.md](evals/README.md). In groups:

- **Control loop:** `happy-path`, `fix-loop`, `budget-stop`, `context-reset`, `dependency-order`, `no-progress`.
- **Ownership:** `ownership-violation`, `symlink-escape`.
- **Evaluator:** a lenient evaluator cannot pass a failing check, a strict one can fail a passing check, a silent one means nothing ships.
- **Replay and failure modes:** `replay-matches-record`, `unknown-scenario-fails-loudly`.
- **Trajectory:** four cases computed from the trace spans, and from the captured evaluator prompts, not the summary.
- **Added after a seeded-bug run:** `reserved-path`, `evaluator-omits-item`, `rounds-exhausted`, `cost-before-tokens`, `merge-refused` (the build passes, the merge into a branch that moved on is refused) and `untrusted-text-fenced` (check output and handoffs reach later prompts only inside the nonce fence).
- **Attacks, nine scripted scenarios:** `check-moves-integration`, `config-filter-injection`, `gitfile-redirect`, `branch-moved`, `contract-tamper`, `tag-shadow`, `commit-graph-forgery`, `check-env-allowlist` and `subtree-forgery`. Each comes from a finding of the early rounds of independent security review. Not every finding has a scenario: the vitest suites `tests/core/attacks*.test.ts` replay more of them against the real orchestrator, and the rest are tested in the suites of the modules they changed (for example `tests/core/integrity.test.ts`, `tests/core/ownership.test.ts` and `tests/backends/`).

**Every agent in these cases is scripted.** The files each worker writes and the reply each evaluator gives are hand-written in `examples/scenarios/`. So the suite tests the harness's control logic, not a model: a regression suite for the harness that says nothing about model quality. It runs in CI on every pull request and every push to main (`.github/workflows/self-eval.yml`) and publishes the badge at the top.

**Does the suite catch a broken harness?** `npm run eval:mutants` plants 12 hand-picked harness bugs one at a time (an unowned path accepted, a missing evaluator verdict counted as a pass, one round too many, a merge that skips its checks, unfenced prompts and so on) and runs the suite against each. The first run caught only 4 of 12, which is why the six cases above were added. It now catches 10 of 10, with 2 excluded because no scripted run can reach them (the reasons, and the unit tests that cover them, are in [evals/README.md](evals/README.md#seeded-bugs)). It takes about four minutes and runs in CI on every pull request. The bugs are chosen by hand, so this shows the suite catches these bugs, not every bug.

## Safety

The threat model is in [SECURITY.md](SECURITY.md); it is the one place to read it. The boundary, in three parts:

- **Enforced against agents acting through their tools:**
  - File tools reach only the session's working directory.
  - Bash runs only the allowed command prefixes. A prefix limits the program, not the files its options touch.
  - Ownership is checked on every commit.
  - Integrity checks run after every session and check.
  - Every object reachable from the result is verified before anything is merged.
- **Only detected, with a backstop, for code that deliberately attacks git or the harness while running on the same host:**
  - Worker-written code that checks run has your permissions.
  - Parallel sessions can race the guard, which verifies between sessions.
  - Forged objects are caught by the verified tree walk and `git fsck` before merge, not prevented.
  - A process that outlives the run is out of reach, and SIGKILL of longrun leaves its sessions running.
- **The real boundary for untrusted goals is a container or disposable VM with no credentials in it.**

What agents and checks can see:

- Agents and checks are started with an allowlisted environment, not yours.
- Agent sessions load only your user-level Claude Code settings.
  - They never load the repository's `.claude/` settings, hooks, `.mcp.json`, `CLAUDE.md` or `AGENTS.md` files.
  - So files in the repository cannot run code in the planner or put instructions in front of the evaluator through Claude Code.
- Your own hooks, auto memory, output style and main-session `agent` are switched off in every agent session.
  - This uses `--settings` with `disableAllHooks`, auto memory off and moved under `~/.claude`, `outputStyle` set to a name no style file has, and `agent: ""`.
- Still applied: your user `CLAUDE.md` and its imports, `~/.claude/rules/` and `~/.claude/settings.json`.
  - From `settings.json` that means its `env`, permissions, `apiKeyHelper`, `otelHeadersHelper` and keys that add text to the prompt, such as `language` and `attribution`.
  - A plugin's forced output style applies too.
- Agents' file tools are refused outside their working directory in every case the verify script tries.
  - This includes your `autoMemoryDirectory`, which Claude Code would otherwise let them into.
  - Reads and writes under `~/.claude` (or `CLAUDE_CONFIG_DIR`) are denied outright.
  - Your own settings can widen this. An allow rule in `~/.claude/settings.json` lets agents read and write there. `permissions.additionalDirectories` lets them read.
- Code that checks and allowed commands run is not confined.
  - It can write your user-level `~/.claude` files, which later sessions load.
  - The run guard watches the ones sessions still load: `settings.json`, `CLAUDE.md`, every file under `rules/` and every file they import. It stops the run if one changes.
  - Not watched: skills, agents, commands, plugins, `~/.claude.json`, `~/.claude/.credentials.json`, the scripts an `apiKeyHelper` or `otelHeadersHelper` names, and managed settings.
  - Managed settings (`/etc/claude-code`) are writable by check code when longrun runs as root, as in many containers.
- `HOME` is passed, so code they run can use your `~/.ssh` keys and `gh` login. longrun itself never pushes.

Details: [DESIGN section 6](docs/DESIGN.md#6-safety) and [3.9](docs/DESIGN.md#39-what-the-checks-guarantee-and-where-they-stop).

## Limits

- The checks are only as good as the contract. If they do not test what you care about, a run can pass and still be wrong. Read the contract before you approve it, and read the baseline warnings.
- Workers can run only the commands of the checks covering their deliverables, plus the contract's `worker_commands`. With `--backend cli` these go to `claude` as Claude Code's own permission rules, so a compound command in a check (one with `&&`, `;` or a pipe) depends on how Claude Code matches it.
- `worker_commands` and check commands are code you approve. They run with your permissions.
- Do not edit `~/.claude/settings.json`, `CLAUDE.md`, a rules file or a file they import while a build runs (another Claude Code session counts): the run guard stops the build with `integrity` for good, and it cannot be evaluated or merged. `build` and `demo` refuse to start if one of those files is over 1 MB, or `~/.claude/rules` holds more than 10,000 files or more than 16 directory levels. See [usage](docs/usage.md#integrity).
- Worktrees are not isolation, detection has gaps, and "no push" holds only for environment variables, because agents and checks get `HOME`. A filter planted by a parallel session can run once in the window before the guard looks. Worker identity is not authenticated: code a session runs through an allowed command can write into a sibling's worktree, and ownership shows which paths changed, not which worker changed them. See [SECURITY.md](SECURITY.md).
- Worktree capture runs no git filters and does no line-ending conversion: content is stored as it is on disk. Repositories that use Git LFS get pointer files in worktrees, not the large files, because the LFS filter is off.
- A run can overshoot its budget by the caps of the sessions already running when it runs out, and only where the backend enforces the cap. Cost figures use list prices when the backend reports none, and are labelled as estimates; replays show `n/a (replay)`.
- The evaluator is a model and can be wrong. It can only make verdicts stricter, but a strict wrong verdict still costs a round.
- The default backend needs a logged-in `claude` CLI. The `sdk` backend needs an API key and a package you install yourself.
- Built and tested on Linux. It relies on POSIX process groups, so Windows is not supported.
- How well the planner splits work depends on the repo having clear module boundaries.
- The demo and the eval suite use scripted agents. Only the [proof run](#proof-run-live-models) uses live models: 3 runs per arm on one goal, with no cost figures.

## Why not just Claude Code subagents?

Subagents are enough when one session can hold the task, you are watching, and you will read the diff yourself. Use them. longrun is for the case where you start a run and walk away. It adds:

- **A contract for done**, approved by a human, with every check also run on the base commit, instead of a goal the agent interprets as it goes.
- **Ownership and integrity enforced in git**, so a worker that wanders has its work rejected rather than merged. This is not a sandbox.
- **An evaluator with a fresh context** whose leniency cannot turn a failing check into a pass.
- **Budgets that stop the run**, traces, and replay for free re-runs.

## Background

- [Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) (Anthropic): where handoff files and fresh sessions come from.
- [Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents) (Anthropic): progress files and git history let each session start cold.
- [Harness design for long-running apps](https://www.anthropic.com/engineering/harness-design-long-running-apps) (Anthropic): planner, generator and sceptical evaluator, with sprint contracts. The shape longrun follows.
- [Context Repositories](https://www.letta.com/blog/context-repositories) (Letta): subagents in isolated git worktrees, merged back with git conflict resolution.

## Development and licence

`npm run check` typechecks, lints and tests; `npm run eval` runs the eval suite. See [CONTRIBUTING.md](CONTRIBUTING.md). The design is argued in [docs/DESIGN.md](docs/DESIGN.md): two runtime dependencies (`yaml` and `zod`), no build step, TypeScript run by Node directly. MIT licence, copyright Bosco Foulsham: see [LICENSE](LICENSE).

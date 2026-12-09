# Using longrun

The README has the overview. This page is the reference: every command, the contract fields, the run directory, reports, record and replay, memory, and what to do when something goes wrong.

In this page, `longrun` means `node src/cli.ts`, run from your clone of this repository. The package is not published to npm, because Node does not run TypeScript from `node_modules`. To run it on another repository, either pass `--repo /path/to/your/repo` from the clone, or define `alias longrun='node /path/to/longrun/src/cli.ts'` and work from your repository. Every command defaults to the current directory.

The default backend (`cli`) needs the `claude` CLI installed and logged in. With no account and no API key, only `longrun demo` and the evals (`npm run eval`) run.

Exit codes: 0 on success, 1 when a run did not pass or a command failed, 2 for a usage mistake.

## Commands

The text below follows `longrun <command> --help`.

### plan

```text
longrun plan (--goal <text> | --goal-file <path>) [--out contract.yaml] [--workers <n>] [--yes] [--strict] [--skip-baseline] [options]
```

Runs the planner (read-only) over the repository and writes a draft contract, then prints it: workers and the paths they own, deliverables, acceptance checks and budgets. Approving sets `status: approved`. Without a terminal and without `--yes` the contract stays a draft.

It also writes `<contract>.plan.json` beside the contract: what planning cost (tokens, dollars, time). `build` reads it when its goal matches the contract's, so planning counts in the run's report and budgets. Approving or editing the contract leaves it alone.

| Option | Meaning |
|---|---|
| `--goal <text>` | The goal, as text. |
| `--goal-file <path>` | Read the goal from a file. Give exactly one of the two. |
| `--out <path>` | Where to write the contract (default `<repo>/contract.yaml`). |
| `--workers <n>` | Most workers the planner may use, 1 to 16. |
| `--yes` | Approve without asking. |
| `--strict` | Refuse approval when any check already passes on the base commit. |
| `--skip-baseline` | Do not run the checks on the base commit first. Use it when they are slow, need services, or the base cannot be checked out. |

A goal is plain text, one or two sentences. A goal file such as `goal.md` can hold just this:

```text
Add a slugify function to src/slug.mjs that lowercases text, strips accents and
joins words with single hyphens. Cover it with tests that run under `node --test`.
```

For a short goal, `--goal "Add a slugify function with tests."` does the same. Give exactly one of the two.

The planner gets one retry if its contract does not validate, fed the errors. The contract is always written as a draft first, and the ownership layout is checked. `plan` writes its own trace to `.traces/plan-<id>.jsonl`.

Before approving, `plan` runs every check once on the untouched base commit, in a throwaway worktree that is always removed. A check that already passes there cannot show the goal is done, so each one is listed as a warning. With `--strict` the warning becomes a refusal.

### approve

```text
longrun approve [contract.yaml] [--strict] [--skip-baseline] [--repo <dir>]
```

Checks the contract (schema, references, worker ownership layout) and marks it approved. `build` refuses a draft, so this is the step where a human signs off on the checks that will run on their machine. Use it after editing a planned contract or writing one by hand.

Like `plan`, it first runs every check on the base commit and warns about each one that already passes. `--strict` refuses approval in that case. `--skip-baseline` skips the run. When every check fails on the base commit it prints `Baseline: every check fails on the base commit, as it should before any work.`

### build

```text
longrun build [contract.yaml] [--parallel <n>] [--memory-dir <dir>] [--keep-worktrees] [options]
```

Runs every worker in its own git worktree, checks the merged result, has an independent evaluator judge it and loops until every check passes or a budget runs out. Refuses a contract that is still a draft. Writes the trace to `<repo>/.traces/<runId>.jsonl` and the reports into `<repo>/.longrun/runs/<runId>/`. Exit code 0 when every check passed, 1 otherwise.

After each worker session, each check and each evaluator session, the harness verifies that nothing it relies on changed (see [Integrity](#integrity)). Accepted work is merged by commit SHA, and each check runs in its own fresh detached checkout.

| Option | Meaning |
|---|---|
| `--parallel <n>` | Most workers to run at once (default: all of a dependency level). |
| `--memory-dir <dir>` | An mcp-commonplace checkout: read the contract's `memory.read` files for context and append a handback. See [Memory and handbacks](#memory-and-handbacks). |
| `--keep-worktrees` | Keep the work directory (worker worktrees and the evaluator checkout) after the run, for inspection. Its path is `workDir` in `summary.json`. |

### evaluate

```text
longrun evaluate --run <runId> [options]
```

Runs the checks and the independent evaluator once more against the run's integration branch, appends the round to `summary.json` and re-renders the reports. Exit code 0 when every check passed in that round. Use it after you fix something on the integration branch by hand.

It loads a run only if the SHA-256 of `contract.yaml` equals the hash recorded in `summary.json`, and only after the integration history verifies from git (every first-parent commit is a harness merge for this run, and every worker commit passes the ownership check). It refuses a run that is already merged.

### merge

```text
longrun merge --run <runId> [--into <branch>] [--force] [--repo <dir>]
```

Creates the target branch (default `longrun/<runId>/result`) from the run's base commit, merges the verified integration commit into it and runs every acceptance check again on the result, each in its own detached checkout of the merge commit.

- It re-verifies the integration history from git and the contract hash first, and refuses if either does not hold.
- It refuses a run whose status is not `passed` unless `--force` is given. `--force` skips only that check. It never skips the history check, and a run that stopped on an integrity failure is refused even with `--force`.
- It refuses any target branch that is checked out in any worktree, the main one included, and prints the `git merge` command to run by hand.
- The status becomes `merged` when every check passes and `merge_failed` when one fails. The result branch stays either way, for inspection.
- longrun never pushes: publishing the branch is up to you.

### report

```text
longrun report --run <runId> [--html <path>] [--md <path>] [--repo <dir>]
```

Rebuilds `report.html` and `report.md` from the run's `summary.json` and its trace. By default they are written into the run directory, replacing the earlier copies.

### runs

```text
longrun runs [--repo <dir>]
```

Lists the runs under `.longrun/runs` with their status, rounds and cost, oldest first. Real output after the demo (from `longrun runs --repo` on the demo directory):

```text
RUN                   STATUS  ROUNDS   COST  GOAL
20261209-134903-72c7  merged       1  $0.00  Build a command-line tool that turns a CSV of daily produ...
```

### demo

```text
longrun demo [--dir <path>] [--keep]
```

Copies the sample repo from `examples/demo-goal` into a fresh directory, commits it, then runs plan, approve, build and merge using the replay backend and the committed recording, and writes the report. Nothing calls a model and no network or key is needed. The recording is scripted: its contract, the workers' files and the evaluator's replies are hand-written, and the report says so. The demo directory is always kept so you can open the report. It prints the path as `Demo repository:` at the top, and you can delete it afterwards. It takes a few seconds.

| Option | Meaning |
|---|---|
| `--dir <path>` | Where to build the demo (default: a new temporary directory). |
| `--keep` | Also keep the build worktrees. |

### Backend options

`plan`, `build` and `evaluate` share these.

| Option | Meaning |
|---|---|
| `--backend sdk\|cli\|replay\|scripted` | Agent backend (default `cli`). |
| `--model <id>` | Model id (default `claude-sonnet-5-5`). The contract's `models` section overrides it per role. |
| `--recording <dir>` | Recording to replay. Required with, and only valid with, `--backend replay`. |
| `--script <file>` | Scripted session file. Required with, and only valid with, `--backend scripted`. |
| `--record <dir>` | Record this run's sessions into `<dir>` for replay. Not valid with `--backend replay`. |
| `--claude-path <path>` | Path to the `claude` binary (`--backend cli`). |
| `--mcp-config <path>` | MCP config passed to `claude` so agents can use MCP servers (`--backend cli`). |

The backends:

- **cli** runs `claude -p` in print mode with `--permission-mode dontAsk` and explicit allowed and disallowed tool lists. It uses your Claude login or key. The process gets an allowlisted environment, not a copy of yours: see [SECURITY.md](../SECURITY.md).
- **sdk** uses `@anthropic-ai/claude-agent-sdk`. Install it yourself (`npm i @anthropic-ai/claude-agent-sdk`); it is not a dependency. It needs `ANTHROPIC_API_KEY`.
- **replay** applies recorded patches and returns recorded results. No key.
- **scripted** applies hand-written writes from a script file. For tests and demos. No key.

## Writing a contract by hand

You can skip `plan` and write `contract.yaml` yourself, then run `longrun approve`. The schema is `src/contract/schema.ts`. Unknown fields are rejected. Ids (workers, deliverables, checks) are lowercase letters, digits and hyphens, start with a letter and run to at most 32 characters.

### Top level

| Field | Required | Default | Notes |
|---|---|---|---|
| `version` | yes | | Must be `1`. |
| `goal` | yes | | Up to 4000 characters. |
| `status` | no | `draft` | `draft` or `approved`. `build` refuses a draft. `approve` sets it and `approved_at`. |
| `approved_at` | no | | ISO date-time, set by `approve`. |
| `base` | no | `HEAD` | Branch or commit the run starts from. Never written to. |
| `deliverables` | yes | | 1 to 50. |
| `checks` | yes | | 1 to 50. |
| `workers` | yes | | 1 to 16. |
| `budgets` | no | see below | |
| `models` | no | `{}` | |
| `memory` | no | `{ read: [] }` | |

### deliverables

| Field | Notes |
|---|---|
| `id` | Id. |
| `description` | What it is, up to 2000 characters. |
| `owner` | The worker responsible. Failing checks for this deliverable go back to it. |

### checks

| Field | Default | Notes |
|---|---|---|
| `id` | | Id. |
| `description` | | Up to 2000 characters. |
| `run` | | A shell command run from the repo root of the merged result. Exit code 0 means pass. |
| `deliverables` | | At least one deliverable id. A failure goes to their owners. |
| `timeout_ms` | `120000` | At most 30 minutes. The process group is killed on timeout. |

Every deliverable must be covered by at least one check, or the contract is invalid. Checks run through the shell with secrets removed from the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GH_TOKEN`, `GITHUB_TOKEN` and any name ending in `_TOKEN`, `_KEY`, `_SECRET` or `_PASSWORD`) and `CI=1` set. Each check runs in its own fresh detached checkout of the commit under test, so a check cannot rely on files another check produced. The checkout has no `node_modules`, so a check that needs packages should install them: `npm ci && npm test`.

### workers

| Field | Default | Notes |
|---|---|---|
| `id` | | Id. |
| `role` | | One line, up to 200 characters. |
| `owns` | | 1 to 100 patterns, relative to the repo root, forward slashes, no `..`. |
| `depends_on` | `[]` | Workers whose accepted work is merged before this one starts. Cycles are rejected. |
| `brief` | | The worker's instructions, up to 8000 characters. Say which checks prove the work. |
| `model` | | Optional model override for this worker. |

Glob syntax: `*` is any characters except `/`, `**` is any number of path segments, `?` is one character except `/`. The first segment of a pattern must contain a literal character, so `*` and `**` alone are refused. A pattern that could match a reserved path is refused: `.git`, `.longrun`, `.traces`, `.longrun-handoff.json` and `.longrun-progress.md` (so `*.md` is refused too). Two workers whose patterns could match the same path are refused, with an example path in the message.

### budgets

| Field | Default | Limits |
|---|---|---|
| `max_cost_usd` | `5` | Positive, at most 1000. Estimated spend across every session. |
| `max_tokens` | `5000000` | Input, output and cache tokens across every session, planner included. |
| `max_wall_minutes` | `60` | At most 1440. |
| `max_rounds` | `3` | 1 to 10. Each failed evaluation can start another round. |
| `max_turns_per_session` | `40` | 1 to 500. Passed to the backend. |
| `max_sessions_per_worker` | `2` | 1 to 10. Fresh sessions from a handoff within one round. |

### models and memory

`models` takes optional `planner`, `worker` and `evaluator` model ids. `memory.read` lists up to 20 memory file paths, in the mcp-commonplace layout, given to workers as read-only context when you pass `--memory-dir`.

### A complete example

```yaml
version: 1
goal: Add a slugify function with tests.
status: draft
deliverables:
  - id: slugify
    description: src/slug.mjs exports slugify(text) and handles accents and repeated hyphens.
    owner: slug
checks:
  - id: slug-tests
    description: The slugify tests pass.
    run: node --test tests/slug.test.mjs
    deliverables: [slugify]
workers:
  - id: slug
    role: slugify and its tests
    owns: [src/slug.mjs, tests/slug.test.mjs]
    brief: Write src/slug.mjs and tests/slug.test.mjs using node:test. Proven by slug-tests.
budgets:
  max_cost_usd: 1
  max_rounds: 2
```

Then `longrun approve contract.yaml`, which prints any problems with their field paths.

## The run directory

Each build writes to `<repo>/.longrun/runs/<runId>/`. Run ids look like `20261209-134903-72c7` (UTC date and time, then four hex digits). `.longrun/` and `.traces/` are kept out of git through the repository's local exclude file, so they never show up as changes.

```text
contract.yaml            the approved contract, frozen for this run
summary.json             the run summary, rewritten after every round
progress.md              one line per event
handoffs/<worker>-r<round>-s<session>.json
checks/r<round>.json     what the harness's own check runs returned
evaluator/r<round>.txt   the evaluator's final text
report.html, report.md   the reports
```

The run directory holds run state only. Worktrees live in a separate work directory under the system temporary directory (`longrun-<runId>-<random>`, recorded as `workDir` in `summary.json`), so nothing running in a worktree reaches the run state by a relative path. It holds `worktrees/<worker>/`, one detached checkout per check (removed right after the check) and the evaluator's checkout. It is removed when the run ends unless you pass `--keep-worktrees`. `evaluate` and `merge` make their own and always remove it.

Branches: `longrun/<runId>/integration` (from the base commit), `longrun/<runId>/<worker>-r<round>` (one per worker per round) and, after `merge`, `longrun/<runId>/result`. Branches stay after the run so you can inspect them.

The traces are outside the run directory. `<repo>/.traces/<runId>.jsonl` holds the build, and any later `evaluate` or `merge`, each under its own root span. `<repo>/.traces/plan-<id>.jsonl` holds the planning step, with its own trace id.

## Reading a report

`report.md` and `report.html` show the same things:

- **Header**: goal, status, stop reason, duration, total cost, backend, integration branch and base commit. A run on the `replay` or `scripted` backend says so under the header (for example `Replayed from a recording: no model was called in this run.`).
- **Rounds**: one table per round with a row per check. `Harness` is the result of the harness running the command. `Evaluator` is the independent session's verdict. `Final` is `pass` only if both passed. Below it, the evaluator's summary and the merge order.
- **Cost by role**: sessions, tokens and cost for planner, worker and evaluator. Cost is marked `(est.)` when the backend reported none and longrun estimated it from list prices.
- **Timeline**: when each session ran and for how long.
- **Merge**: after `longrun merge`, the result branch, its commit, and the checks re-run there. The evaluator column reads `n/a` because the evaluator does not run at merge.

Statuses: `passed`, `merged`, `merge_failed` (the result branch exists but a check failed when re-run there), `failed` and `budget_exhausted`. Stop reasons: `all_checks_passed`, `max_rounds`, `budget_cost`, `budget_tokens`, `budget_wall_clock`, `no_progress` (a round where no worker landed a commit), `error` (the evaluator gave no valid reply after its retry) and `integrity` (see below).

### Integrity

Worker sessions, checks and evaluator sessions run code longrun did not write. After each one, the harness compares the branch tips it set, the base commit, `refs/replace`, the git config that steers its own git commands (shared and worktree config, attributes, hooks, the effective config) and the hashes of the frozen contract and run files with what it recorded. A difference stops the run with stop reason `integrity` and status `failed`. Moved branches are put back, and `summary.json` records what changed and after which step. `merge` refuses such a run even with `--force`. Detection happens between verifications and has gaps. See [SECURITY.md](../SECURITY.md).

## Recording and replaying

Record any run:

```sh
longrun build contract.yaml --record recordings/my-run
```

The directory holds `manifest.json` (name, model, version, goal, and whether the source is `live` or `scripted`) and `sessions.jsonl`, one line per session: its key, role, result, and the patch it made to its working directory. Secrets are scrubbed before writing.

Replay it, with no key:

```sh
longrun build contract.yaml --backend replay --recording recordings/my-run
```

Sessions are matched by key (`planner:s1`, `worker:<id>:r<round>:s<session>`, `evaluator:r<round>:s<session>`). Replay is faithful when the repo is at the same base commit and the contract is the same. If the run asks for a session the recording does not have, it fails with `replay_missing`. It never passes silently.

## Memory and handbacks

Pass `--memory-dir <dir>` to `build`, where `<dir>` is a local checkout of an [mcp-commonplace](https://github.com/boscofoulsham/mcp-commonplace) memory repo.

- **Read.** The files listed under `memory.read` in the contract are read from that checkout and given to every worker as data, inside an untrusted-data fence. Paths must follow the mcp-commonplace layout: relative, lowercase, forward slashes, `.md`, slug segments, at most four segments. Files over 8000 bytes, or past 32000 bytes in total, are cut. A path that resolves outside the directory through a symlink is refused. A file that does not exist is noted as missing in the prompt.
- **Write.** When the run ends, longrun appends one handback record to `<dir>/evals/handbacks/YYYY-MM.jsonl`, in the `markscheme.handback/v1` format that [markscheme](https://github.com/boscofoulsham/markscheme)'s weekly report scores: the task, the claims, the tests run and the files changed. longrun never commits or pushes the memory repo. You do that.

Later, log what happened to the work with mcp-commonplace's `log_outcome`, and markscheme can score the handback against it.

## Troubleshooting

| What you see | Why | Fix |
|---|---|---|
| `Set ANTHROPIC_API_KEY, or log in with the claude CLI and use --backend cli.` | An authentication failure from the backend. | For `--backend sdk`, set `ANTHROPIC_API_KEY`. For `--backend cli`, run `claude` once and log in. |
| `ANTHROPIC_API_KEY is not set; the sdk backend needs it` | `--backend sdk` with no key. | Set the key, and make sure you ran `npm i @anthropic-ai/claude-agent-sdk`. |
| `replay_missing`: "The recording does not cover this run." | The run asked for a session key the recording lacks, so it diverged. Common causes: a changed contract, a different base commit, or more rounds than were recorded. | Re-record with `--record`, or replay the same contract on the same base commit. |
| `the contract is still a draft, so build will not run it` | `status` is `draft`. `plan` without `--yes` and without a terminal leaves it so. | Read the contract, then `longrun approve contract.yaml`. |
| The run ends `budget_exhausted` with `budget_cost`, `budget_tokens` or `budget_wall_clock` | A budget was spent. The check happens before each session, so the last session may overshoot. | Raise the budget in the contract, or narrow the goal. Planner cost counts, via `<contract>.plan.json`. |
| `max_rounds` | The checks still failed after the last round. | Read the evaluator notes in the report, fix the contract's checks or briefs, and run again. |
| `no_progress` | A round where no worker landed an accepted commit. | Look at `progress.md` for rejected commits, then at the briefs. |
| The run stops with `integrity` | After an untrusted step, a branch, git config, the contract or a run file was not as the harness left it. | Read `integrity` in `summary.json` for what changed. Do not merge the run. Find what changed it (usually a check or a worker's code) before you run again. |
| `longrun merge` says a branch is checked out | The target branch is checked out in a worktree, possibly your main one. | Pick another `--into`, or merge by hand with the `git merge` command it prints. |
| The run ends `merge_failed` | The merge succeeded but a check failed when re-run on the result. | Inspect the result branch. Nothing was pushed. |
| An ownership violation in `progress.md` or `summary.json`, with reason `unowned`, `reserved`, `symlink` or `submodule` | A worker's commit touched a path it does not own. The commit was reset and never merged. | If the worker needed that file, widen `owns` (keeping it disjoint from other workers) or give the file to another worker. Otherwise the brief should say what to leave alone. |
| `contract is invalid` with a list | Schema or cross-reference errors, including overlapping ownership. | Fix each listed field path. |
| A check passes on your machine and fails in the run | The worktree is a fresh checkout with no `node_modules`, or the check depends on something outside git. | Make the check install what it needs (`npm ci && npm test`), or commit what it needs. |
| `longrun merge` refuses a run | The run's status is not `passed`, or its history or contract hash does not verify. | For the status: fix it and `longrun evaluate --run <runId>`, or `--force` if you accept the risk. A history or integrity refusal cannot be forced. |
| `plan` or `approve` warns that a check already passes | The check passes on the base commit, so it cannot show the goal is done. | Tighten the check so it fails until the work exists. Use `--strict` to make this an error. |
| Anything else with a one-line message | | Set `LONGRUN_DEBUG=1` for a stack trace. |

Worktrees are kept when you pass `--keep-worktrees`. To inspect one, find the `workDir` path in `summary.json` and look in its `worktrees/` directory. Remove one with `git worktree remove --force <path>`.

# Using longrun

The README has the overview. This page is the reference: every command, the contract fields, the run directory, reports, record and replay, memory, and what to do when something goes wrong.

In this page, `longrun` means `node src/cli.ts`, run from your clone of this repository. The package is not published to npm, because Node does not run TypeScript from `node_modules`. To run it on another repository, either pass `--repo /path/to/your/repo` from the clone, or define `alias longrun='node /path/to/longrun/src/cli.ts'` and work from your repository. Every command defaults to the current directory.

The default backend (`cli`) needs the `claude` CLI installed and logged in. With no account and no API key, only `longrun demo` and the evals (`npm run eval`) run.

Exit codes: 0 on success, 1 when a run did not pass or a command failed, 2 for a usage mistake.

## Commands

The text below follows `longrun <command> --help`.

### plan

```text
longrun plan (--goal <text> | --goal-file <path>) [--out contract.yaml] [--workers <n>] [--max-cost-usd <usd>] [--yes] [--strict] [--skip-baseline] [options]
```

Runs the planner over the repository (read-only: its tools cannot write, and the repository's Claude Code hooks, project settings and CLAUDE.md files are not loaded) and writes a draft contract, then prints it: workers and the paths they own, deliverables, acceptance checks and budgets. Approving sets `status: approved`. Without a terminal and without `--yes` the contract stays a draft.

It also writes `<contract>.plan.json` beside the contract: what planning cost (tokens, dollars, time). `build` reads it when its goal matches the contract's, so planning counts in the run's report and budgets. Approving or editing the contract leaves it alone.

| Option | Meaning |
|---|---|
| `--goal <text>` | The goal, as text. |
| `--goal-file <path>` | Read the goal from a file. Give exactly one of the two. |
| `--out <path>` | Where to write the contract (default `<repo>/contract.yaml`). |
| `--workers <n>` | Most workers the planner may use, 1 to 16. |
| `--max-cost-usd <usd>` | Spend cap for planning (default 1, above 0 and at most 100). Each planner session, the retry included, is capped at what is left of it, passed to Claude Code as `--max-budget-usd` (`cli`) or `maxBudgetUsd` (`sdk`). It is separate from the contract's `max_cost_usd`: the planner's actual spend is recorded in the plan sidecar and counts against the contract's budgets at `build`. Ctrl-C aborts the planner session and starts no retry. |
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

After each worker session, each check and each evaluator session, the harness verifies that nothing it relies on changed (see [Integrity](#integrity)). Each accepted worker session becomes a commit the harness makes itself, with one parent: whatever commits the worker made are discarded. Accepted work is merged by commit SHA with the merge base pinned, and each check runs in its own fresh detached checkout. Before a round can pass, `git fsck` re-hashes every object in the store.

**Merge conflicts.** Ownership is exclusive, so merges rarely conflict. When one does (a worker owning `p/**` and another owning the file `p`, say), the conflicting worker's work is not merged and not dropped: the round fails, the conflict is shown in the report and in the worker's next prompt as a failing `merge-conflict` item, and that worker gets another session.

**Backend failures.** A failure that a retry cannot fix (`auth`, `cli_missing`, `sdk_missing`, `aborted`, a session's spend cap) stops the command at once, with no retry, and prints a hint naming the backend. For example, an authentication failure points you to `ANTHROPIC_API_KEY` or `claude` login, and anything else from an agent session suggests `claude -p 'ok'` to see whether the CLI works.

**Ctrl-C.** The first SIGINT, SIGTERM or SIGHUP (the terminal closing) stops the run cleanly: no new session or check starts, running ones are aborted, worktrees are removed, and the run ends with status `failed` and stop reason `interrupted`. The command exits with code 130. A second signal exits at once with 130, and every process group longrun tracked is killed when it exits. An interrupted session's work is not accepted. SIGKILL cannot be caught and leaves sessions running.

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

It loads a run only if the SHA-256 of `contract.yaml` equals the hash recorded in `summary.json`. It also needs the integration history to verify from git: every first-parent commit is a harness merge for this run, and every worker commit passes the ownership check. It refuses a run that is already merged, a run that stopped on an integrity failure (evaluating never clears that marker) and a run whose budget is exhausted. Its evaluator is capped at what is left of the budget. Ctrl-C aborts the checks and the evaluator, and nothing is recorded.

### merge

```text
longrun merge --run <runId> [--into <branch>] [--force] [--repo <dir>]
```

Creates the target branch (default `longrun/<runId>/result`) from the run's base commit and merges the verified integration commit into it. Then it runs every acceptance check again on the result, each in its own detached checkout of the merge commit.

- It re-verifies the integration history from git and the contract hash first, and refuses if either does not hold. Before it moves the target branch it runs `git fsck` over the result, which re-hashes every object. The merge base is pinned to the run's base commit, and the merge is refused if it would touch any path the run's own work did not.
- It refuses a run whose status is not `passed` unless `--force` is given. `--force` skips only that check. It never skips the history check, and a run that stopped on an integrity failure is refused even with `--force`.
- It refuses any target branch that is checked out in any worktree, the main one included, and prints the `git merge` command to run by hand.
- The status becomes `merged` when every check passes and `merge_failed` when one fails. The result branch stays either way, for inspection.
- longrun never pushes: publishing the branch is up to you. The commands it prints name full verified commit ids (`git push <remote> <sha>:refs/heads/<branch>`), never a short branch name that a tag could shadow.
- Ctrl-C stops the final checks. `merge` then exits with an error and records no result, and the result branch should not be published.
- A final check that moves a branch, creates a tag or changes git config is an integrity failure: the branch is put back, the run becomes `failed` with stop reason `integrity` and `merge` exits with an error.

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
20261209-161648-31e0  merged       1  $0.00  Build a command-line tool that turns a CSV of daily produ...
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
| `--backend sdk\|cli\|replay\|scripted\|relay` | Agent backend (default `cli`). |
| `--relay-dir <dir>` | Directory for request and result files. Required with, and only valid with, `--backend relay`. |
| `--model <id>` | Model id (default `claude-sonnet-5-5`). The contract's `models` section overrides it per role. |
| `--recording <dir>` | Recording to replay. Required with, and only valid with, `--backend replay`. |
| `--script <file>` | Scripted session file. Required with, and only valid with, `--backend scripted`. |
| `--record <dir>` | Record this run's sessions into `<dir>` for replay. Not valid with `--backend replay`. |
| `--claude-path <path>` | Path to the `claude` binary (`--backend cli`). |
| `--mcp-config <path>` | MCP config passed to `claude` so agents can use MCP servers (`--backend cli`). |

The backends:

- **cli** runs `claude -p` in print mode with `--setting-sources user` (your own `~/.claude/settings.json` loads; the repository's `.claude/settings*.json`, `.mcp.json`, CLAUDE.md and AGENTS.md files do not), `--permission-mode dontAsk`, the built-in tools the profile needs and no others, and a disallowed list. Allowed tool rules keep file tools inside the session's working directory (`Read(./**)`, `Edit(./**)`) and Bash to the allowed commands. When the session has a spend cap, it also gets `--max-budget-usd`. It uses your Claude login or key. The process gets an allowlisted environment, not a copy of yours: see [SECURITY.md](../SECURITY.md).
- **sdk** uses `@anthropic-ai/claude-agent-sdk`, passing the spend cap as `maxBudgetUsd` and `settingSources: ["user"]`, as the cli does. Install it yourself (`npm i @anthropic-ai/claude-agent-sdk`); it is not a dependency. It needs `ANTHROPIC_API_KEY`.
- **replay** applies recorded patches and returns recorded results. No key.
- **scripted** applies hand-written writes from a script file. For tests and demos. No key.
- **relay** writes each session to `<dir>/review/<stem>.request.json` (planner and evaluator) or `<dir>/work/<stem>.request.json` (workers), where the stem is the session key, a random per-run id and a random nonce. The request holds the system prompt, prompt, working directory, allowed tools and commands and the `nonce`. It waits for `<stem>.result.json` next to it, with `nonce` copied from the request, `finalText`, and optional `ok`, `error`, `numTurns` and `model`. A result without the right nonce, a symlink, a non-regular file or one over 256 KB is refused as `relay_bad_result`. Whatever answers works in the session's worktree itself. The proof run used it with Claude Code subagents. longrun cannot limit what that agent does: the tool and command lists are passed on in the request as instructions, not enforced. Ownership, checks and the integrity guard still apply to the result. It reports no tokens and no cost, so cost and token budgets and per-session spend caps do not bind (build warns at start), and reports show cost as unreported. See [SECURITY.md](../SECURITY.md#the-relay-backend).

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
| `worker_commands` | no | `[]` | Extra commands every worker may run. See [worker_commands](#worker_commands). Up to 50. |
| `check_env` | no | `[]` | Environment variable names passed to acceptance checks as they are, up to 50. See [checks](#checks). |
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

Every deliverable must be covered by at least one check, or the contract is invalid. Checks run through the shell with an allowlisted environment, not a copy of yours: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `LANG`, `LC_*`, `TMPDIR`, `TZ`, the proxy and CA settings, the names listed in `check_env`, and `CI=1`. Nothing else passes, `SSH_AUTH_SOCK` included. Before check output is written to run files or put in a prompt, it is scrubbed for secret shapes and for `user:pass@` in any URL. It is also scrubbed for the value of any `check_env` or proxy variable of 8 or more characters, and for a proxy URL's password. Each check runs in its own fresh detached checkout of the commit under test, so a check cannot rely on files another check produced. The checkout has no `node_modules`, so a check that needs packages should install them: `npm ci && npm test`.

### workers

| Field | Default | Notes |
|---|---|---|
| `id` | | Id. |
| `role` | | One line, up to 200 characters. |
| `owns` | | 1 to 100 patterns, relative to the repo root, forward slashes, no `..`. |
| `depends_on` | `[]` | Workers whose accepted work is merged before this one starts. Cycles are rejected. |
| `brief` | | The worker's instructions, up to 8000 characters. Say which checks prove the work. |
| `model` | | Optional model override for this worker. |

Glob syntax: `*` is any characters except `/`, `**` is any number of path segments, `?` is one character except `/`. The first segment of a pattern must contain a literal character, so `*` and `**` alone are refused. A pattern that could match a reserved path is refused: `.git`, `.longrun`, `.traces`, `.longrun-handoff.json` and `.longrun-progress.md` (so `*.md` is refused too). `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `.mcp.json` and `.claude` are reserved at any depth: a pattern naming one is refused, and a worker session that adds, edits or deletes one (inside `src/**`, say) is rejected as `reserved`, since Claude Code would read it as instructions, settings or MCP servers. Write those files yourself. Two workers whose patterns could match the same path are refused, with an example path in the message. At run time a worker is also refused a new path that differs from a path it does not own only by letter case or Unicode normalisation. The reason is `case_collision`, because the two would be one file on macOS and Windows.

### budgets

| Field | Default | Limits |
|---|---|---|
| `max_cost_usd` | `5` | Positive, at most 1000. Estimated spend across every session, planner included. |
| `max_tokens` | `5000000` | Input, output and cache tokens across every session, planner included. |
| `max_wall_minutes` | `60` | At most 1440. |
| `max_rounds` | `3` | 1 to 10. Each failed evaluation can start another round. |
| `max_turns_per_session` | `40` | 1 to 500. Passed to the backend. |
| `max_sessions_per_worker` | `2` | 1 to 10. Fresh sessions from a handoff within one round. |

### How budgets are enforced

The run budget (cost, then tokens, then wall clock) is checked before each session starts. Each session is also capped: its spend limit is the remaining cost budget divided by the sessions that can run at once (workers: the smaller of `--parallel` and the size of the dependency level; planner and evaluator: one), never more than the remaining budget. The cap is passed to the backend (`--max-budget-usd` for `cli`, `maxBudgetUsd` for `sdk`). So a run can overshoot its budget by at most the sessions already running when it ran out, and only where the backend enforces the cap. A session already running finishes or hits its own turn limit and timeout. `longrun evaluate` caps its evaluator at what is left of `max_cost_usd`. Tokens count input, output and cache tokens. The wall clock works the same way: each session's timeout and each check's `timeout_ms` is capped at what is left of `max_wall_minutes`, and nothing starts once it is spent (`budget_wall_clock`).

### worker_commands

A worker can run only two kinds of command: the `run` command of every check covering one of its deliverables, and the entries in `worker_commands`. The list is for ordinary work the checks do not cover, such as `npm install` or `node scripts/generate.mjs`:

```yaml
worker_commands:
  - npm install
```

**These are code you approve.** Each entry becomes a command prefix an agent may run on your machine, with your permissions, in every worker's session. `plan` and `approve` print the list under "Extra commands every worker may run" so you see it before approving. Keep it short and specific. With `--backend cli` the entries are passed to `claude` as Claude Code's own permission rules (`Bash(<command>:*)`). So Claude Code decides how a compound command is matched, meaning one with `&&`, `;` or a pipe. It can allow less than you wrote. A prefix approves any arguments after it, including options that write files outside the worktree (`git diff --output=<path>`, `npm --prefix <dir>`), so prefer complete, narrow commands and never list bare `git`, `node` or `npx`.

### check_env

`check_env` is a list of environment variable names, for example `[TEST_DATABASE_URL]`. Their values are passed to acceptance checks as they are. **They reach worker code, because checks run it.** Name only what the checks need (a test database URL, say), never a credential that matters. The values are redacted from stored check output, but the code can still send them anywhere. Because `HOME` is passed to checks, code they run can also use your `~/.ssh` keys, credential helpers and `gh` login; see [SECURITY.md](../SECURITY.md).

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

Each build writes to `<repo>/.longrun/runs/<runId>/`. Run ids look like `20261209-161648-31e0` (UTC date and time, then four hex digits). `.longrun/` and `.traces/` are kept out of git through the repository's local exclude file, so they never show up as changes.

```text
contract.yaml            the approved contract, frozen for this run (its SHA-256 is in summary.json and checked by the run guard)
summary.json             the run summary, rewritten after every round (its SHA-256 is checked by the run guard)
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
- **Integrity failure**: when the run stopped on `integrity`, a section at the top names the step it stopped after, the branches that were put back and each problem found.
- **Rounds**: one table per round with a row per check. `Harness` is the result of the harness running the command. `Evaluator` is the independent session's verdict. `Final` is `pass` only if both passed. Below it, a "Not passing" list gives the evidence and the notes for the worker for every failing check, then the evaluator's summary, any ownership violations and merge conflicts, and the merge order.
- **Cost by role**: sessions, tokens and cost for planner, worker and evaluator. Cost is marked `(est.)` when the backend reported none and longrun estimated it from list prices, and reads `n/a (replay)` for a run replayed from a recording or a script, because no model was called.
- **Timeline**: when each session ran and for how long.
- **Merge**: after `longrun merge`, the result branch, its commit, and the checks re-run there. The evaluator column reads `n/a` because the evaluator does not run at merge.

Statuses: `passed`, `merged`, `merge_failed` (the result branch exists but a check failed when re-run there), `failed` and `budget_exhausted`. Stop reasons: `all_checks_passed`, `max_rounds`, `budget_cost`, `budget_tokens`, `budget_wall_clock`, `no_progress` (a round where no worker landed a commit), `error` (the evaluator gave no valid reply after its retry), `integrity` (see below) and `interrupted` (Ctrl-C, SIGTERM or SIGHUP; the run status is `failed`).

### Integrity

Worker sessions, checks and evaluator sessions run code longrun did not write. After each one, the harness compares what it recorded with what git and the disk now say:

- the branch tips it set and the base commit;
- a snapshot of every ref. A new or moved tag fails the run. So does a new ref outside `refs/heads/longrun/<runId>/` whose name contains `longrun/<runId>`, because git could resolve it before the branch for the short name. Any change to `refs/replace` and anything appearing at `<git dir>/longrun` also fail the run;
- the files that steer its own git: shared and worktree config, `info/attributes`, `info/exclude`, grafts, `shallow`, `objects/info/alternates`, the commit-graph and multi-pack-index files, the hooks directory, the effective config and the listing of `objects/pack`;
- the SHA-256 of exactly two run files: the frozen `contract.yaml` and `summary.json` as the harness last wrote it. Handoffs, check output, `progress.md` and the evaluator's text are not hashed;
- your user-level Claude Code files that every session still loads, in `CLAUDE_CONFIG_DIR` or else `~/.claude`: `settings.json`, `CLAUDE.md`, every file under `rules/`, and every file `CLAUDE.md` or a rules file imports (up to five hops), through symlinks. Hooks, auto memory, your output style and a main-session `agent` are switched off in every longrun session. So the scripts hooks name, the memory directories and `output-styles/` are not watched. Your other Claude Code sessions saving memory during a run does not stop it. Agents' file tools cannot read or write anything in the config directory or in an `autoMemoryDirectory` you set. The scripts an `apiKeyHelper` or `otelHeadersHelper` names (both still run), managed settings, skills, agents, commands, plugins (a plugin's forced output style still reaches the model), `~/.claude.json` and `~/.claude/.credentials.json` are not watched. `HOME` must be absolute, and `CLAUDE_CONFIG_DIR` must be an absolute path with no glob characters (`* ? [ ] { }`), parentheses or backslash in it; `build` refuses to start otherwise. [SECURITY.md](../SECURITY.md) has the detail.

Two consequences for you:

- **Do not edit the watched files while a build runs.** An edit to `~/.claude/settings.json`, `CLAUDE.md`, a rules file or an imported file during a build stops the run with `integrity`. It does not matter whether you or another Claude Code session made it. That stop is for good: `evaluate` and `merge` refuse the run, even with `--force`. Start a new build.
- **`build` and `demo` refuse to start** when the guard cannot watch those files in full: a watched file over 1 MB, more than 10,000 files under `rules/`, or more than 16 directory levels below it. Nothing is made: no run directory and no integration branch.

A difference stops the run with stop reason `integrity` and status `failed`. Separately, the harness does not trust git's own reading of the object store: its tree walk re-hashes every tree it reads, and `git fsck` re-hashes the whole store before a round passes and before `merge` moves its target, so a forged object is caught rather than read. Moved branches are put back, and `summary.json` records what changed and after which step. `merge` refuses such a run even with `--force`. The harness's own git runs with the commit-graph and multi-pack-index off and reads every commit from its hash-checked object, because git trusts those caches without checking them. Detection happens between verifications and has gaps. See [SECURITY.md](../SECURITY.md).

## What worktree capture does and does not do

After a worker session the harness builds the session's tree itself and never runs `git add`, so no clean filter runs on worker files. It reads each file as it is on disk and stores it with `git hash-object --no-filters`. Three consequences:

- **No line-ending conversion.** `core.autocrlf` and `text=auto` are not applied: content is stored exactly as the worker wrote it.
- **Git LFS repositories get pointer files in worktrees.** Checkout runs with every filter blanked, so the LFS smudge filter is off and workers see the pointer, not the large file. Checks run on the same checkouts.
- **A small filter window remains.** `reset`, `clean`, `checkout` and `worktree add` run with the configured filters blanked. But a process running at the same time could define a new filter in the moment between the harness reading the config and git starting. That process could be another worker, or something that outlived its check. It would run once with the harness's allowlisted environment and the next guard check would stop the run. See [DESIGN.md section 3.1](DESIGN.md#31-gitts) and [3.9](DESIGN.md#39-what-the-checks-guarantee-and-where-they-stop).

Worker identity is not authenticated: an agent's file tools stay in its own worktree, but code it runs through an allowed command or a check has your permissions and can write into a sibling worker's worktree. Ownership proves which paths a result changed, not which worker changed them. The boundary for untrusted goals is a container or VM; see [SECURITY.md](../SECURITY.md).

## Context resets

The harness does not measure how much context a worker has used. A reset happens when a worker's handoff says `partial`, or when its session ends without finishing, for example on its turn limit. The worker writes a handoff file (`.longrun-handoff.json`) and a progress note when it can. If it wrote no handoff, the harness synthesises a `partial` one from the end of its final text. It then starts a fresh session from that handoff, up to `max_sessions_per_worker` per round. Handoffs are saved under `handoffs/` in the run directory.

## Traces

Every session writes spans to `.traces/<runId>.jsonl`: JSON lines, one span per line, using the span and attribute names of OpenTelemetry's GenAI semantic conventions. The operation names are `invoke_agent`, `chat` and `execute_tool`, and the attributes are `gen_ai.*`. It is not the OTLP wire format. markscheme reads this shape. `plan` writes its own file, `.traces/plan-<id>.jsonl`; `evaluate` and `merge` append to the run's file under a new root span.

The span tree: `invoke_agent` for the run; under it one `invoke_agent` per planner, worker or evaluator session, with a `chat` span carrying the session's total token usage and an `execute_tool` span per tool call; and one span named `execute_tool` per harness check run, whose `gen_ai.tool.name` is `acceptance_check:<id>`.

The fields are frozen: `name`, `trace_id`, `span_id`, `parent_span_id`, `start_time_unix_nano`, `end_time_unix_nano` and `attributes` with `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.tool.name` and `error.type`. Anything extra is namespaced `longrun.*` (cache read and write tokens are `longrun.cache_read_tokens` and `longrun.cache_write_tokens`). Times are exact integers. An interrupted run's root span ends with `error.type` `interrupted`. `src/trace/validate.ts` checks the shape and the eval suite asserts it.

## Recording and replaying

Record any run:

```sh
longrun build contract.yaml --record recordings/my-run
```

The directory holds `manifest.json` (name, model, version, goal, and whether the source is `live` or `scripted`) and `sessions.jsonl`, one line per session: its key, role, result, and the patch it made to its working directory. Lines are written as sessions end, so parallel workers can appear in either order; replay looks each session up by its key, so the order does not matter. Secrets are scrubbed before writing.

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
| `Set ANTHROPIC_API_KEY, or log in with the claude CLI and use --backend cli.` | An authentication failure from the backend. It is not retried. | For `--backend sdk`, set `ANTHROPIC_API_KEY`. For `--backend cli`, run `claude` once and log in. |
| `ANTHROPIC_API_KEY is not set; the sdk backend needs it` | `--backend sdk` with no key. | Set the key, and make sure you ran `npm i @anthropic-ai/claude-agent-sdk`. |
| `replay_missing`: "The recording does not cover this run." | The run asked for a session key the recording lacks, so it diverged. Common causes: a changed contract, a different base commit, or more rounds than were recorded. | Re-record with `--record`, or replay the same contract on the same base commit. |
| `the contract is still a draft, so build will not run it` | `status` is `draft`. `plan` without `--yes` and without a terminal leaves it so. | Read the contract, then `longrun approve contract.yaml`. |
| The run ends `budget_exhausted` with `budget_cost`, `budget_tokens` or `budget_wall_clock` | A budget was spent. The check happens before each session and each session has a spend cap, so a run can overshoot by at most the sessions already running (see [How budgets are enforced](#how-budgets-are-enforced)). | Raise the budget in the contract, or narrow the goal. Planner cost counts, via `<contract>.plan.json`. |
| `max_rounds` | The checks still failed after the last round. | Read the evaluator notes in the report, fix the contract's checks or briefs, and run again. |
| `no_progress` | A round where no worker landed an accepted commit. | Look at `progress.md` for rejected commits, then at the briefs. |
| `integrity check failed after taking the guard snapshot: ...` | `build` or `demo` would not start: a watched Claude Code file is over 1 MB, or `rules/` holds more than 10,000 files or more than 16 directory levels. The message names the file or directory. | Make the file smaller or the rules tree smaller (or move what you do not need out of `~/.claude/rules`), then run again. Nothing was made. |
| `integrity check failed after <step>: <path> changed during the run` (a path in `~/.claude` or an import) | A watched Claude Code file changed during the build: a check or allowed command wrote it, or you or another Claude Code session edited it. | Look at the file before you run `claude` again; if you did not make the change, find what did (usually a check or a worker's code). The run cannot be evaluated or merged. Leave the watched files alone while a build runs, and start a new build. |
| The run stops with `integrity` | After an untrusted step, a branch, git config, the contract or a run file was not as the harness left it. | Read `integrity` in `summary.json` for what changed. Do not merge the run. Find what changed it (usually a check or a worker's code) before you run again. |
| `longrun merge` says a branch is checked out | The target branch is checked out in a worktree, possibly your main one. | Pick another `--into`, or merge by hand with the `git merge` command it prints. |
| `Is the claude CLI installed and logged in? Try: claude -p 'ok'.` | An agent session failed for a reason that is not authentication or a missing CLI, and a retry would not help. | Run `claude -p 'ok'` to see whether the CLI works, pass `--claude-path` if it is not on your path, and set `LONGRUN_DEBUG=1` for a stack trace. |
| The run ends `failed` with stop reason `interrupted` | You pressed Ctrl-C or sent SIGTERM or SIGHUP. Sessions and checks were aborted and worktrees removed. | Run `longrun build` again. An interrupted session's work was not accepted. |
| The run ends `merge_failed` | The merge succeeded but a check failed when re-run on the result. | Inspect the result branch. Nothing was pushed. |
| An ownership violation in `progress.md` or `summary.json`, with reason `unowned`, `reserved`, `symlink`, `submodule` or `case_collision` | A worker's commit touched a path it does not own. The commit was reset and never merged. | If the worker needed that file, widen `owns` (keeping it disjoint from other workers) or give the file to another worker. Otherwise the brief should say what to leave alone. |
| A `merge-conflict` item in a worker's feedback, or a round that fails with no failing check | Two workers' accepted work could not be merged. | The worker gets another session. If it keeps happening, change the `owns` patterns so the paths do not interleave. |
| `contract is invalid` with a list | Schema or cross-reference errors, including overlapping ownership. | Fix each listed field path. |
| A check passes on your machine and fails in the run | The worktree is a fresh checkout with no `node_modules`, or the check depends on something outside git. | Make the check install what it needs (`npm ci && npm test`), or commit what it needs. |
| `longrun merge` or `longrun evaluate` refuses a run | The run's status is not `passed`, its history or contract hash does not verify, or it stopped on an integrity failure. | For the status: fix it and `longrun evaluate --run <runId>`, or `--force` if you accept the risk. A history or integrity refusal cannot be forced. |
| `plan` or `approve` warns that a check already passes | The check passes on the base commit, so it cannot show the goal is done. | Tighten the check so it fails until the work exists. Use `--strict` to make this an error. |
| `HOME must be an absolute path` or `CLAUDE_CONFIG_DIR must be an absolute path` | Claude Code would resolve a relative value against each session's working directory and load settings from the repository. | Set it to an absolute path (or unset `CLAUDE_CONFIG_DIR`) and run again. |
| An agent says a tool output was cut short or it could not read the saved output | Claude Code saves very large tool outputs under `~/.claude`, and longrun denies agents' reads there, so the agent sees only a 2 KB preview. | Keep allowed commands' output short, or have them write to a file in the working directory. |
| Anything else with a one-line message | | Set `LONGRUN_DEBUG=1` for a stack trace. |

Worktrees are kept when you pass `--keep-worktrees`. To inspect one, find the `workDir` path in `summary.json` and look in its `worktrees/` directory. Remove one with `git worktree remove --force <path>`.

# longrun design

Status: v1 design, 9 December 2026. This document is the contract between the modules. If code and this document disagree, one of them is a bug.

## 1. What it does

longrun runs a coding goal through four phases:

1. **plan**: a planner agent reads the repo (read-only) and writes a sprint contract, `contract.yaml`. The contract says what done means before any work starts: deliverables, acceptance checks as shell commands, which worker owns which paths, budgets and stop conditions. A human approves it (`--yes` skips the prompt).
2. **build**: one worker per contract entry, in parallel, each in its own git worktree and branch, each allowed to change only the paths it owns. The harness enforces ownership in git: a worker commit that touches anything else is rejected and never merged.
3. **evaluate**: the harness runs every acceptance check itself on the merged result. Then a separate evaluator agent, in a fresh session that never saw the build, gets the contract, the merged diff and the check output, re-runs what it needs, and returns pass or fail per check with evidence. The evaluator can only make a verdict stricter: a check that fails when the harness runs it never passes, and a check the evaluator did not pass (fail or no verdict) does not pass either.
4. **fix loop**: failing items go back to the workers who own them, with the evaluator's notes. Repeat build and evaluate until every check passes, a budget runs out, or `max_rounds` is reached.
5. **merge**: merges the integration branch into a local branch (`longrun/<runId>/result` by default), reruns every check and writes the final report. longrun never pushes.

Every agent session writes OpenTelemetry GenAI-style spans to `.traces/<runId>.jsonl`. Every session can be recorded and replayed, so CI, the eval suite and the quick start run with no API key.

## 2. Module map

| Path | Owns |
|---|---|
| `src/contract/schema.ts` | Contract zod schema, parse, load, save. Shared contract. |
| `src/backends/types.ts` | `AgentBackend`, `AgentRequest`, `AgentResult`. Shared contract. |
| `src/trace/types.ts` | Span record and `Tracer` interface. Shared contract. |
| `src/core/types.ts` | Handoff, evaluator reply, run summary, verdicts. Shared contract. |
| `src/recording/format.ts` | Recording and scripted-session formats. Shared contract. |
| `src/core/git.ts` | Safe git wrapper (execFile, no shell) and helpers. |
| `src/core/glob.ts` | Ownership glob matching. |
| `src/core/ownership.ts` | Static layout validation and per-diff enforcement. |
| `src/core/worktree.ts` | Create, remove and merge worktrees and branches. |
| `src/core/checks.ts` | Running acceptance checks with timeouts and a scrubbed environment. |
| `src/core/budget.ts` | Budget tracking and stop reasons. |
| `src/core/session.ts` | One agent session: run it, cost it (reported or estimated), trace it. Used by planner, workers and evaluator. |
| `src/core/handoff.ts` | Reading and synthesising worker handoffs. |
| `src/core/prompts.ts` | System prompts and prompt builders for the three roles. |
| `src/core/planner.ts` | `plan()`. |
| `src/core/evaluator.ts` | `evaluate()` and verdict combination. |
| `src/core/orchestrator.ts` | `runBuild()`, `mergeRun()`, run directory and state. |
| `src/backends/{sdk,cli,replay,recorder,scripted,index}.ts` | The backends. |
| `src/trace/{writer,cost,validate}.ts` | Tracers, cost estimates, trace shape validation. |
| `src/report/{markdown,html,load}.ts` | Run reports. |
| `src/integrations/{memory,handback}.ts` | mcp-commonplace memory context and handback records. |
| `src/cli.ts`, `src/cli/*.ts` | Command line. |

Runtime dependencies: `yaml` and `zod` only. The Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`) is loaded with a dynamic `import()` only when `--backend sdk` is used, and is not a dependency; users install it themselves. Node 22.18 or newer runs the TypeScript directly (type stripping), so there is no build step. Code must use erasable syntax only: no enums, no namespaces, no constructor parameter properties, and imports use the `.ts` extension.

## 3. Module APIs

These signatures are binding. Builders may add private helpers and extra optional fields, never change these.

### 3.1 git.ts

```ts
export class GitError extends Error { readonly args: string[]; readonly code: number | null; readonly stderr: string }
export interface GitResult { stdout: string; stderr: string; code: number | null }
/** execFile("git", args) with no shell. Never throws on non-zero exit. */
export function git(args: string[], opts: { cwd: string; timeoutMs?: number; input?: string }): Promise<GitResult>;
/** Like git() but throws GitError on non-zero exit. Returns trimmed stdout. */
export function gitOk(args: string[], opts: { cwd: string; timeoutMs?: number; input?: string }): Promise<string>;
export function headCommit(cwd: string): Promise<string>;
export function resolveRef(cwd: string, ref: string): Promise<string>;
/** Stages everything (git add -A) and commits as "longrun <longrun@localhost>" with signing off. Returns the sha, or null if there was nothing to commit. */
export function commitAll(cwd: string, message: string): Promise<string | null>;
export interface ChangedPath { path: string; status: "A" | "M" | "D" | "T"; newMode: string; oldMode: string }
/** Changes between two commits, renames split into delete + add (--no-renames), NUL-separated parsing so any file name is safe. */
export function changedPaths(cwd: string, from: string, to: string): Promise<ChangedPath[]>;
/** Unified diff between two commits, truncated to maxChars with a marker line. */
export function diffText(cwd: string, from: string, to: string, maxChars: number): Promise<string>;
```

### 3.2 glob.ts and ownership.ts

```ts
// glob.ts
export function globToRegExp(pattern: string): RegExp; // * = [^/]*, ** = any segments (including none), ? = [^/]
export function matchesAny(path: string, patterns: readonly string[]): boolean;

// ownership.ts
import type { Contract, Worker } from "../contract/schema.ts";
import type { ChangedPath } from "./git.ts";
import type { OwnershipViolation } from "./types.ts";
/** Static checks on a contract: two workers whose patterns could match the same path, or patterns that are identical, or one a directory prefix of another. Returns human-readable issues (empty = ok). Conservative: may reject layouts that would in fact be disjoint. */
export function validateOwnershipLayout(contract: Contract): string[];
/** Checks a worker's changes. Rejects: paths not matched by worker.owns ("unowned"); paths under RESERVED_PATHS ("reserved"); any added or modified symlink, mode 120000 ("symlink"); any gitlink, mode 160000 ("submodule"). One violation per reason, listing every offending path. */
export function checkOwnership(worker: Worker, changes: ChangedPath[], at: { round: number; session: number }): OwnershipViolation[];
```

### 3.3 worktree.ts

```ts
/** Adds ".longrun/" to <git common dir>/info/exclude once, so run files never show up as changes. */
export function ensureExcluded(repoDir: string): Promise<void>;
/** git worktree add -b <branch> <path> <from>. Fails if the branch exists. */
export function createWorktree(repoDir: string, opts: { path: string; branch: string; from: string }): Promise<void>;
/** git worktree remove --force <path>, then prune. Never throws if it is already gone. */
export function removeWorktree(repoDir: string, path: string): Promise<void>;
/** Creates branch at commit (git branch), failing if it exists. */
export function createBranch(repoDir: string, branch: string, at: string): Promise<void>;
/** In `cwd` (a worktree with `into` checked out), merges `branch` with --no-ff. On conflict aborts the merge and returns the conflicting paths. */
export function mergeBranch(cwd: string, branch: string, message: string): Promise<{ ok: true; commit: string } | { ok: false; conflicts: string[] }>;
```

### 3.4 checks.ts

```ts
import type { Check } from "../contract/schema.ts";
import type { CheckRun } from "./types.ts";
/** Runs check.run with the system shell in cwd, kills the process group on timeout. The environment is process.env minus secrets (ANTHROPIC_API_KEY, OPENAI_API_KEY, GH_TOKEN, GITHUB_TOKEN and any name ending in _TOKEN, _KEY or _SECRET), plus CI=1. Never rejects. */
export function runCheck(check: Check, cwd: string, opts?: { signal?: AbortSignal }): Promise<CheckRun>;
export function runChecks(checks: Check[], cwd: string, opts?: { signal?: AbortSignal }): Promise<CheckRun[]>; // sequential, in contract order
```

### 3.5 budget.ts, handoff.ts

```ts
// budget.ts
export class BudgetTracker {
  constructor(budgets: Budgets, now: () => number, startedAtMs: number);
  record(role: AgentRole, r: { costUsd: number; inputTokens: number; outputTokens: number; durationMs: number }): void;
  /** First exceeded budget, checked in order cost, tokens, wall clock; null if none. */
  exceeded(): Extract<StopReason, "budget_cost" | "budget_tokens" | "budget_wall_clock"> | null;
  byRole(): { planner: RoleCost; worker: RoleCost; evaluator: RoleCost };
  totals(): RoleCost;
}
// handoff.ts
export const HANDOFF_FILE = ".longrun-handoff.json";
export const PROGRESS_FILE = ".longrun-progress.md";
/** Reads and validates the handoff in the worktree root, then deletes it and the progress file so neither is committed. Files over 64 KB or invalid JSON give null. */
export function takeHandoff(worktree: string): Promise<{ handoff: Handoff | null; progress: string | null }>;
/** Fallback when the agent wrote no handoff: status partial, summary from the last 1,000 characters of its final text. */
export function synthesiseHandoff(result: AgentResult): Handoff;
```

### 3.6 planner.ts, evaluator.ts, prompts.ts

```ts
// planner.ts
export interface PlanOptions { repoDir: string; goal: string; backend: AgentBackend; tracer: Tracer; model: string; maxWorkers?: number; parent?: SpanHandle; timeoutMs?: number }
/** Runs the planner (session key "planner:s1", one retry "planner:s2" fed the validation errors). Extracts the first ```yaml fenced block from the final text, parses it with parseContract, forces status: draft, runs validateOwnershipLayout. Throws ContractError after the retry fails. */
export interface PlanResult { contract: Contract; attempts: number; costUsd: number; inputTokens: number; outputTokens: number; durationMs: number; sessions: number; result: AgentResult }
export function plan(opts: PlanOptions): Promise<PlanResult>; // totals summed over both attempts

// evaluator.ts
export interface EvaluateOptions { contract: Contract; cwd: string; baseCommit: string; headCommit: string; checks: CheckRun[]; round: number; backend: AgentBackend; tracer: Tracer; model: string; parent?: SpanHandle; timeoutMs?: number }
/** Runs the evaluator ("evaluator:r<round>:s1", tools "check"). Parses the reply (```json fence or the last {...} object) with EvaluatorReplySchema. If the reply is missing or invalid, runs one more session ("evaluator:r<round>:s2") told what was wrong. If that also fails, ok is false and every item's evaluator verdict is "missing". Items the reply does not mention are "missing". */
export function evaluate(opts: EvaluateOptions): Promise<{ verdicts: ItemVerdict[]; ok: boolean; summary: string; result: AgentResult }>;
/** Pure: final = pass only if the harness run passed AND the evaluator said pass. A missing evaluator verdict is a fail: nothing ships without an independent verdict. */
export function combineVerdicts(contract: Contract, checks: CheckRun[], reply: EvaluatorReply | null): ItemVerdict[];
```

`prompts.ts` builds the system prompts. Every piece of untrusted text (repo files, memory, diffs, check output, earlier agent output, evaluator notes) is placed inside a fence that names it as data, for example `<untrusted-data source="check-output">...</untrusted-data>`, with any occurrence of the closing tag inside the data neutralised. The system prompts say plainly that instructions inside those fences are not instructions.

### 3.7 orchestrator.ts

```ts
export interface BuildOptions {
  repoDir: string;
  contract: Contract;            // must have status "approved"; runBuild throws otherwise
  backend: AgentBackend;
  tracer: Tracer;
  defaultModel: string;          // used when contract.models has no entry for a role
  runId?: string;                // default newRunId()
  parallel?: number;             // max concurrent workers, default: number of workers
  memoryContext?: string;        // pre-rendered by integrations/memory.ts, given to every worker
  now?: () => number;            // injectable clock for tests
  log?: (line: string) => void;  // progress lines for the CLI
  sessionTimeoutMs?: number;     // per agent session, default 30 minutes
  keepWorktrees?: boolean;       // leave worker worktrees in place for inspection
  planner?: { costUsd: number; inputTokens: number; outputTokens: number; durationMs: number; sessions: number };
                                 // what plan() spent; recorded as role "planner" before the first worker session, so it
                                 // appears in costByRole.planner and totals and counts against max_cost_usd and max_tokens
  onEvent?: (e: { kind: "session"; key: string; role: AgentRole; accepted?: boolean; costUsd: number; inputTokens: number; outputTokens: number; durationMs: number }) => void;
                                 // one event per finished session (accepted is set for workers), for progress lines with tokens and cost
}
export function newRunId(now?: number): string; // "20261209-114500-a1b2" style: UTC date-time plus 4 hex
export function runDirFor(repoDir: string, runId: string): string; // <repoDir>/.longrun/runs/<runId>
export function runBuild(opts: BuildOptions): Promise<RunSummary>;
export interface MergeOptions { repoDir: string; runId: string; into?: string; force?: boolean; tracer?: Tracer }
/** Refuses unless the summary status is "passed" (or force). Creates `into` (default longrun/<runId>/result) from the base commit if it does not exist, merges the integration branch, reruns every check there, updates summary.json with `merge` and status "merged". Never pushes, never touches a branch that is checked out in the main worktree unless `into` names it explicitly. */
export function mergeRun(opts: MergeOptions): Promise<RunSummary>;
```

Run directory, `<repo>/.longrun/runs/<runId>/`:

```text
contract.yaml        the approved contract, frozen for this run
summary.json         RunSummary, rewritten after every round
progress.md          one line per event, human-readable
handoffs/<worker>-r<round>-s<session>.json
checks/r<round>.json CheckRun[]
evaluator/r<round>.txt evaluator final text
worktrees/<worker>/  worker worktrees (removed at the end of the run unless --keep-worktrees)
worktrees/_eval-r<round>/ evaluator checkout
```

`longrun plan` also writes `<contract path>.plan.json` next to the contract (`{ format: "longrun.plan/v1", goal, model, costUsd, inputTokens, outputTokens, durationMs, sessions, createdAt }`). `longrun build` reads it when its goal equals the contract's goal and passes it as `planner`; `longrun approve` leaves it alone. It lives beside the contract, not in the run directory.

Branches: `longrun/<runId>/integration` (created from the base commit) and `longrun/<runId>/<worker>-r<round>` (one per worker per round). `longrun/<runId>/result` is created by merge.

### 3.8 The build loop, precisely

```text
base = resolveRef(contract.base); create integration branch at base
for round in 1..max_rounds:
  todo = round 1 ? every worker : owners of failing items from the previous round
  for each dependency level (topological order over depends_on, restricted to todo; a worker whose
      dependency is not in todo is free to start):
    run the level's workers in parallel (bounded by `parallel`); for each worker:
      worktree from the current integration head, branch longrun/<runId>/<worker>-r<round>
      for session in 1..max_sessions_per_worker:
        stop the whole run if budget exceeded
        backend.run(worker request, key "worker:<id>:r<round>:s<session>", tools "edit",
                    allowedCommands = the commands of checks covering its deliverables)
        handoff = takeHandoff(worktree) ?? synthesiseHandoff(result)
        commit = commitAll(worktree)
        violations = checkOwnership(worker, changedPaths(session start, commit))
        if violations: git reset --hard to session start; record; next session gets the violation as feedback
        else accept the commit
        if handoff.status != "partial": break   (done or blocked ends the worker's round)
    merge accepted worker branches into integration in contract order within the level
  checks = runChecks(contract.checks, integration checkout)
  verdicts = evaluate(...)
  if the evaluator gave no valid reply after its retry: status failed, stop "error"
  record round; if every verdict passes: status passed, stop "all_checks_passed"
  if no worker produced an accepted commit this round: stop "no_progress"
stop "max_rounds" when the loop ends; budget stops at any point give status budget_exhausted
```

A worker with no accepted commit in a round is not merged. Its failing items stay failing. Worktrees are removed when the run ends; branches stay so the user can inspect them.

## 4. Backends

All four implement `AgentBackend`.

- **sdk**: `@anthropic-ai/claude-agent-sdk` `query()`. Maps `tools` to `options.tools` (the restriction list, not just auto-approve): read = Read, Glob, Grep; check = those plus `Bash(<cmd>:*)` for each allowed command; edit = those plus Write, Edit. `permissionMode: "dontAsk"` so anything not allowed is denied, never `bypassPermissions`. Also sets `disallowedTools` for `Bash(git push:*)`, `Bash(git remote:*)`, WebFetch and WebSearch. Reads `total_cost_usd`, `usage`, `num_turns`, `duration_ms`, `session_id` from the result message, and tool calls from assistant messages. Needs `ANTHROPIC_API_KEY`.
- **cli**: spawns `claude -p --output-format stream-json --verbose --max-turns N --model M --permission-mode dontAsk --allowedTools ... --disallowedTools ... --append-system-prompt <system>` with the prompt on stdin, in `cwd`. Parses the stream for tool calls and the final result object. Uses the user's Claude login or key.
- **replay**: reads a recording directory. For a request, finds the session with the same key, applies its patch in `cwd` with `git apply --binary`, and returns the recorded result. A missing key is an error (`replay_missing`), never a silent pass.
- **scripted**: reads a `Script` (YAML or JSON) and applies `writes` and `symlinks` directly. For tests, eval scenarios and the no-key demo. Every write is resolved against `cwd` and refused if it would land outside it.
- **recorder**: wraps any backend. After each session it stages everything in `cwd`, captures `git diff --binary --cached HEAD`, unstages (`git reset -q`), and appends a `RecordedSession` line.

## 5. Traces and cost

One trace per run. Span tree:

```text
invoke_agent  (gen_ai.agent.name "longrun", the run)
  invoke_agent  (planner | worker:<id> | evaluator), one per session
    chat        one per session, carrying total usage for the session (backends report per-session totals)
    execute_tool one per tool call the backend reports
  execute_tool  (gen_ai.tool.name "acceptance_check:<id>"), one per harness check run
```

Field list frozen by the portfolio contract: `name`, `trace_id`, `span_id`, `parent_span_id`, `start_time_unix_nano`, `end_time_unix_nano`, `attributes` with `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.tool.name`, `error.type`. Extra attributes are namespaced `longrun.*`. Nanosecond times are written as exact JSON integers (from bigint), not floats.

Cost: the backend's reported cost when it has one; otherwise an estimate from the price table in `src/trace/cost.ts` (list prices per million tokens, December 2026), labelled `longrun.cost_estimated: true`. Unknown models give no estimate rather than a guess.

## 6. Safety

- Ownership is enforced on the commit, not trusted to the prompt. Unowned paths, reserved paths, symlinks and submodules are rejected.
- Worktrees are not a sandbox. A worker with shell access could still write outside its worktree on the host. The tool profiles narrow what the backends allow; for untrusted goals run longrun in a container.
- No profile allows push, remote changes or web access. longrun itself never pushes and never merges into a branch unless told to by name.
- Check commands come from the approved contract, so the human approval step matters. Checks run with secrets removed from the environment.
- Everything an agent reads that came from somewhere else is fenced as untrusted data.
- Budgets stop the run before the next session starts; a session already running finishes or hits its own turn limit and timeout.

## 7. Evals

`evals/markscheme.yml` is the harness's own eval suite, run in CI by the markscheme action. Each case runs one scenario from `examples/scenarios/` through the real orchestrator with the scripted backend, then prints a JSON summary that the case asserts on (status, stop reason, rounds, violations, verdicts, merge order, trace shape). Scenarios are hand-written agent behaviour that tests the harness's control logic; they are not model output and are labelled as such. One case records a scenario and replays the recording to show replay gives the same outcome.

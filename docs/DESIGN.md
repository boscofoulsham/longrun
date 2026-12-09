# longrun design

Status: v1 design, 9 December 2026. This document is the contract between the modules. If code and this document disagree, one of them is a bug.

## 1. What it does

longrun runs a coding goal through four phases:

1. **plan**: a planner agent reads the repo (read-only) and writes a sprint contract, `contract.yaml`. The contract says what done means before any work starts: deliverables, acceptance checks as shell commands, which worker owns which paths, budgets and stop conditions. A human approves it (`--yes` skips the prompt).
2. **build**: one worker per contract entry, in parallel, each in its own git worktree and branch, each allowed to change only the paths it owns. Workers control file contents and nothing else: after each session the harness takes the worktree's tree, checks it in git against the worker's ownership, and commits it itself on top of the session's start. Work that touches anything else is rejected and never merged; commits and history the worker made are discarded.
3. **evaluate**: the harness runs every acceptance check itself on the merged result. Then a separate evaluator agent, in a fresh session that never saw the build, gets the contract, the merged diff and the check output, re-runs what it needs, and returns pass or fail per check with evidence. The evaluator can only make a verdict stricter: a check that fails when the harness runs it never passes, and a check the evaluator did not pass (fail or no verdict) does not pass either.
4. **fix loop**: failing items go back to the workers who own them, with the evaluator's notes. Repeat build and evaluate until every check passes, a budget runs out, or `max_rounds` is reached.
5. **merge**: re-verifies the integration branch from git, merges it into a local branch (`longrun/<runId>/result` by default) with the merge base pinned to the run's base, reruns every check and writes the final report. longrun never pushes.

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
| `src/core/checks.ts` | Running acceptance checks with timeouts, an allowlisted environment and scrubbed output. |
| `src/core/budget.ts` | Budget tracking and stop reasons. |
| `src/core/session.ts` | One agent session: run it, cost it (reported or estimated), trace it. Used by planner, workers and evaluator. |
| `src/core/integrity.ts` | The run guard that verifies refs, git config and run files after every untrusted step, the tree-to-tree check of each harness merge, and history verification for evaluate and merge. |
| `src/core/run-dir.ts` | Run directory and work directory layout, loading a run with its contract hash checked, and pinned check runs (one fresh checkout per check). |
| `src/core/evaluate-run.ts`, `src/core/merge-run.ts` | `longrun evaluate` and `longrun merge`, re-exported from the orchestrator. |
| `src/core/fs.ts` | Small shared file helpers (exists, atomic write, JSON). |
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
/** gitDir: the admin dir of a worktree the harness created; git then runs with --git-dir=<gitDir> --work-tree=<cwd>. */
export interface GitOptions { cwd: string; timeoutMs?: number; input?: string; gitDir?: string }
/** execFile("git", args) with no shell. Never throws on non-zero exit. */
export function git(args: string[], opts: GitOptions): Promise<GitResult>;
/** Like git() but throws GitError on non-zero exit. Returns trimmed stdout. */
export function gitOk(args: string[], opts: GitOptions): Promise<string>;
export function headCommit(cwd: string, gitDir?: string): Promise<string>;
export function resolveRef(cwd: string, ref: string): Promise<string>;
/** Stages everything (git add -A) and commits as "longrun <longrun@localhost>" with signing off. Returns the sha, or null if there was nothing to commit. Used by the demo, not by the build. */
export function commitAll(cwd: string, message: string, gitDir?: string): Promise<string | null>;
export interface CommitObject { sha: string; tree: string; parents: string[]; committer: string; message: string }
/** Reads a commit from its object (git cat-file) and checks that its bytes hash to its id and that rev-parse <sha>^{tree} agrees. Throws GitError otherwise. */
export function readCommit(cwd: string, rev: string): Promise<CommitObject>;
/** The root tree of a commit, from readCommit. */
export function verifiedTree(cwd: string, rev: string): Promise<string>;
export interface ChangedPath { path: string; status: "A" | "M" | "D" | "T"; newMode: string; oldMode: string }
/** Changes between two trees (full ids): git diff-tree -r --raw -z --no-renames, renames split into delete + add, NUL-separated parsing so any file name is safe. */
export function changedTreePaths(cwd: string, fromTree: string, toTree: string): Promise<ChangedPath[]>;
/** changedTreePaths of the two commits' verified trees. Never a commit-to-commit diff. */
export function changedPaths(cwd: string, from: string, to: string): Promise<ChangedPath[]>;
/** Unified diff between the verified trees of two commits, truncated to maxChars with a marker line. */
export function diffText(cwd: string, from: string, to: string, maxChars: number): Promise<string>;
/** git add -A then git write-tree in a harness worktree: the worktree's content as a tree, with no commit and no history. */
export function worktreeTree(cwd: string, gitDir: string): Promise<string>;
/** git commit-tree as longrun, message on stdin. */
export function commitTree(cwd: string, tree: string, parents: string[], message: string): Promise<string>;
/** git update-ref refs/heads/<branch> <to> <expected>: a compare-and-swap; null expected means create. */
export function moveBranch(repoDir: string, branch: string, to: string, expected: string | null): Promise<void>;
/** The commit refs/heads/<branch> points at, or null. */
export function branchCommit(repoDir: string, branch: string): Promise<string | null>;
/** Environment names that never reach a harness git command: ANTHROPIC_API_KEY, OPENAI_API_KEY, GH_TOKEN, GITHUB_TOKEN and any name ending in _TOKEN, _KEY, _SECRET or _PASSWORD. */
export function isSecretEnvName(name: string): boolean;
export function withoutSecrets(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
```

Every harness git command runs with `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null -c core.commitGraph=false -c core.multiPackIndex=false -c gc.auto=0 -c maintenance.auto=false`, with secrets removed from the environment, with variables that redirect git (`GIT_DIR`, `GIT_INDEX_FILE`, `GIT_REPLACE_REF_BASE` and the like) removed, and with `GIT_NO_REPLACE_OBJECTS=1`. The commit-graph and multi-pack-index are caches git trusts without checking them against the objects: a forged commit-graph once made `git diff` see a clean root tree for a commit while merge-tree used the real one, so the harness reads every commit from its object, and diffs trees it resolved itself, never commits. Commands on a worker, check or evaluator worktree pass the admin dir recorded when the harness created it, so a `.git` file replaced inside the worktree is never read.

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
/** Adds ".longrun/" and ".traces/" to <git common dir>/info/exclude once, so run files never show up as changes. */
export function ensureExcluded(repoDir: string): Promise<void>;
/** A worktree the harness created and the admin dir (<common>/worktrees/<name>) read once at creation. */
export interface WorktreeInfo { path: string; gitDir: string }
/** git worktree add -b <branch> <path> <from>. Fails if the branch or the path exists. */
export function createWorktree(repoDir: string, opts: { path: string; branch: string; from: string }): Promise<WorktreeInfo>;
/** git worktree add --detach <path> <commit>, for checks and the evaluator. Takes a full sha only. */
export function addDetachedWorktree(repoDir: string, opts: { path: string; commit: string }): Promise<WorktreeInfo>;
/** Rewrites <path>/.git as "gitdir: <gitDir>" if anything replaced it. True when it had to. */
export function restoreGitfile(wt: WorktreeInfo): Promise<boolean>;
/** Deletes the worktree directory and its admin dir, then prunes. Reads nothing inside the worktree. Refuses the main worktree and paths that are not worktrees. Never throws if it is already gone. */
export function removeWorktree(repoDir: string, path: string, opts?: { gitDir?: string }): Promise<void>;
/** Creates branch at commit (git branch), failing if it exists. */
export function createBranch(repoDir: string, branch: string, at: string): Promise<void>;
/** git merge-tree --write-tree --merge-base=<mergeBase>, then commit-tree with parents [ours, theirs], as longrun. The base is
 *  always pinned by the caller, never chosen by git from the commits' history. Directory rename detection is off. No worktree,
 *  no index, moves no ref. On conflict returns the conflicting paths and creates nothing. Full shas only. */
export function mergeCommits(repoDir: string, ours: string, theirs: string, message: string, mergeBase: string): Promise<{ ok: true; commit: string; tree: string } | { ok: false; conflicts: string[] }>;
/** The tree mergeCommits would commit, or the conflicting paths. Used to recompute merges when verifying history. */
export function mergeTree(repoDir: string, ours: string, theirs: string, mergeBase: string): Promise<{ ok: true; tree: string } | { ok: false; conflicts: string[] }>;
```

### 3.4 checks.ts and integrity.ts

```ts
// checks.ts
import type { Check } from "../contract/schema.ts";
import type { CheckRun } from "./types.ts";
export interface RunCheckOptions { signal?: AbortSignal; env?: readonly string[] }
/** Runs check.run with the system shell in cwd, kills the process group on timeout or abort. The environment is an allowlist
 *  (PATH, HOME, USER, LOGNAME, SHELL, TERM, LANG, LC_*, TMPDIR, TZ, the proxy and CA variables agents get), the names in
 *  opts.env (the contract's check_env) as they are, and CI=1; nothing else, SSH_AUTH_SOCK included. outputTail is scrubbed
 *  before it is returned: anything shaped like a credential (scrubSecrets) and the value of every check_env variable of 8 or
 *  more characters is replaced. Never rejects. */
export function runCheck(check: Check, cwd: string, opts?: RunCheckOptions): Promise<CheckRun>;

// integrity.ts
export class IntegrityError extends Error { readonly step: string; readonly problems: string[] }
/** What one run expects: branch tips the harness set, the base commit, every ref (see below), the git config snapshot and run
 *  file hashes. The config snapshot fingerprints <common>/config, config.worktree, info/attributes, info/exclude, info/grafts,
 *  shallow, objects/info/alternates, objects/info/commit-graph, objects/info/commit-graphs/, objects/pack/multi-pack-index,
 *  the hooks directory, any directory core.hooksPath names, the effective config with includes resolved, and the admin files
 *  of worktrees the harness created (trackWorktree). With runId, the guard fails on any new or moved ref outside
 *  refs/heads/longrun/<runId>/ whose name contains longrun/<runId> (a tag, remote-tracking or refs/longrun/ ref that git
 *  would resolve before the branch for the short name), on any tag created or moved, on any change to refs/replace and on
 *  anything appearing at <common>/longrun. */
export interface RunGuardOptions { runId?: string }
export class RunGuard {
  static create(repoDir: string, baseCommit: string, opts?: RunGuardOptions): Promise<RunGuard>;
  expectBranch(branch: string, sha: string): void; forgetBranch(branch: string): void; expected(branch: string): string | undefined;
  expectFile(path: string, sha256: string): void;
  trackWorktree(adminDir: string): Promise<void>; untrackWorktree(adminDir: string): void;
  problems(): Promise<string[]>;
  verify(step: string): Promise<void>;          // throws IntegrityError
  restoreBranches(): Promise<string[]>;         // compare-and-swap each moved branch back; refs only, no checkout
}
export function harnessMergeMessage(m: { runId: string; workerId: string; round: number; contractSha256: string }): string;
/** The harness's own commit of one accepted worker session: trailers as a merge's plus Longrun-Session. */
export function workerCommitMessage(m: { runId: string; workerId: string; round: number; session: number; contractSha256: string }): string;
/** One harness merge checked tree to tree: diff(base, theirs) (the worker's accepted work) and diff(ours, merged) (what the merge
 *  changes on the integration branch) both pass checkOwnership for the worker, and diff(ours, merged) touches only paths
 *  diff(base, theirs) touches. base is the pinned merge base. Returns the problems (empty = ok). */
export function mergeProblems(repoDir: string, worker: Worker, m: { base: string; ours: string; theirs: string; merged: string }): Promise<string[]>;
/** From git alone, every commit read from its hash-checked object: every first-parent commit in base..head is a longrun merge
 *  with exactly two parents, committed by longrun, with this run's Longrun-Run, a contract worker's Longrun-Worker and the
 *  contract's Longrun-Contract-Sha256 trailers. Its second parent is a chain of at most max_sessions_per_worker single-parent
 *  longrun commits of that worker (workerCommitMessage trailers) that starts from a commit on the first-parent chain at or
 *  before the first parent: the pinned merge base. The merge's tree equals mergeTree(p1, p2, pinned base), and mergeProblems
 *  finds nothing. The chain equals the merges, and the merged worker commits, summary.json recorded. Returns the problems
 *  (empty = ok); a commit that cannot be read safely is a problem. */
export function verifyRunHistory(repoDir: string, run: HistoryRun): Promise<string[]>;
```

The contract's top-level `check_env: [NAME, ...]` (default `[]`, each a valid environment variable name) lists the extra variables acceptance checks get. They are passed to checks as they are; they reach worker code, because checks run it. Name only what the checks need (a test database URL, say), never a credential that matters. Their values are redacted from stored check output, but the code can still send them anywhere.

### 3.5 budget.ts, handoff.ts

```ts
// budget.ts
export class BudgetTracker {
  constructor(budgets: Budgets, now: () => number, startedAtMs: number);
  record(role: AgentRole, r: { costUsd: number; inputTokens: number; outputTokens: number; cacheTokens: number; durationMs: number }): void;
  /** Work done outside the run's sessions (the planner's), with its own session count. */
  addRole(role: AgentRole, r: RoleCost): void;
  /** What is left of max_cost_usd, never below 0: the base of every session's spend cap. */
  remainingCostUsd(): number;
  /** First exceeded budget, checked in order cost, tokens (input, output and cache), wall clock; null if none. */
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
export interface PlanOptions { repoDir: string; goal: string; backend: AgentBackend; tracer: Tracer; model: string; maxWorkers?: number; parent?: SpanHandle; timeoutMs?: number; hooks?: SessionHooks;
  maxBudgetUsd?: number }  // budget for planning: each planner session's spend cap is what is left of it
/** Runs the planner (session key "planner:s1", one retry "planner:s2" fed the validation errors). Extracts the first ```yaml fenced block from the final text, parses it with parseContract, forces status: draft, runs validateOwnershipLayout. Throws ContractError after the retry fails. */
export interface PlannerSpend { costUsd: number; inputTokens: number; outputTokens: number; cacheTokens: number; durationMs: number; sessions: number }
export interface PlanResult extends PlannerSpend { contract: Contract; attempts: number; result: AgentResult }
export function plan(opts: PlanOptions): Promise<PlanResult>; // totals summed over both attempts

// evaluator.ts
export interface EvaluateOptions { contract: Contract; cwd: string; gitDir?: string; baseCommit: string; headCommit: string; checks: CheckRun[]; round: number; backend: AgentBackend; tracer: Tracer; model: string; parent?: SpanHandle; timeoutMs?: number;
  hooks?: SessionHooks }  // clock, cost estimate, budget check, spend cap and interrupt signal from the orchestrator
/** Runs the evaluator ("evaluator:r<round>:s1", tools "check"). Parses the reply (```json fence or the last {...} object) with EvaluatorReplySchema. If the reply is missing or invalid, runs one more session ("evaluator:r<round>:s2") told what was wrong. If that also fails, ok is false and every item's evaluator verdict is "missing". Items the reply does not mention are "missing". */
export function evaluate(opts: EvaluateOptions): Promise<{ verdicts: ItemVerdict[]; ok: boolean; summary: string; result: AgentResult }>;
/** Pure: final = pass only if the harness run passed AND the evaluator said pass. A missing evaluator verdict is a fail: nothing ships without an independent verdict. */
export function combineVerdicts(contract: Contract, checks: CheckRun[], reply: EvaluatorReply | null): ItemVerdict[];
```

`prompts.ts` builds the system prompts. Every piece of untrusted text (repo files, memory, diffs, check output, earlier agent output, evaluator notes) is placed inside a fence that names it as data. The fence tag carries a random nonce chosen for that one prompt, for example `<untrusted-data-7f3a9c source="check-output">...</untrusted-data-7f3a9c>`; the first line of the prompt and the system prompt name the exact tag, so text inside the data cannot know how to close it. Anything inside the data that reads as a fence tag (any spacing, case or suffix, Unicode lookalikes folded) is neutralised as well. The system prompts say plainly that instructions inside those fences are not instructions. Only text embedded in prompts is fenced: files and command output an agent reads during its own session are not.

`session.ts` runs every agent session (`runAgentSession`). Its `SessionHooks` carry the budget check (`beforeSession`), accounting (`afterSession`), the spend cap (`sessionBudgetUsd`, set as `AgentRequest.maxBudgetUsd`) and the interrupt signal (set as `AgentRequest.signal`).

### 3.7 orchestrator.ts, evaluate-run.ts, merge-run.ts, run-dir.ts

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
  planner?: { costUsd: number; inputTokens: number; outputTokens: number; cacheTokens?: number; durationMs: number; sessions: number };
                                 // what plan() spent; recorded as role "planner" before the first worker session, so it
                                 // appears in costByRole.planner and totals and counts against max_cost_usd and max_tokens
  onEvent?: (e: { kind: "session"; key: string; role: AgentRole; accepted?: boolean; costUsd: number; inputTokens: number; outputTokens: number; durationMs: number }) => void;
                                 // one event per finished session (accepted is set for workers), for progress lines with tokens and cost
  signal?: AbortSignal;          // interrupt (Ctrl-C): no new session or check starts, running ones are aborted through
                                 // AgentRequest.signal and the check's signal, worktrees are removed, spans end and the run
                                 // ends with status "failed" and stopReason "interrupted"
}
export function newRunId(now?: number): string; // "20261209-114500-a1b2" style: UTC date-time plus 4 hex
export function runDirFor(repoDir: string, runId: string): string; // <repoDir>/.longrun/runs/<runId> (run-dir.ts, re-exported)
export function runBuild(opts: BuildOptions): Promise<RunSummary>;
// evaluate-run.ts and merge-run.ts, both re-exported from orchestrator.ts
export function evaluateRun(opts: { repoDir: string; runId: string; backend: AgentBackend; tracer: Tracer; defaultModel: string; signal?: AbortSignal }): Promise<RoundRecord>;
export interface MergeOptions { repoDir: string; runId: string; into?: string; force?: boolean; signal?: AbortSignal; tracer?: Tracer }
export function mergeRun(opts: MergeOptions): Promise<RunSummary>;
```

`evaluateRun` and `mergeRun` load a run only if the SHA-256 of its `contract.yaml` equals `summary.contractSha256`, and only after `verifyRunHistory` passes on the integration branch as git has it. That catches a branch moved or rewritten after the run. It does not catch a process that outlives the run and rewrites the run directory consistently: `summary.json` (its base commit, branch names, status, recorded merges) and the recorded contract hash live in that same writable directory, and something running with the user's permissions can forge a history that verifies. Re-verification is a check on what git holds, not a defence against code that is still running (DESIGN section 6). `evaluateRun` runs the checks and one evaluator (no fix loop) as round N+1 on that commit, with its own run guard (with the run id) around the checks and the evaluator.

`mergeRun` refuses unless the status is "passed" (`force` skips only this check, never the contract hash or the history check), and refuses a run that stopped with stopReason "integrity" even with `force`, because its own checkout would run whatever the repository's git config now says. It verifies history before it prints anything. It refuses any `into` branch that is checked out in any worktree, the main one included, and says how to merge by hand with the verified integration commit's full sha (`git merge --ff-only <sha>` when that fast-forwards, `git merge <sha>` otherwise), never a short branch name a tag or other ref could shadow; the CLI's push hint is likewise `git push <remote> <merge sha>:refs/heads/<into>`. It then creates its run guard (git config snapshot and ref snapshot, with the run id) before its first merge, creates `into` (default `longrun/<runId>/result`) from the base commit if it does not exist, and merges the verified integration commit into it with `mergeCommits`, the merge base pinned to the run's base commit, so the history of `into` or of the run cannot turn the target branch's own changes into changes to undo. It refuses the merge if diff(`into` before, merged) touches any path diff(base, integration) does not, verifies the guard, moves `into` with a compare-and-swap, then reruns every check, each in its own detached checkout of the merge commit, under an `invoke_agent` root span with `longrun.role` "run" and `longrun.phase` "merge" and one `execute_tool` span per check. Status becomes "merged" when every check passes and "merge_failed" when one fails; the result branch stays either way, for inspection. The guard is verified after every final check and once more after the last. A final check that moves a branch, creates a tag or changes git config is an integrity failure: the branch is put back, `summary.integrity` records it, status becomes "failed" with stopReason "integrity", and `mergeRun` throws. An interrupt (`signal`) stops the final checks; `mergeRun` then throws without recording a result and the result branch should not be published. longrun never pushes.

Run directory, `<repo>/.longrun/runs/<runId>/` (run state only, no worktrees):

```text
contract.yaml        the approved contract, frozen for this run; its SHA-256 is summary.contractSha256
summary.json         RunSummary, rewritten after every round
progress.md          one line per event, human-readable
handoffs/<worker>-r<round>-s<session>.json
checks/r<round>.json CheckRun[]
evaluator/r<round>.txt evaluator final text
```

Work directory, `<tmp>/longrun-<runId>-<random>/` (`os.tmpdir()`, created with `mkdtemp`, recorded as `summary.workDir`), outside the repository so nothing running in a worktree reaches the run state by a relative path:

```text
worktrees/<worker>/  worker worktrees
checks/r<round>-<n>/ one detached checkout per check, removed right after the check
eval-r<round>/       evaluator checkout (detached)
```

The work directory is removed when the run ends unless `--keep-worktrees`. `longrun evaluate` and `longrun merge` make their own work directory the same way and always remove it.

`longrun plan` also writes `<contract path>.plan.json` next to the contract (`{ format: "longrun.plan/v1", goal, model, costUsd, inputTokens, outputTokens, durationMs, sessions, createdAt }`). `longrun build` reads it when its goal equals the contract's goal and passes it as `planner`; `longrun approve` leaves it alone. It lives beside the contract, not in the run directory.

Branches: `longrun/<runId>/integration` (created at the base commit, moved only by harness merges with a compare-and-swap) and `longrun/<runId>/<worker>-r<round>` (one per worker per round). `longrun/<runId>/result` is created by merge. Harness merge commits on the integration branch carry the trailers `Longrun-Run`, `Longrun-Worker`, `Longrun-Round` and `Longrun-Contract-Sha256`.

### 3.8 The build loop, precisely

```text
base = resolveRef(contract.base); create integration branch at base; freeze contract.yaml and hash it
guard = RunGuard.create(repo, base, { runId })   # before the first untrusted step; expects integration = base,
                                                  # contract hash; snapshots config and every ref
for round in 1..max_rounds:
  todo = round 1 ? every worker : owners of failing items from the previous round
  for each dependency level (topological order over depends_on, restricted to todo; a worker whose
      dependency is not in todo is free to start):
    from = the integration commit held in memory
    run the level's workers in parallel (bounded by `parallel`); for each worker:
      worktree at from, branch longrun/<runId>/<worker>-r<round>, admin dir recorded; tip = from
      for session in 1..max_sessions_per_worker:
        stop the whole run if interrupted or a budget is exceeded
        guard stops checking this worker's branch (its session may commit on it)
        backend.run(worker request, key "worker:<id>:r<round>:s<session>", tools "edit",
                    allowedCommands = the commands of checks covering its deliverables,
                    maxBudgetUsd = remaining run budget / min(parallel, level size), signal)
        guard.verify()                          # other branches, refs, config, run files
        stop the run if interrupted             # an interrupted session's work is not accepted
        restore the worktree's .git file if replaced
        handoff = takeHandoff(worktree) ?? synthesiseHandoff(result)
        if HEAD is not on the worker's branch: check it out, reset to tip, discard the work
        tree = worktreeTree(worktree)           # git add -A; git write-tree: content only, no history
        violations = checkOwnership(worker, changedTreePaths(verifiedTree(tip), tree))
        if violations: reset --hard tip and clean -ffdx; record; next session gets the violation as feedback
        else if tree changed: commit = commitTree(tree, parents [tip], workerCommitMessage(...)) as longrun;
             reset --hard commit (the branch follows); tip = commit
        else: reset --hard tip
        # whatever commits the session made, with whatever parents, are dropped here
        guard expects the branch at tip again
        if handoff.status != "partial": break   (done or blocked ends the worker's round)
    stop the run if interrupted
    for each worker with accepted work, in contract order within the level:
      guard.verify()
      merged = mergeCommits(integration commit, accepted sha, merge base pinned to from)   # shas, never names
      mergeProblems(worker, base from, ours, theirs, merged) must be empty, else integrity failure
      moveBranch(integration, merged, previous integration commit); guard expects integration = merged
  head = the integration commit held in memory
  for each check: fresh detached checkout of head; runCheck (allowlisted env + check_env, signal);
      remove the checkout; guard.verify()
  stop the run if interrupted
  evaluator in a fresh detached checkout of head (maxBudgetUsd = remaining run budget); guard.verify() after it
  if the evaluator gave no valid reply after its retry: status failed, stop "error"
  record round; if every verdict passes: status passed, stop "all_checks_passed"
  if no worker produced an accepted commit this round: stop "no_progress"
stop "max_rounds" when the loop ends; budget stops at any point give status budget_exhausted
any guard.verify() failure: put moved branches back (compare-and-swap), record summary.integrity,
  status failed, stop "integrity"
an interrupt: running sessions and checks are aborted and waited for, status failed, stop "interrupted"
```

A worker with no accepted commit in a round is not merged. Its failing items stay failing. Worktrees are removed when the run ends; branches stay so the user can inspect them. Each check runs in its own checkout, so a check must not rely on files another check produced.

Every accepted worker commit is made by the harness, with exactly one parent, so a worker cannot choose the merge base of a later merge (an extra parent once moved it and turned another branch's changes into changes to undo). Merges pin the base anyway, and each merge is checked tree to tree before the integration branch moves: what it changes must be owned by the worker and lie inside the worker's accepted work, so one worker's merge cannot revert another's.

Spend caps are per session. Each session's `maxBudgetUsd` is the run's remaining cost budget divided by the sessions that can run at once in that phase (workers: `min(parallel, level size)`; planner and evaluator: 1), never more than the remaining budget. The run's budget can still be exceeded, by at most the caps of the sessions already running when it runs out, and only where the backend enforces the cap.

## 4. Backends

All four implement `AgentBackend`. The sdk and cli backends give the agent an allowlisted environment (`agentEnv` in `src/backends/tools.ts`: PATH, HOME, user, shell, locale, proxy and CA variables, and only the credentials the chosen provider needs), and pass `AgentRequest.maxBudgetUsd`, the per-session spend cap (section 3.8), to Claude Code.

- **sdk**: `@anthropic-ai/claude-agent-sdk` `query()`. Maps `tools` to `options.tools` (the restriction list, not just auto-approve): read = Read, Glob, Grep; check = those plus `Bash(<cmd>:*)` for each allowed command; edit = those plus Write, Edit. `permissionMode: "dontAsk"` so anything not allowed is denied, never `bypassPermissions`. Also sets `disallowedTools` for `Bash(git push:*)`, `Bash(git remote:*)`, `Bash(git config:*)`, WebFetch and WebSearch (prefix rules on the command text, not a control: see section 6), and `maxBudgetUsd` from the request. Reads `total_cost_usd`, `usage`, `num_turns`, `duration_ms`, `session_id` from the result message, and tool calls from assistant messages. Needs `ANTHROPIC_API_KEY`.
- **cli**: spawns `claude -p --output-format stream-json --verbose --max-turns N --model M --permission-mode dontAsk --allowedTools ... --disallowedTools ... --append-system-prompt <system>`, plus `--max-budget-usd <cap>` when the request has one, with the prompt on stdin, in `cwd`. Parses the stream for tool calls and the final result object. Uses the user's Claude login or key.
- **replay**: reads a recording directory. For a request, finds the session with the same key, applies its patch in `cwd` with `git apply --binary` (using the recorded git dir), and returns the recorded result. A missing key is an error (`replay_missing`), never a silent pass.
- **scripted**: reads a `Script` (YAML or JSON) and applies `writes` and `symlinks` directly. For tests, eval scenarios and the no-key demo. Every write is resolved against `cwd` and refused if it would land outside it.
- **recorder**: wraps any backend. After an edit session it stages everything in `cwd` into a temporary index seeded from HEAD (never the real index, so the user's staged and untracked files are left alone), captures `git diff --binary --cached HEAD` from it without `.longrun/` and `.traces/`, and appends a `RecordedSession` line. Read-only sessions (planner, evaluator) record no patch, and the recorder refuses one that changed files. It refuses a patch that looks like it holds a credential, and scrubs credentials, the working directory and the home directory from the recorded text.

## 5. Traces and cost

One trace per run. Span tree:

```text
invoke_agent  (gen_ai.agent.name "longrun", the run)
  invoke_agent  (planner | worker:<id> | evaluator), one per session
    chat        one per session, carrying total usage for the session (backends report per-session totals)
    execute_tool one per tool call the backend reports
  execute_tool  (gen_ai.tool.name "acceptance_check:<id>"), one per harness check run
```

`longrun plan` writes its own trace file, `.traces/plan-<id>.jsonl`, with its own trace id. `longrun evaluate` and `longrun merge` append to the run's file, `.traces/<runId>.jsonl`, each under a new `invoke_agent` root with its own trace id and `longrun.role` "run" (`longrun.phase` "evaluate" or "merge"); merge's final checks are `execute_tool` spans `acceptance_check:<id>` under that root.

Field list frozen by the portfolio contract: `name`, `trace_id`, `span_id`, `parent_span_id`, `start_time_unix_nano`, `end_time_unix_nano`, `attributes` with `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.tool.name`, `error.type`. Extra attributes are namespaced `longrun.*`. Nanosecond times are written as exact JSON integers (from bigint), not floats.

Cache read and cache write tokens are recorded on each session's chat span (`longrun.cache_read_tokens`, `longrun.cache_write_tokens`) and summed into `RoleCost.cacheTokens` for the planner, the workers and the evaluator (`longrun evaluate` adds its evaluator's too); they count against `max_tokens`. An interrupted run's root span ends with `error.type` "interrupted".

Cost: the backend's reported cost when it has one; otherwise an estimate from the price table in `src/trace/cost.ts` (list prices per million tokens, December 2026), labelled `longrun.cost_estimated: true`. Unknown models give no estimate rather than a guess.

## 6. Safety

**The boundary, in plain words.** Against agents acting through their tools, longrun enforces: ownership on every commit, integrity checks after every session and check, and verification of every object reachable from the result before merge. Against code that deliberately attacks git or the harness while running on the same host, it only detects, with a backstop: parallel sessions can race the guard, which verifies between sessions and not during them; object-store forgery is caught by the verified tree walk and `git fsck` before merge, not prevented; a process that outlives the run is out of reach; and SIGKILL of longrun leaves its sessions running. The real boundary for untrusted goals is a container or disposable VM with no credentials in it.

What longrun defends, and checks rather than trusts:

- **What it merges.** Ownership is enforced on each worker commit in git, not by the prompt: unowned paths, reserved paths, symlinks and submodules are rejected. Accepted work is merged by its sha, without a worktree, and the integration branch moves only by compare-and-swap. Before `merge` moves its target, and before a round is declared passed, every object reachable from the result is verified (`git fsck` re-hashes loose and packed objects), because git does not hash-check a tree object it reads for a diff. `merge` and `evaluate` also recompute the integration history from git and compare the contract's SHA-256.
- **That nothing else changed it.** Worker sessions, checks and evaluator sessions all run code longrun did not write. After each one the run guard compares the branches it set, the base commit, refs/replace, the git config that steers its own git commands (shared config, worktree config, attributes, hooks, the effective config), the object store's pack listing and the frozen contract and summary with what it recorded. Any difference stops the run with stopReason "integrity" (fail closed), moved branches are put back and the summary says what changed. Checks run in throwaway detached checkouts of a pinned commit, one per check; the harness's git ignores `.git` files inside worktrees, the global attributes file, hooks and replace refs. Parallel sessions in one level can change state between two verifications, so the guard is a detector with a race window, not a lock.
- **Integrity runs stay stopped.** `longrun evaluate` and `longrun merge` both refuse a run whose stopReason is "integrity" or whose summary carries an integrity entry, `--force` does not override it, and evaluate never clears it. `evaluate` refuses an exhausted budget.
- **Secrets.** The harness's own git commands get an allowlisted environment (`PATH`, `HOME`, `LANG`, `LC_*`, `TZ`, `TMPDIR`, proxy and CA variables, `GIT_TERMINAL_PROMPT=0`). Checks get an allowlisted environment, with a contract opt-in `check_env` for named extras. Check output, handoff text and progress text are scrubbed for secret shapes and check_env values before they are stored or put in a prompt; this is best effort and encoded values (base64, hex) pass. Agents get an allowlisted environment too, but `HOME` is passed to agents and checks: code they run can use `~/.ssh` keys, git credential helpers and `gh`'s `hosts.yml`. "No push" holds only for environment variables; for untrusted goals use a container with no credentials.
- **Core protections, as implemented.** Each accepted session becomes a harness-made single-parent commit (worker history with merges is rejected); merge bases are pinned and merges are checked against the pinned result; diffs are tree to tree and the trees are verified as above; git runs with `core.commitGraph=false` (also in the recorder and replay runner, with `core.multiPackIndex=false`); the run guard snapshots refs; the progress and handoff files are opened with `O_NOFOLLOW` and read from the checked descriptor.
- **Process cleanup.** The CLI backend starts claude in its own process group and kills the group on timeout, on abort and when the session ends. Groups are tracked while they run, and longrun kills every tracked group when it exits normally or on SIGINT, SIGTERM or SIGHUP. Processes outlive a session when they leave the group (`setsid`, `setpgid`) and when longrun is killed with SIGKILL.
- **Worker identity is not authenticated.** Any session can write into a sibling worker's worktree. Ownership proves which paths a result changed, not which worker changed them.
- **Prompt fencing.** It covers text longrun embeds in prompts. Files and command output an agent reads with its own tools during a session are not fenced. The per-prompt nonce is the defence against closing a fence; normalisation catches common lookalikes only.
- **The approval step.** Check commands come from the human-approved contract and run with a shell, so read them before approving.
- **Budgets** stop the run before the next session starts; a session already running finishes or hits its own turn limit and timeout. No tool profile allows push, remote changes or web access, and longrun never pushes.

What it does not and cannot do: stop code that workers write, and that checks then execute, from acting on the host with the user's permissions. Such code can read any file the user can, reach the network, and change things longrun does not watch. Worktrees are not a sandbox. Detection is after the fact and has gaps: a change made and undone between two verifications goes unseen; a process that outlives its check or session (one that calls `setsid` leaves the group) can change state after the last verification, including the run files `longrun merge` later reads, so merge recomputes history from git and runs `git fsck`; and something running with the user's permissions can rewrite every record consistently, so a process that outlives the run and rewrites `summary.json` can make `merge` trust a different base (the contract hash is compared against a value in that same file). Only a container or VM (or at least a cgroup) closes these. **For goals or repositories you do not trust, run longrun inside a container or VM** with no credentials it does not need.

## 7. Evals

`evals/markscheme.yml` is the harness's own eval suite, run in CI by the markscheme action. Each case runs one scenario from `examples/scenarios/` through the real orchestrator with the scripted backend, then prints a JSON summary that the case asserts on (status, stop reason, rounds, violations, verdicts, merge order, trace shape). Scenarios are hand-written agent behaviour that tests the harness's control logic; they are not model output and are labelled as such. One case records a scenario and replays the recording to show replay gives the same outcome.

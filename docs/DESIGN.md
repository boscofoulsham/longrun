# longrun design

Status: design for v1.x, December 2026. This document is the contract between the modules. If code and this document disagree, one of them is a bug.

## 1. What it does

longrun runs a coding goal through five phases:

1. **plan**: a planner agent reads the repo (read-only: its tools cannot write, and the repo's hooks, project settings and CLAUDE.md files are not loaded) and writes a sprint contract, `contract.yaml`. The contract says what done means before any work starts: deliverables, acceptance checks as shell commands, which worker owns which paths, budgets and stop conditions. A human approves it (`--yes` skips the prompt).
2. **build**: one worker per contract entry, in parallel, each in its own git worktree and branch, each allowed to change only the paths it owns. Workers control file contents and nothing else: after each session the harness takes the worktree's files as a tree (without running any git filter), checks it against the worker's ownership with a tree walk that re-hashes every git object it reads, and commits it itself on top of the session's start. Work that touches anything else is rejected and never merged; commits and history the worker made are discarded.
3. **evaluate**: the harness runs every acceptance check itself on the merged result. Then a separate evaluator agent, in a fresh session that never saw the build, gets the contract, the merged diff and the check output, re-runs what it needs, and returns pass or fail per check with evidence. The evaluator can only make a verdict stricter: a check that fails when the harness runs it never passes, and a check the evaluator did not pass (fail or no verdict) does not pass either.
4. **fix loop**: failing items go back to the workers who own them, with the evaluator's notes; so does accepted work that could not be merged because it conflicted. Repeat build and evaluate until every check passes, a budget runs out, or `max_rounds` is reached. Before a round is declared passed, `git fsck` checks that every object in the repository still matches its id.
5. **merge**: re-verifies the integration branch from git, merges it with the merge base pinned to the run's base, reruns every check on the merge commit, runs `git fsck`, and only then sets a local branch (`longrun/<runId>/result` by default) to it and writes the final report. longrun never pushes.

Every agent session writes OpenTelemetry GenAI-style spans to `.traces/<runId>.jsonl`. Every session can be recorded and replayed, so CI, the eval suite and the quick start run with no API key.

## 2. Module map

| Path | Owns |
|---|---|
| `src/contract/schema.ts` | Contract zod schema, parse, load, save. Shared contract. |
| `src/backends/types.ts` | `AgentBackend`, `AgentRequest`, `AgentResult`. Shared contract. |
| `src/trace/types.ts` | Span record and `Tracer` interface. Shared contract. |
| `src/core/types.ts` | Handoff, evaluator reply, run summary, verdicts. Shared contract. |
| `src/recording/format.ts` | Recording and scripted-session formats. Shared contract. |
| `src/core/git.ts` | Safe git wrapper (execFile, no shell, allowlisted environment), the verified tree walk (`ObjectReader`), `git fsck`, and switching filters off. |
| `src/core/capture.ts` | Taking a worktree's content as a tree without `git add` and without filters. |
| `src/core/children.ts` | The registry of detached process groups (checks here, agent sessions in the backends), killed when longrun exits. |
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
| `src/backends/index.ts` | Builds a backend from a spec: the one place the CLI flags turn into backend objects. |
| `src/backends/cli.ts` | Backend over the `claude` command line in print mode. Uses the user's Claude login or API key. |
| `src/backends/sdk.ts` | Backend over the Claude Agent SDK, imported only on first use. |
| `src/backends/relay.ts` | Hands each session to an agent outside longrun through request and result files. |
| `src/backends/replay.ts` | Serves recorded sessions by key and re-applies their patches. |
| `src/backends/recorder.ts` | Wraps a backend and writes each session, with the patch it produced, to a recording directory. |
| `src/backends/scripted.ts` | Hand-written agent behaviour for tests, eval scenarios and the no-key demo. |
| `src/backends/tools.ts` | Maps a tool profile to tool lists, plus the stream-message accumulator the `sdk` and `cli` backends share. |
| `src/backends/git.ts` | A small hardened git runner for the recorder and replay backends. |
| `src/trace/writer.ts` | Span writers: an in-memory tracer for tests and a file tracer that appends one JSON line per ended span. |
| `src/trace/cost.ts` | List prices per million tokens and cost estimates. |
| `src/trace/validate.ts` | Structural checks for a trace file, so a broken trace is caught before anything ingests it. |
| `src/report/load.ts` | Loads a finished run: `summary.json` plus its trace. |
| `src/report/markdown.ts` | Markdown run report. The view model is shared with the HTML renderer. |
| `src/report/html.ts` | Self-contained HTML run report: inline CSS, no scripts, no external requests. |
| `src/integrations/memory.ts` | Reads memory files from a local mcp-commonplace clone and renders them, fenced, for worker prompts. |
| `src/integrations/handback.ts` | Writes the lead's end-of-run handback in markscheme's `markscheme.handback/v1` format. |
| `src/version.ts` | The version string. |
| `src/cli.ts` | Entry point: wires the real terminal and environment to `main`. |
| `src/cli/main.ts` | Command dispatch. Commands load on demand, so `--help` and `--version` never pull in the backends. |
| `src/cli/args.ts` | Argument parsing: one spec per command drives parsing and the help text. |
| `src/cli/common.ts` | Helpers several commands share: repo and path resolution, backend construction, contract summary. |
| `src/cli/output.ts` | Terminal output: elapsed-time progress lines, optional colour, and a sanitiser for untrusted text. |
| `src/cli/plan.ts` | `longrun plan`. |
| `src/cli/approve.ts` | `longrun approve`. |
| `src/cli/baseline.ts` | Runs every check on the untouched base commit before a human approves. |
| `src/cli/build.ts` | `longrun build`. |
| `src/cli/evaluate.ts` | `longrun evaluate`. |
| `src/cli/merge.ts` | `longrun merge`. |
| `src/cli/report.ts` | `longrun report`, and writing the reports after a run. |
| `src/cli/runs.ts` | `longrun runs`: lists the runs in a repository. |
| `src/cli/demo.ts` | `longrun demo`: replays the bundled recording in a temporary repository. |

Runtime dependencies: `yaml` and `zod` only. The Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`) is loaded with a dynamic `import()` only when `--backend sdk` is used, and is not a dependency; users install it themselves. Node 22.18 or newer runs the TypeScript directly (type stripping), so there is no build step. Code must use erasable syntax only: no enums, no namespaces, no constructor parameter properties, and imports use the `.ts` extension.

## 3. Module APIs

These signatures are binding. Builders may add private helpers and extra optional fields, never change these.

### 3.1 git.ts

```ts
export class GitError extends Error { readonly args: string[]; readonly code: number | null; readonly stderr: string }
export interface GitResult { stdout: string; stderr: string; code: number | null }
/** gitDir: the admin dir of a worktree the harness created; git then runs with --git-dir=<gitDir> --work-tree=<cwd>. */
/** input: stdin (a Buffer carries file names byte for byte). indexFile: a private GIT_INDEX_FILE for this one command. */
export interface GitOptions { cwd: string; timeoutMs?: number; input?: string | Buffer; gitDir?: string; indexFile?: string }
/** execFile("git", args) with no shell. Never throws on non-zero exit. */
export function git(args: string[], opts: GitOptions): Promise<GitResult>;
/** Like git() but throws GitError on non-zero exit. Returns trimmed stdout. */
export function gitOk(args: string[], opts: GitOptions): Promise<string>;
export function headCommit(cwd: string, gitDir?: string): Promise<string>;
export function resolveRef(cwd: string, ref: string): Promise<string>;
/** Stages everything (git add -A) and commits as "longrun <longrun@localhost>" with signing off. Returns the sha, or null if there was nothing to commit. Used by the demo, not by the build. */
export function commitAll(cwd: string, message: string, gitDir?: string): Promise<string | null>;
export interface CommitObject { sha: string; tree: string; parents: string[]; committer: string; message: string }
/** An object does not hold what its id names (its bytes hash to something else), is missing, or is a malformed tree. */
export class ObjectIntegrityError extends GitError {}
/** Reads a commit from its object (git cat-file) and checks that its bytes hash to its id (ObjectIntegrityError otherwise) and that rev-parse <sha>^{tree} agrees (GitError otherwise). */
export function readCommit(cwd: string, rev: string): Promise<CommitObject>;
/** The root tree of a commit, from readCommit. */
export function verifiedTree(cwd: string, rev: string): Promise<string>;
export interface ChangedPath { path: string; status: "A" | "M" | "D" | "T"; newMode: string; oldMode: string }
/** One `git cat-file --batch` process; every object read through it is re-hashed ("<type> <size>\0<content>" with sha1, or sha256 when
 *  extensions.objectFormat says so) and refused with ObjectIntegrityError unless the hash is its id. Trees are parsed and refused when malformed
 *  (duplicate names, a "/" in a name, a bad mode). Always close() it. */
export class ObjectReader { readonly algorithm: "sha1" | "sha256"; static open(cwd: string): Promise<ObjectReader>; read(oid: string): Promise<{ type: string; body: Buffer }>; tree(oid: string): Promise<TreeEntry[]>; close(): void }
export interface TreeEntry { name: Buffer; mode: string; oid: string; isTree: boolean }
/** Changes between two trees (full ids), as git diff-tree -r --no-renames reports them (renames split into delete + add, modes canonical),
 *  but computed in-process through one ObjectReader, descending only where the two sides' ids differ. Throws ObjectIntegrityError. */
export function changedTreePaths(cwd: string, fromTree: string, toTree: string): Promise<ChangedPath[]>;
/** Every non-tree entry under a tree through the reader, by path as raw bytes (one per character); treePaths decodes them as git prints them. */
export function treeFiles(reader: ObjectReader, tree: string): Promise<Map<string, { mode: string; oid: string }>>;
export function treePaths(cwd: string, tree: string): Promise<string[]>;
/** git fsck --no-dangling --no-progress over the whole object store; the problems, empty when it exits 0. */
export function verifyObjectStore(repoDir: string): Promise<string[]>;
/** -c flags blanking every clean, smudge and process filter the config defines (required=false); refuses a name -c cannot address. */
export function filterOverrides(opts: GitOptions): Promise<string[]>;
/** gitOk with filterOverrides prepended: for reset --hard, clean, checkout and worktree add. */
export function gitOkNoFilters(args: string[], opts: GitOptions): Promise<string>;
/** changedTreePaths of the two commits' verified trees. Never a commit-to-commit diff. */
export function changedPaths(cwd: string, from: string, to: string): Promise<ChangedPath[]>;
/** Unified diff between the verified trees of two commits, truncated to maxChars with a marker line. */
export function diffText(cwd: string, from: string, to: string, maxChars: number): Promise<string>;
// capture.ts
/** A harness worktree's content as a tree, with no commit, no history and no filter (below). refused: paths git will not store
 *  (".git" in any case or spelling git treats as one), left out of the tree and rejected by the orchestrator as "reserved". */
export function worktreeTree(cwd: string, gitDir: string, baseTree: string): Promise<{ tree: string; refused: string[] }>;
/** git commit-tree as longrun, message on stdin. */
export function commitTree(cwd: string, tree: string, parents: string[], message: string): Promise<string>;
/** git update-ref refs/heads/<branch> <to> <expected>: a compare-and-swap; null expected means create. */
export function moveBranch(repoDir: string, branch: string, to: string, expected: string | null): Promise<void>;
/** The commit refs/heads/<branch> points at, or null. */
export function branchCommit(repoDir: string, branch: string): Promise<string | null>;
/** The environment of every harness git command: an allowlist (PATH, HOME, LANG, LC_*, TZ, TMPDIR, the proxy and CA variables) plus
 *  GIT_NO_REPLACE_OBJECTS=1, GIT_TERMINAL_PROMPT=0 and LC_ALL=C. */
export function gitEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
```

Every harness git command runs with `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null -c core.commitGraph=false -c core.multiPackIndex=false -c gc.auto=0 -c maintenance.auto=false -c submodule.recurse=false` and the `gitEnv` allowlist: no credentials, no `SSH_AUTH_SOCK`, no cloud or database variables, and none of the variables that redirect git (`GIT_DIR`, `GIT_INDEX_FILE`, `GIT_REPLACE_REF_BASE` and the like). It was a denylist of secret-looking names until a filter that ran inside a harness `git add` saw `DATABASE_URL`, `SSH_AUTH_SOCK`, `AWS_ACCESS_KEY_ID` and `KUBECONFIG`.

**The object store is verified, not trusted.** git reads a tree from whatever bytes are filed under its id, loose or packed, without hashing them. A worker once overwrote the object of the base's `lib/` subtree with a backdoored `lib/` tree: the base and the worker's worktree then read the same `lib/`, so `git diff-tree` (and merge-tree, history verification and the evaluator's diff) saw only the owned change, and the backdoor reached the result branch. So `changedTreePaths` walks the trees itself through `ObjectReader`, re-hashing every tree it reads; the ownership check of every session, `mergeProblems` and `verifyRunHistory` all use it. The walk reads only trees where the ids differ, so it catches a forged object on the path of any change, which is where a forgery has to sit to hide one. Objects it does not read (blobs, and subtrees both sides share) are covered by `git fsck --no-dangling --no-progress` (`verifyObjectStore`), which re-hashes every object in the store: it runs before a round is declared passed (build and `longrun evaluate`) and in `merge` immediately before the result branch is set, after the final checks and the last guard check, with no process the harness started still in its process groups. Any fsck error fails closed (an integrity stop, or a merge refusal recorded as one); the repository's `fsck.<msg-id>` severities cannot hide a hash mismatch, and a repository that was already corrupt cannot pass. Measured cost (git 2.43, warm cache, 5 runs): the demo repository after `longrun demo` (32 loose objects) 3 to 4 ms; this repository's history (102 commits, about 1,160 objects) 48 to 51 ms, 117 ms cold. fsck reads the whole store, so its cost grows with it: on a repository with millions of objects it takes minutes, once per passed round and once per merge. The run guard also fingerprints the names and sizes of the files in `objects/pack` (a forged pack index files one object's id at another object's offset); the harness's own git never repacks (`gc.auto=0`), so a session that repacks or fetches stops the run.

**Harness git runs no filter.** `git add` runs the clean filter the repository's config and attributes select, with the harness's environment, and another session running at the same time once planted one between the guard's check and the add. `worktreeTree` therefore never runs `git add`. It walks the worktree's files itself (skipping the root `.git`), drops untracked paths that `git check-ignore --no-index --stdin -z` reports as ignored (files in the base tree are never dropped, as with `git add -A`), reads each regular file with `O_NOFOLLOW | O_NONBLOCK` and checks by `fstat` that it is still a regular file on the worktree's file system, records symlinks as a blob of their target with mode 120000 (so ownership rejects them), executables as 100755 (or the base's mode when `core.fileMode` is false), a directory holding `.git` as a gitlink (rejected as "submodule"; the base's gitlinks are kept while their directory exists), writes new content with `git hash-object -w --no-filters --stdin-paths` from the harness's own private copies (so nothing can be swapped under git between the harness's read and git's), builds a temporary index with `git update-index -z --index-info` (`GIT_INDEX_FILE` in a private temp dir) and writes it with `write-tree`. Paths `update-index` refuses to store are reported, never silently lost. For ordinary repositories the tree is the one `git add -A; git write-tree` gives (tested against it). Differences: content is stored exactly as it is on disk, with no clean filter and no end-of-line conversion (`core.autocrlf`, `text=auto`); a nested repository's commit is not read, so its gitlink always counts as a change. The read of each directory is checked (`lstat` before and after, same file system), but a directory swapped for a symlink in between can still be read: the walk follows the path it was given.

`reset --hard`, `clean`, `checkout` and `worktree add` write files into worktrees, and checkout runs smudge filters. They run through `gitOkNoFilters`: every filter the config defines is blanked on the command line (as `src/backends/git.ts` does), `core.attributesFile=/dev/null` as always, and, in a worker's worktree, a guard check immediately before. The window that remains is precisely this: between that guard check (which reads the config), `filterOverrides` reading the config, and git reading it again when the command starts, a process running at the same time (another worker's session, or one that outlived its check) can define a filter under a new name and select it in an attributes file; that filter then runs once, with the harness's allowlisted environment, and the next guard check stops the run. A consequence for repositories that use Git LFS: worktrees get LFS pointer files, not the content, because the LFS smudge filter is switched off too. The commit-graph and multi-pack-index are caches git trusts without checking them against the objects: a forged commit-graph once made `git diff` see a clean root tree for a commit while merge-tree used the real one, so the harness reads every commit from its object, and diffs trees it resolved itself, never commits. Commands on a worker, check or evaluator worktree pass the admin dir recorded when the harness created it, so a `.git` file replaced inside the worktree is never read.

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
/** Checks a worker's changes. Rejects: paths not matched by worker.owns ("unowned"); paths under RESERVED_PATHS, or with a ".git", ".claude", "CLAUDE.md", "CLAUDE.local.md", "AGENTS.md" or ".mcp.json" segment at any depth (compared without case, in NFC, HFS+-ignored code points removed: "reserved"); any added or modified symlink, mode 120000 ("symlink"); any gitlink, mode 160000 ("submodule"); and, given basePaths (every file path of the tree the changes start from), any added path that, or any directory on the way to which, differs from an existing path outside the worker's ownership, or from a directory holding one, only by case or Unicode normalisation (NFC, then lower case: "case_collision"), since on a case-insensitive file system both name the same file or directory (".husky/post-checkout" lands in an unowned ".Husky/"). One violation per reason, listing every offending path. */
export function checkOwnership(worker: Worker, changes: ChangedPath[], at: { round: number; session: number }, basePaths?: readonly string[]): OwnershipViolation[];
```

### 3.3 worktree.ts

```ts
/** Adds ".longrun/" and ".traces/" to <git common dir>/info/exclude once, so run files never show up as changes. */
export function ensureExcluded(repoDir: string): Promise<void>;
/** A worktree the harness created and the admin dir (<common>/worktrees/<name>) read once at creation. */
export interface WorktreeInfo { path: string; gitDir: string }
/** git worktree add -b <branch> <path> <from>. Fails if the branch or the path exists. */
export function createWorktree(repoDir: string, opts: { path: string; branch: string; from: string }): Promise<WorktreeInfo>;
/** git worktree add --detach <path> <commit>, for checks and the evaluator. Takes a full sha only. Both worktree adds run with every
 *  configured filter switched off (gitOkNoFilters), since they check files out. */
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
 *  opts.env (the contract's check_env) as they are, and CI=1; nothing else, SSH_AUTH_SOCK included. Output is scrubbed as it
 *  streams, chunk by chunk, before any trimming: the value of every check_env and proxy variable of 8 or more characters,
 *  and a proxy URL's password raw and percent-decoded (longest first), then the userinfo of any URL, then anything shaped like a
 *  credential (scrubSecrets), with a carry-over of unscrubbed text at least as long as the longest redacted value and 512 characters, cut only where scrubbing the two sides apart changes nothing. Best effort: a value
 *  printed encoded (base64, reversed, split by other output) passes. The process group is recorded in children.ts while it
 *  runs. Never rejects. */
export function runCheck(check: Check, cwd: string, opts?: RunCheckOptions): Promise<CheckRun>;

// integrity.ts
export class IntegrityError extends Error { readonly step: string; readonly problems: string[] }
/** What one run expects: branch tips the harness set, the base commit, every ref (see below), the git config snapshot and run
 *  file hashes. The config snapshot fingerprints <common>/config, config.worktree, info/attributes, info/exclude, info/grafts,
 *  shallow, objects/info/alternates, objects/info/commit-graph, objects/info/commit-graphs/, objects/pack/multi-pack-index,
 *  the names and sizes of the files in objects/pack, the hooks directory, any directory core.hooksPath names, the effective config with includes resolved, and the admin files
 *  of worktrees the harness created (trackWorktree). With runId, the guard fails on any new or moved ref outside
 *  refs/heads/longrun/<runId>/ whose name contains longrun/<runId> (a tag, remote-tracking or refs/longrun/ ref that git
 *  would resolve before the branch for the short name), on any tag created or moved, on any change to refs/replace and on
 *  anything appearing at <common>/longrun. It also fingerprints the user's Claude Code files that check code can write and
 *  later sessions load (in claudeDir, default userClaudeDir(): CLAUDE_CONFIG_DIR, else ~/.claude): CLAUDE.md, settings.json,
 *  every file under rules/, through symlinks (the link and the content behind it), and every file CLAUDE.md or a rules file
 *  imports with @path, transitively up to five hops (`~/` from homeDir, default os.homedir(); relative paths from the
 *  importing file's real directory). Auto memory and hook scripts are not watched: sessions have both switched off. create
 *  throws IntegrityError when it cannot watch them in full (a file over MAX_INSTRUCTION_BYTES, more than MAX_TREE_FILES files
 *  or MAX_TREE_DEPTH levels under rules/; see section 6). BuildOptions, MergeOptions and evaluateRun's options take the same
 *  optional claudeDir and homeDir and pass them here. */
export interface RunGuardOptions { runId?: string; claudeDir?: string; homeDir?: string }
/** The paths a CLAUDE.md-style file imports, resolved as Claude Code resolves them; errs towards more (see section 6). */
export function importedPaths(text: string, importerRealPath: string, home: string): string[];
/** Throws for a CLAUDE_CONFIG_DIR that is not an absolute path (Claude Code would resolve it per session). */
export function userClaudeDir(env?: NodeJS.ProcessEnv): string;
export const MAX_INSTRUCTION_BYTES: number; // 1 MB, for every watched Claude Code file
export const MAX_TREE_FILES: number; // 10,000 files under rules/; exactly that many is allowed
export const MAX_TREE_DEPTH: number; // 16 directory levels below rules/
export class RunGuard {
  static create(repoDir: string, baseCommit: string, opts?: RunGuardOptions): Promise<RunGuard>;
  expectBranch(branch: string, sha: string): void; forgetBranch(branch: string): void; expected(branch: string): string | undefined;
  expectNoBranch(branch: string): void;         // must not exist yet (merge's result branch); restoreBranches deletes it
  expectFile(path: string, sha256: string): void;
  trackWorktree(adminDir: string): Promise<void>; untrackWorktree(adminDir: string): void;
  problems(): Promise<string[]>;
  verify(step: string): Promise<void>;          // throws IntegrityError
  restoreBranches(): Promise<string[]>;         // compare-and-swap each moved branch back; refs only, no checkout
}
/** Integrity stops are recorded in <git common dir>/longrun-integrity/<runId> (JSON: runId, step, problems) before summary.json.
 *  The guard does not watch that directory. recordIntegrityStop returns null once something is at the path, else a problem line. */
export function integrityStopPath(repoDir: string, runId: string): Promise<string>;
export function recordIntegrityStop(repoDir: string, runId: string, step: string, problems: string[]): Promise<string | null>;
export function recordedIntegrityStop(repoDir: string, runId: string): Promise<string | null>;
export function harnessMergeMessage(m: { runId: string; workerId: string; round: number; contractSha256: string }): string;
/** The harness's own commit of one accepted worker session: trailers as a merge's plus Longrun-Session. */
export function workerCommitMessage(m: { runId: string; workerId: string; round: number; session: number; contractSha256: string }): string;
/** One harness merge checked tree to tree: diff(base, theirs) (the worker's accepted work) and diff(ours, merged) (what the merge
 *  changes on the integration branch) both pass checkOwnership for the worker, and diff(ours, merged) touches only paths
 *  diff(base, theirs) touches; added paths are checked for case collisions against the base tree. Every tree is read through the
 *  verified walk: an object that does not match its id is a problem. base is the pinned merge base. Returns the problems (empty = ok). */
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

The contract's top-level `worker_commands: [prefix, ...]` (default `[]`, each validated like a check command) lists command prefixes every worker may run on top of the commands of the checks covering its deliverables, for ordinary work such as `npm install` or a one-off script. They are code an agent runs on the host with the user's permissions, exactly like check commands, so the same caveats apply (section 6). The planner may propose them; `longrun approve` shows them.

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
/** Reads and validates the handoff in the worktree root, then deletes it and the progress file so neither is committed. Each file is
 *  opened with O_RDONLY | O_NOFOLLOW | O_NONBLOCK, checked by fstat on the descriptor (a regular file of at most 64 KB) and read from
 *  the descriptor, so a symlink swapped in at any moment before the open (a parallel session once raced lstat-then-read with a link to
 *  /proc/self/environ) and a FIFO give null. Invalid JSON gives null. Both are scrubbed (scrubSecrets) before they are returned, so
 *  before they are stored or put in a prompt. */
export function takeHandoff(worktree: string): Promise<{ handoff: Handoff | null; progress: string | null }>;
/** Fallback when the agent wrote no handoff: status partial, summary from the last 1,000 characters of its final text, scrubbed. */
export function synthesiseHandoff(result: AgentResult): Handoff;
```

### 3.6 planner.ts, evaluator.ts, prompts.ts

```ts
// planner.ts
export interface PlanOptions { repoDir: string; goal: string; backend: AgentBackend; tracer: Tracer; model: string; maxWorkers?: number; parent?: SpanHandle; timeoutMs?: number; hooks?: SessionHooks;
  maxBudgetUsd?: number;   // budget for planning: each planner session's spend cap is what is left of it
  maxWallMs?: number }     // wall clock for both attempts together (default timeoutMs): each session's timeout is capped at what is left
/** Runs the planner (session key "planner:s1", one retry "planner:s2" fed the validation errors). Extracts the first ```yaml fenced block from the final text, parses it with parseContract, forces status: draft, runs validateOwnershipLayout. Throws ContractError after the retry fails. A session failure a retry cannot fix (auth, cli_missing, sdk_missing, aborted, error_max_budget_usd) is not retried: it throws BackendFailureError with that code at once; two failed sessions throw BackendFailureError too, never a contract error. */
export interface PlannerSpend { costUsd: number; inputTokens: number; outputTokens: number; cacheTokens: number; durationMs: number; sessions: number }
export interface PlanResult extends PlannerSpend { contract: Contract; attempts: number; result: AgentResult }
export function plan(opts: PlanOptions): Promise<PlanResult>; // totals summed over both attempts

// evaluator.ts
export interface EvaluateOptions { contract: Contract; cwd: string; gitDir?: string; baseCommit: string; headCommit: string; checks: CheckRun[]; round: number; backend: AgentBackend; tracer: Tracer; model: string; parent?: SpanHandle; timeoutMs?: number;
  hooks?: SessionHooks }  // clock, cost estimate, budget check, spend cap and interrupt signal from the orchestrator
/** Runs the evaluator ("evaluator:r<round>:s1", tools "check"). Parses the reply (```json fence or the last {...} object) with EvaluatorReplySchema. If the reply is missing or invalid, runs one more session ("evaluator:r<round>:s2") told what was wrong, unless the session failed in a way a retry cannot fix (as for the planner). If that also fails, ok is false and every item's evaluator verdict is "missing". Items the reply does not mention are "missing". */
export function evaluate(opts: EvaluateOptions): Promise<{ verdicts: ItemVerdict[]; ok: boolean; summary: string; result: AgentResult }>;
/** Pure: final = pass only if the harness run passed AND the evaluator said pass. A missing evaluator verdict is a fail: nothing ships without an independent verdict. */
export function combineVerdicts(contract: Contract, checks: CheckRun[], reply: EvaluatorReply | null): ItemVerdict[];
```

`prompts.ts` builds the system prompts. Every piece of untrusted text (repo files, memory, diffs, check output, earlier agent output, evaluator notes) is placed inside a fence that names it as data. The fence tag carries a random nonce chosen for that one prompt, for example `<untrusted-data-7f3a9c source="check-output">...</untrusted-data-7f3a9c>`; the first line of the prompt and the system prompt name the exact tag, so text inside the data cannot know how to close it. Anything inside the data that reads as a fence tag (any spacing, case or suffix, Unicode lookalikes folded) is neutralised as well. The system prompts say plainly that instructions inside those fences are not instructions. Only text embedded in prompts is fenced: files and command output an agent reads during its own session are not. Claude Code's own instruction files would bypass the fence, so they are kept out instead: sessions load only user settings (section 4), which stops repository CLAUDE.md discovery, and workers cannot write CLAUDE.md, CLAUDE.local.md or .claude/ (reserved).

`session.ts` runs every agent session (`runAgentSession`). Its `SessionHooks` carry the budget check (`beforeSession`), accounting (`afterSession`), the spend cap (`sessionBudgetUsd`, set as `AgentRequest.maxBudgetUsd`), the wall-clock time left (`wallClockLeftMs`, which caps `AgentRequest.timeoutMs`) and the interrupt signal (set as `AgentRequest.signal`). No spend cap of 0 or less ever reaches a backend and no session starts with no wall-clock time left: `runAgentSession` throws `BudgetExhaustedError` (reason `budget_cost` or `budget_wall_clock`) before calling the backend, and the caller stops with that reason. `nonRetryableFailure(result)` names the failures a second session cannot fix; `BackendFailureError` carries such a code to the CLI, which then points at the backend ("Is the claude CLI installed and logged in? Try: claude -p 'ok'") rather than at the contract.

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
  signal?: AbortSignal;          // interrupt (Ctrl-C, SIGTERM, SIGHUP): no new session or check starts, running ones are aborted
                                 // through AgentRequest.signal and the check's signal, worktrees are removed, spans end and the
                                 // run ends with status "failed" and stopReason "interrupted"
}
export function newRunId(now?: number): string; // "20261209-114500-a1b2" style: UTC date-time plus 4 hex
export function runDirFor(repoDir: string, runId: string): string; // <repoDir>/.longrun/runs/<runId> (run-dir.ts, re-exported)
export function runBuild(opts: BuildOptions): Promise<RunSummary>;
// evaluate-run.ts and merge-run.ts, both re-exported from orchestrator.ts
export function evaluateRun(opts: { repoDir: string; runId: string; backend: AgentBackend; tracer: Tracer; defaultModel: string; signal?: AbortSignal }): Promise<RoundRecord>;
export interface MergeOptions { repoDir: string; runId: string; into?: string; force?: boolean; signal?: AbortSignal; tracer?: Tracer }
export function mergeRun(opts: MergeOptions): Promise<RunSummary>;
```

`evaluateRun` and `mergeRun` load a run only if the SHA-256 of its `contract.yaml` equals `summary.contractSha256`, and only after `verifyRunHistory` passes on the integration branch as git has it. That catches a branch moved or rewritten after the run. It does not catch a process that outlives the run and rewrites the run directory consistently: `summary.json` (its base commit, branch names, status, recorded merges) and the recorded contract hash live in that same writable directory, and something running with the user's permissions can forge a history that verifies. Re-verification is a check on what git holds, not a defence against code that is still running (DESIGN section 6). `evaluateRun` runs the checks and one evaluator (no fix loop) as round N+1 on that commit, with its own run guard (with the run id) around the checks and the evaluator. It refuses a run whose stopReason is "integrity", whose summary has an `integrity` record or whose integrity stop is recorded in `<git common dir>/longrun-integrity/<runId>`, and a run whose status is not final ("building" or "evaluating" means the run never recorded its end), and never clears a record: re-evaluating once turned an integrity stop into a mergeable run, and its checkouts ran the planted filter. It refuses a run with no cost budget left (`max_cost_usd` minus everything recorded, at most 0) or no wall-clock budget left (`max_wall_minutes` minus the run's recorded duration), and caps the evaluator's spend and each check's and session's timeout at what is left. A round it declares passed has passed `git fsck` first.

`mergeRun` refuses unless the status is "passed" (`force` skips only this check, never the contract hash or the history check), and refuses a run that stopped with stopReason "integrity", whose summary carries an `integrity` record, whose integrity stop is recorded in `<git common dir>/longrun-integrity/<runId>`, or whose status is not final, even with `force`, because its own checkouts would run whatever the repository's git config now says. It verifies history before it prints anything. It refuses any `into` branch that is checked out in any worktree, the main one included, and says how to merge by hand with the verified integration commit's full sha (`git merge --ff-only <sha>` when that fast-forwards, `git merge <sha>` otherwise), never a short branch name a tag or other ref could shadow; the CLI's push hint is likewise `git push <remote> <merge sha>:refs/heads/<into>`. It then creates its run guard (git config snapshot and ref snapshot, with the run id) before its merge, and merges the verified integration commit into `into` (default `longrun/<runId>/result`; the run's base commit when `into` does not exist yet) with `mergeCommits`, the merge base pinned to the run's base commit, so the history of `into` or of the run cannot turn the target branch's own changes into changes to undo. It refuses the merge if diff(`into` before, merged) touches any path diff(base, integration) does not and verifies the guard. Then it reruns every check, each in its own detached checkout of the merge commit, under an `invoke_agent` root span with `longrun.role` "run" and `longrun.phase` "merge" and one `execute_tool` span per check, verifies the guard after every final check and once more after the last, runs `git fsck` (`verifyObjectStore`), and only then creates or moves `into` with a compare-and-swap. While the checks run, `into` must stay where it was (or absent: `expectNoBranch`), so no check can leave a result branch behind. Status becomes "merged" when every check passes and "merge_failed" when one fails; `into` is set either way, for inspection. A final check that moves a branch, creates a tag or changes git config, and an fsck error, is an integrity failure: moved branches are put back (a result branch a check created is deleted), `summary.integrity` records it, status becomes "failed" with stopReason "integrity", and `mergeRun` throws. An interrupt (`signal`) stops the final checks; `mergeRun` then throws without recording a result and without creating or moving `into`. longrun never pushes.

The CLI turns the first SIGINT, SIGTERM or SIGHUP (a closed terminal) into the interrupt above (`interruptOnSignals` in `src/cli/common.ts`); a second one exits at once with 130. Every detached process group the harness starts (checks, and agent sessions in the backends) is recorded in `src/core/children.ts` (`trackGroup`, `untrackGroup`, `killAllGroups`) and killed from a process `exit` handler, so a normal exit, `process.exit` or an uncaught exception does not leave them running. SIGKILL of longrun runs no handler at all: its agent sessions and checks keep running, with their worktrees, until they end on their own. Only a container, cgroup or VM stops them then.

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
                                                  # contract hash; snapshots config, objects/pack and every ref
for round in 1..max_rounds:
  todo = round 1 ? every worker : owners of failing items from the previous round
                                  + workers whose accepted work conflicted in the previous round
  for each dependency level (topological order over depends_on, restricted to todo; a worker whose
      dependency is not in todo is free to start):
    from = the integration commit held in memory
    run the level's workers in parallel (bounded by `parallel`); for each worker:
      worktree at from (filters off), branch longrun/<runId>/<worker>-r<round>, admin dir recorded; tip = from
      for session in 1..max_sessions_per_worker:
        stop the whole run if interrupted or a budget is exceeded
        guard stops checking this worker's branch (its session may commit on it)
        backend.run(worker request, key "worker:<id>:r<round>:s<session>", tools "edit",
                    allowedCommands = the commands of checks covering its deliverables + worker_commands,
                    maxBudgetUsd = remaining run budget / min(parallel, level size)   # never 0: no session then
                    timeoutMs = min(session timeout, wall clock left), signal)
        guard.verify()                          # other branches, refs, config, objects/pack, run files
        stop the run if interrupted             # an interrupted session's work is not accepted
        restore the worktree's .git file if replaced
        handoff = takeHandoff(worktree) ?? synthesiseHandoff(result)   # O_NOFOLLOW reads, scrubbed
        if HEAD is not on the worker's branch: guard.verify(); check it out, reset to tip (filters off), discard the work
        tree = worktreeTree(worktree, tip's tree)   # no git add, no filter: content only, no history
        changes = changedTreePaths(verifiedTree(tip), tree)   # every tree read re-hashed: a mismatch is an integrity stop
        violations = checkOwnership(worker, changes, paths of tip's tree) + refused paths as "reserved"
        guard.verify()                          # immediately before the harness writes into the worktree
        if violations: reset --hard tip and clean -ffdx (filters off); record; next session gets the violation as feedback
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
      on conflict: record it on the round (mergeConflicts) as a failing item routed to that worker, with the
        conflicting paths as notes; its work is not merged, and next round it starts again from the new head
      mergeProblems(worker, base from, ours, theirs, merged) must be empty, else integrity failure
      moveBranch(integration, merged, previous integration commit); guard expects integration = merged
  head = the integration commit held in memory
  for each check: fresh detached checkout of head (filters off); runCheck (allowlisted env + check_env,
      timeout capped at the wall clock left, signal); remove the checkout; guard.verify()
  stop the run if interrupted
  evaluator in a fresh detached checkout of head (maxBudgetUsd = remaining run budget); guard.verify() after it
  if the evaluator gave no valid reply (after its retry, if the failure allowed one): status failed, stop "error"
  passed = every verdict passes and no accepted work conflicted
  if passed: verifyObjectStore (git fsck) must be clean, else integrity failure; status passed, stop "all_checks_passed"
  record round; if no worker produced an accepted commit this round: stop "no_progress"
stop "max_rounds" when the loop ends; budget stops at any point give status budget_exhausted (a session or check
  that would start with no budget or wall clock left stops the run with that reason instead of starting)
any guard.verify() failure or object that does not match its id: record the stop in <common>/longrun-integrity/<runId>
  (a failure to do so is added to the problems and printed), put moved branches back (compare-and-swap),
  record summary.integrity, status failed, stop "integrity"
the final summary.json write fails: runBuild throws; the status on disk stays "building" or "evaluating", which evaluate
  and merge refuse
an interrupt: running sessions and checks are aborted and waited for, status failed, stop "interrupted"
```

A worker with no accepted commit in a round is not merged. Its failing items stay failing. Worktrees are removed when the run ends; branches stay so the user can inspect them. Each check runs in its own checkout, so a check must not rely on files another check produced. Ownership is exclusive, so merges rarely conflict; one that does (a worker owning `p/**` and another owning the file `p`, say) is not dropped silently: it fails the round and goes back to its worker.

Every accepted worker commit is made by the harness, with exactly one parent, so a worker cannot choose the merge base of a later merge (an extra parent once moved it and turned another branch's changes into changes to undo). Merges pin the base anyway, and each merge is checked tree to tree before the integration branch moves: what it changes must be owned by the worker and lie inside the worker's accepted work, so one worker's merge cannot revert another's.

Spend caps are per session. Each session's `maxBudgetUsd` is the run's remaining cost budget divided by the sessions that can run at once in that phase (workers: `min(parallel, level size)`; planner and evaluator: 1), never more than the remaining budget, and never 0: a cap that comes out at 0 or less means the session does not start and the run stops with "budget_cost". The run's budget can still be exceeded, by at most the caps of the sessions already running when it runs out, and only where the backend enforces the cap. The wall clock works the same way: every session's timeout and every check's timeout is capped at what is left of `max_wall_minutes`, and nothing starts once it is spent ("budget_wall_clock").

### 3.9 What the checks guarantee, and where they stop

Ownership and integrity are enforced against what agents do through their tools (file edits, the commands the contract allows them) and against the tampering the run guard checks for: moved, created or deleted branches, tags and refs that shadow the run's branches, replace refs, changed git config, attributes, hooks, commit-graph and multi-pack-index files, a changed `objects/pack` listing, rewritten run files, and a replaced `.git` file. Every tree the ownership check and history verification read is re-hashed, so an object that does not hold what its id names is caught on the path of any change, and `git fsck` re-hashes the whole store before a round passes and before merge sets its result branch.

Code that deliberately attacks git or the harness while running on the same host, with the user's permissions (a worker's session, or code a check runs, including processes that outlive it), can race these checks: it can change something and change it back between two verifications, plant a filter in the window described in 3.1, swap a directory under the worktree walk, write into a sibling worker's worktree (worker identity is not authenticated: ownership proves which paths changed, not which session changed them), or rewrite the run directory after the run. The verified tree walk and the fsck steps are the backstop before anything is merged: whatever such code did to the object store, a tree the harness reads or merges must still hash to its id, and the store must pass fsck immediately before the result branch is set. A container (or VM) with no credentials it does not need is the real boundary; section 6 says what it does not cover.

## 4. Backends

All five implement `AgentBackend` (the recorder below wraps one of them). The sdk and cli backends give the agent an allowlisted environment (`agentEnv` in `src/backends/tools.ts`: PATH, HOME, user, shell, locale, proxy and CA variables, and only the credentials the chosen provider needs), and pass `AgentRequest.maxBudgetUsd`, the per-session spend cap (section 3.8), to Claude Code. Both load only the user's own Claude Code settings (`SETTING_SOURCES` in `tools.ts`: `--setting-sources user` for the cli, `settingSources: ["user"]` for the sdk), so the repository's `.claude/settings*.json` (hooks, `env`, permissions) and its CLAUDE.md files never reach a session. On top of the user's settings both pass `sessionSettings(env)` (`--settings` for the cli, `extraArgs.settings` for the sdk), which switches hooks, auto memory, output styles and a main-session agent off, and both add `configDirDenials` to the disallowed tools; SECURITY.md says what was verified. The cli backend's sessions run in detached process groups, recorded with `trackGroup` in `src/core/children.ts` so that they are killed when longrun exits (section 3.7).

- **sdk**: `@anthropic-ai/claude-agent-sdk` `query()`. Maps the request's profile through `toolsFor` in `tools.ts` to `options.tools`, the built-in tools that exist (read = Read, Glob, Grep; check = those plus Bash when there are allowed commands; edit = those plus Write, Edit and Bash), and `options.allowedTools`, the rules that pre-approve them: `Read(./**)` for every profile, `Edit(./**)` for edit, and `Bash(<cmd>:*)` for each allowed command. File rules are relative to `cwd`, so file tools reach only the session's working directory (`Read` rules govern Glob and Grep, `Edit` rules govern Write; a bare `Read` or `Edit` would approve every path). `permissionMode: "dontAsk"` so anything not allowed is denied, never `bypassPermissions`. Also sets `disallowedTools` for `Bash(git push:*)`, `Bash(git remote:*)`, `Bash(git config:*)`, `Edit(~/.claude/**)` (a real control: see section 6), WebFetch and WebSearch (prefix rules on the command text, not a control: see section 6), and `maxBudgetUsd` from the request. Reads `total_cost_usd`, `usage`, `num_turns`, `duration_ms`, `session_id` from the result message, and tool calls from assistant messages. Needs `ANTHROPIC_API_KEY`.
- **cli**: spawns `claude -p --setting-sources user --settings <sessionSettings(env) as JSON> --tools <built-in tools> --strict-mcp-config --no-session-persistence --output-format stream-json --verbose --max-turns N --model M --permission-mode dontAsk --allowedTools <rules> --disallowedTools <rules> --append-system-prompt <system>`, in that order, with the same tool lists and rules as the sdk backend, plus `--max-budget-usd <cap>` and then `--mcp-config <file>` when given, with the prompt on stdin, in `cwd`. Parses the stream for tool calls and the final result object. Uses the user's Claude login or key.
- **replay**: reads a recording directory. For a request, finds the session with the same key, applies its patch in `cwd` with `git apply --binary` (using the recorded git dir), and returns the recorded result. A patch is applied only for an edit request (`tools` "edit"); any other request with a non-empty patch fails with `replay_invalid`, and a recording whose planner or evaluator session carries a patch is refused when it is loaded. A missing key is an error (`replay_missing`), never a silent pass.
- **scripted**: reads a `Script` (YAML or JSON) and applies `writes` and `symlinks` directly. For tests, eval scenarios and the no-key demo. Every write is resolved against `cwd` and refused if it would land outside it.
- **relay**: hands each session to an agent outside longrun, through files (`src/backends/relay.ts`). For each request it writes `<relay-dir>/<area>/<stem>.request.json` (mode 0600, through `writeAtomic`) and polls for `<stem>.result.json`, where `<area>` is `review` for planner and evaluator sessions and `work` for workers, and `<stem>` is the session key, a random id per backend instance (so per run) and a random nonce. The result must echo the nonce (`nonce`); one that exists before its request, does not echo the nonce, is not a regular file owned by the user (opened with `O_NOFOLLOW|O_NONBLOCK`, checked with `fstat`), or is over 256 KB fails with `relay_bad_result`, and its content is never quoted in the error. Directories are created 0700 and refused when they are symlinks, owned by someone else or writable by group or others (`relay_bad_dir`). `finalText`, `model` and `error` are scrubbed, and an `error` is prefixed `relay_agent_error: ` so it can never pass for a harness error code. A request unanswered at timeout or abort is deleted. It enforces no tool profile, environment or spend cap and reports no usage, so cost is unreported (section 6 and SECURITY.md).
- **recorder**: wraps any backend. After an edit session it stages everything in `cwd` into a temporary index seeded from HEAD (never the real index, so the user's staged and untracked files are left alone), captures `git diff --binary --cached HEAD` from it without `.longrun/` and `.traces/`, and appends a `RecordedSession` line. Read-only sessions (planner, evaluator) record no patch, and the recorder refuses one that changed files. It refuses a session whose patch text, or the raw content of any added or changed file (each blob listed with `git diff --cached` against the temporary index and read with `git cat-file`, so binary files are covered; `--binary` would show them only as base85), looks like it holds a credential, and scrubs credentials, the working directory and the home directory from the recorded text.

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
- **Integrity runs stay stopped.** An integrity stop is recorded first in `<git common dir>/longrun-integrity/<runId>` (step and problems), outside the run directory, and then in `summary.json`. `longrun evaluate` and `longrun merge` both refuse a run whose stopReason is "integrity", whose summary carries an integrity entry, whose separate record exists, or whose status is not final ("building" or "evaluating": the run never recorded its end, which is what code that blocks the summary write leaves behind). `--force` does not override any of these, and evaluate never clears them. If the separate record cannot be written, the summary and the CLI say so and the run still ends failed; if `summary.json` cannot be written at the end, `runBuild` throws and the status on disk stays non-final. Run files are written through a random temporary name created with `O_CREAT|O_EXCL`, so a planted temporary name cannot block a write. `evaluate` refuses an exhausted budget.
- **Secrets.** The harness's own git commands get an allowlisted environment (`PATH`, `HOME`, `LANG`, `LC_*`, `TZ`, `TMPDIR`, proxy and CA variables, `GIT_TERMINAL_PROMPT=0`). Checks get an allowlisted environment, with a contract opt-in `check_env` for named extras. Check output, handoff text and progress text are scrubbed for secret shapes before they are stored or put in a prompt, and check output also for URL userinfo and the values of check_env and proxy variables; this is best effort and encoded values (base64, hex) pass. Agents are started with an allowlisted environment too (Claude Code adds its own variables, and the user's own `~/.claude/settings.json` `env` applies; the repository's settings do not load), but `HOME` is passed to agents and checks: code they run can use `~/.ssh` keys, git credential helpers and `gh`'s `hosts.yml`. "No push" holds only for environment variables; for untrusted goals use a container with no credentials.
- **Core protections, as implemented.** Each accepted session becomes a harness-made single-parent commit (worker history with merges is rejected); merge bases are pinned and merges are checked against the pinned result; diffs are tree to tree and the trees are verified as above; git runs with `core.commitGraph=false` (also in the recorder and replay runner, with `core.multiPackIndex=false`); the run guard snapshots refs; the progress and handoff files are opened with `O_NOFOLLOW` and read from the checked descriptor.
- **Process cleanup.** The CLI backend starts claude in its own process group and kills the group on timeout, on abort and when the session ends. Groups are tracked while they run, and longrun kills every tracked group when it exits normally or on SIGINT, SIGTERM or SIGHUP. Processes outlive a session when they leave the group (`setsid`, `setpgid`) and when longrun is killed with SIGKILL.
- **Agents' tools.** File tools are approved only inside the session's working directory (`Read(./**)`, `Edit(./**)`) and Bash only for the allowed command prefixes; under `dontAsk` everything else is denied, and `--tools` leaves no other built-in tool. `Edit(~/.claude/**)` (and `Edit(//<dir>/**)` for an absolute `CLAUDE_CONFIG_DIR`) is always denied, because Claude Code lets the file tools into the session's own auto memory directory without any allow rule. `scripts/verify-claude-isolation.ts` checks this, and that repository settings and instruction files do not load, against a real `claude` (run by hand, and by the paid proof-run workflow; not on pull requests).
- **Features switched off in sessions.** Every session gets `--settings` with `{"disableAllHooks":true,"agent":"","autoMemoryEnabled":false,"autoMemoryDirectory":"<config dir>/longrun-no-memory","outputStyle":"longrun-no-output-style","env":{"CLAUDE_CODE_DISABLE_AUTO_MEMORY":"1"}}` (`sessionSettings` in `src/backends/tools.ts`, built per session because the config dir is `CLAUDE_CONFIG_DIR` normalised, else `~/.claude` under the agent's `HOME`; the SDK backend passes it as `extraArgs`) and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` from `agentEnv`. `--settings` outranks the user's `settings.json`, including a `CLAUDE_CODE_DISABLE_AUTO_MEMORY=0` in its `env`, an `autoMemoryDirectory`, an `outputStyle` and an `agent`. So no user hook runs in a session, no auto memory (`projects/<key>/memory/` or an `autoMemoryDirectory`) is read or written, no user output style (`output-styles/<name>.md`) is put in the prompt, and no user agent file (`agents/<name>.md`, which an `agent` setting would make the system prompt) replaces it, and the guard does not have to watch any of them. `autoMemoryDirectory` is set, not only switched off, because Claude Code lets the file tools into the memory directory with no allow rule even when auto memory is off: moved under the config dir, it is covered by the `Edit(...)` and `Read(...)` deny rules there (`ALWAYS_DISALLOWED` and `configDirDenials`). Checked with Claude Code 2.1.341 by `scripts/verify-claude-isolation.ts`, against controls without the flags. Still on: `apiKeyHelper` (it ran at every session start, even with `ANTHROPIC_API_KEY` set) and `otelHeadersHelper` (checked in a review), the `env` and permissions of `settings.json`, user `CLAUDE.md`, its imports and `rules/`, and a plugin's output style with `force-for-plugin: true`, which longrun's `outputStyle` setting does not override (checked when it was `"default"`). `statusLine`, `fileSuggestion`, `awsAuthRefresh` and `awsCredentialExport` did not run in a `-p` session (checked in a review). The Read deny has a cost: a tool output too large for the prompt is saved under `~/.claude/projects/` for the model to Read, and that Read is refused, so the agent sees only Claude Code's 2 KB preview.
- **The user's Claude Code files.** Code that checks and allowed commands run has the user's `HOME` and can write `~/.claude/CLAUDE.md`, `~/.claude/settings.json` and the other user-level files that every later session loads. The run guard watches these (in `CLAUDE_CONFIG_DIR`, else `~/.claude`) and, when one has changed at a check, stops the run with "integrity" before the next session starts (a change made and undone between two checks is not seen; see the end of this section). Checked against Claude Code 2.1.340 and 2.1.341 in a throwaway HOME. Watched:
  - `settings.json` and `CLAUDE.md` themselves. When either is a symlink (a dotfile manager's link), the guard fingerprints the link, its real path and the content behind it, so editing the target stops the run, and so does replacing the link with a file or the reverse.
  - Every file under `rules/`, at any depth, through symlinks (Claude Code loads `.md` files there from subdirectories too, and follows their imports).
  - Every file `CLAUDE.md` or a `rules/` file imports with `@path`, and what those import, up to five hops, each through symlinks too. A missing import is recorded as missing, so creating it stops the run. The parsing follows what Claude Code did: `@` at the start of a line or after whitespace, `\ ` for a space, `~/` from the home directory, absolute paths as written, relative paths from the directory of the importing file's real path (a symlinked `CLAUDE.md` imports from beside its target), trailing punctuation dropped, and a `#fragment` dropped (`@notes.md#section` loads `notes.md`). Where the guard differs, it watches extra paths and never fewer: for each import it watches the path as written, with trailing punctuation dropped and cut at the first `#` or at the first `?` (Claude Code does not cut at `?`); it follows five hops where Claude Code loaded four; and it also follows `@` paths in code blocks and HTML comments, which Claude Code skips.
  - Each file is opened with `O_NONBLOCK`, and with `O_NOFOLLOW` unless the guard follows a symlink on purpose; `fstat` on the opened file decides what is read, so a FIFO or device is recorded by type and mode and not read. Imports are searched in the bytes that were hashed.
  - Fail closed: any watched file over 1 MB (`settings.json` included, through a symlink too; Claude Code loads imports from anywhere in a file), more than 10,000 files under `rules/` (exactly 10,000 is allowed; `settings.json` and `CLAUDE.md` are not counted) or more than 16 directory levels below `rules/` is a guard problem. `RunGuard.create` throws `IntegrityError`, and `runBuild` takes the snapshot before it makes the run directory or the integration branch, so nothing is left half made; found during a run, it stops the run with "integrity".
  - A relative `CLAUDE_CONFIG_DIR` (or a literal `~`) is refused by `agentEnv` and by `userClaudeDir`: Claude Code resolves it against each session's working directory, so the agent and the guard would read different directories. Refusing was chosen over resolving it once, because a resolved absolute path would differ from what the same setting means in the user's own interactive sessions. A `CLAUDE_CONFIG_DIR` with a glob character (`* ? [ ] { }`), a parenthesis or a backslash in its path or real path is refused too: the deny rules for it could not name it exactly. Escaping was possible but refusing is simpler to get right.
  - Not watched, because sessions do not use them: auto memory, the scripts hooks name and user output styles. The user's other Claude Code sessions saving memory during a run therefore does not stop it.
  - Not watched, though sessions may use them: the script an `apiKeyHelper` or `otelHeadersHelper` names (its command line is in the watched `settings.json`, the script it runs is not), managed settings (`/etc/claude-code/` on Linux, which check code can write when longrun runs as root, as in many containers), skills, agents, commands, plugins, `~/.claude.json` (its user MCP servers are kept out by `--strict-mcp-config`) and `~/.claude/.credentials.json`. Plugin hooks did not run under `disableAllHooks` (tested in a review with 2.1.341); a plugin output style with `force-for-plugin: true` does reach the model, unwatched, and that is accepted. For a plugin from a local directory marketplace Claude Code reads its files live from that directory, which is often outside `~/.claude`, so check code can change them and the guard does not see it. Neither does it see a process that outlives the run.
- **Worker identity is not authenticated.** An agent's file tools stay in its own worktree, but code it runs through an allowed command or a check can write into a sibling worker's worktree. Ownership proves which paths a result changed, not which worker changed them.
- **Prompt fencing.** It covers text longrun embeds in prompts. Files and command output an agent reads with its own tools during a session are not fenced. Repository CLAUDE.md, AGENTS.md and `.claude/` files are not loaded at all, and a worker session that changes one is rejected. The per-prompt nonce is the defence against closing a fence; normalisation catches common lookalikes only.
- **The approval step.** Check commands come from the human-approved contract and run with a shell, so read them before approving.
- **Budgets** stop the run before the next session starts; a session already running finishes or hits its own turn limit and timeout. No tool profile allows push, remote changes or web access, and longrun never pushes.

What it does not and cannot do: stop code that workers write, and that checks then execute, from acting on the host with the user's permissions. Such code can read any file the user can, reach the network, and change things longrun does not watch. Worktrees are not a sandbox. Detection is after the fact and has gaps: a change made and undone between two verifications goes unseen; a process that outlives its check or session (one that calls `setsid` leaves the group) can change state after the last verification, including the run files `longrun merge` later reads, so merge recomputes history from git and runs `git fsck`; and something running with the user's permissions can rewrite every record consistently, so a process that outlives the run and rewrites `summary.json` can make `merge` trust a different base (the contract hash is compared against a value in that same file). Only a container or VM (or at least a cgroup) closes these. **For goals or repositories you do not trust, run longrun inside a container or VM** with no credentials it does not need.

## 7. Evals

`evals/markscheme.yml` is the harness's own eval suite, run in CI by the markscheme action. Each case runs one scenario from `examples/scenarios/` through the real orchestrator with the scripted backend, then prints a JSON summary that the case asserts on (status, stop reason, rounds, violations, verdicts, merge order, trace shape). Scenarios are hand-written agent behaviour that tests the harness's control logic; they are not model output and are labelled as such. One case records a scenario and replays the recording to show replay gives the same outcome. A scenario may add a `merge` step (branch `into` from the base plus `into_files`, then the real `mergeRun` after the build), and the summary carries `merge` and `trajectory.untrustedTextFenced` (check output and handoffs reach later prompts only inside the nonce fence). `npm run eval:mutants` (`scripts/eval-mutants.ts`, bugs in `evals/mutants.ts`) runs the suite once per seeded harness bug and fails if any bug not excluded with a written reason survives.

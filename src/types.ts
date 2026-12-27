// The contract between every module. If code and this file disagree, the code is wrong.
// Nothing here may name a lab or a model: labs are plain strings that come from config.

// ---------- models and sessions ----------
export type Role = "planner" | "builder" | "checker";
export type Difficulty = "easy" | "normal" | "hard";

/** One model longrun can use. `id` is what config and reports call it. */
export interface ModelRef {
  id: string;
  adapter: string; // claude | codex | gemini | generic | fake
  lab: string; // who makes the model, for "use a different lab to check"
  model?: string | undefined; // passed to the CLI as is; absent = the CLI's own default
  effort?: string | undefined;
  command?: string[] | undefined; // generic adapter: argv; prompt goes on stdin
  args?: string[] | undefined; // extra argv for the CLI, for example a local provider
  env?: Record<string, string> | undefined; // extra non-secret variables
  bin?: string | undefined; // path to the CLI when it is not on PATH
}

export interface AgentRequest {
  role: Role;
  prompt: string;
  cwd: string;
  /** read: the session must not change files. write: it may change files in cwd. Both may run commands. */
  access: "read" | "write";
  timeoutMs: number;
  /** The raw CLI output is written here (secrets scrubbed). */
  logFile?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface Usage {
  inputTokens: number; // uncached input
  cachedTokens: number;
  outputTokens: number; // includes reasoning tokens when the CLI reports them
  costUsd: number | null; // the CLI's own estimate, null when it gives none
  known: boolean; // false: the CLI reported no usage. Never treat unknown as zero.
}

/**
 * limit: the plan's usage limit is spent, use another lab. transient: busy or a network blip, wait and retry.
 * auth: not signed in or no credit. timeout / aborted: longrun stopped it. error: anything else.
 */
export type FailureKind = "limit" | "transient" | "auth" | "timeout" | "aborted" | "error";
export interface Failure {
  kind: FailureKind;
  message: string;
  resetsAt?: string | undefined; // ISO time, only when the CLI gave an unambiguous one
}

export interface AgentResult {
  ok: boolean;
  text: string; // the final reply
  usage: Usage;
  durationMs: number;
  sessionId?: string | undefined;
  model?: string | undefined; // what the CLI says it actually ran
  failure?: Failure | undefined; // set exactly when ok is false
}

export interface Adapter {
  name: string;
  /** Cheap check with no model call: is the CLI installed and does it look signed in? */
  available(ref: ModelRef): Promise<{ ok: boolean; reason: string }>;
  /** Never throws for a failed session: returns ok:false with a failure. */
  run(ref: ModelRef, req: AgentRequest): Promise<AgentResult>;
}

// ---------- plan ----------
/** Branching: this node runs only when an earlier node ended this way. */
export interface When {
  node: string;
  is?: "done" | "failed" | undefined; // default done
  outcome?: string | undefined; // the one-word OUTCOME the node reported, compared without case
}
export interface PlanNode {
  id: string; // kebab-case
  title: string;
  task: string; // everything the builder needs beyond the goal
  needs: string[];
  when?: When | undefined;
  difficulty: Difficulty;
  writes: string[]; // files or globs it is expected to write; advice, used to spot overlap
}
/** One line of the definition of done. `run` is a shell command that must exit 0; without it a checker judges the claim. */
export interface DoneItem {
  id: string;
  claim: string;
  run?: string | undefined;
}
export interface Plan {
  version: 2;
  goal: string;
  type: string; // job type: code, research, growth, document, or the user's own
  summary: string; // plain English, for the person approving
  assumptions: string[];
  left_out?: string[] | undefined; // what the goal asks for and this plan will not deliver; only a person can agree to it
  setup?: string | undefined; // shell command run once in each fresh checkout, for example "npm ci"
  protect: string[]; // globs builders may not change (for example existing tests); changes are undone
  nodes: PlanNode[];
  done: DoneItem[];
}

// ---------- checking (contract B) ----------
export type Verdict = "verified" | "refuted" | "unproven" | "skipped";
export interface ClaimResult {
  id: string; // DoneItem id, or "task" for a gap in the task as a whole
  claim: string;
  verdict: Verdict;
  evidence: string;
  checker: string; // "command", "markscheme (...)", "builtin:<model id>" or "none"
}

// ---------- run events: the append-only log is the only source of truth ----------
export type RunStatus = "planning" | "awaiting_approval" | "running" | "checking" | "paused" | "needs_you" | "done" | "failed" | "cancelled";

export type EventBody =
  | { kind: "run.created"; goal: string; type: string; base: string; branch: string; title: string }
  | { kind: "plan.proposed"; plan: Plan; hash: string; notes: string[] }
  | { kind: "run.approved"; hash: string; by: string }
  | { kind: "run.resumed"; reason: string }
  | { kind: "session"; role: Role; node?: string | undefined; model: string; lab: string; reason: string; ok: boolean; usage: Usage; durationMs: number; failure?: Failure | undefined }
  | { kind: "node.started"; node: string; attempt: number; model: string }
  | { kind: "node.done"; node: string; commit: string; summary: string; outcome: string | null; files: string[] }
  | { kind: "node.failed"; node: string; attempt: number; reason: string; final: boolean }
  | { kind: "node.skipped"; node: string; reason: string }
  | { kind: "plan.extended"; by: "repair" | "replan"; nodes: PlanNode[]; drop: string[]; reason: string }
  | { kind: "gate"; round: number; commit: string; claims: ClaimResult[]; passed: boolean }
  | { kind: "governor"; decision: GovernorDecision["action"]; reason: string }
  | { kind: "lab.limited"; lab: string; until: string; message: string }
  | { kind: "note"; text: string }
  | { kind: "run.finished"; status: "done" | "failed" | "needs_you" | "paused" | "cancelled"; result: string };
export type RunEvent = EventBody & { seq: number; at: string };

export type NodeStatus = "pending" | "running" | "done" | "failed" | "skipped";
export interface NodeState {
  node: PlanNode;
  status: NodeStatus;
  attempts: number;
  commit?: string | undefined;
  summary?: string | undefined;
  outcome?: string | null | undefined;
  lastFailure?: string | undefined;
  model?: string | undefined; // the model of the last attempt
  failedAt?: number; // event numbers, to tell whether a later step made good a failed one
  addedAt: number;
  dropped?: boolean; // by a new plan, so it never comes back
}
export interface GateRound {
  round: number;
  claims: ClaimResult[];
  passed: boolean;
}
export interface RunState {
  status: RunStatus;
  goal: string;
  type: string;
  title: string;
  base: string;
  branch: string;
  plan: Plan | null;
  planHash: string | null;
  approved: boolean;
  nodes: Map<string, NodeState>;
  gates: GateRound[];
  /** Check rounds before this index belong to an earlier go: a person resuming a stopped run gives it a fresh try. */
  gatesBefore: number;
  replans: number;
  governor: { decision: GovernorDecision["action"]; reason: string }[];
  limited: Map<string, string>; // lab -> ISO time until which it is not used
  spent: { sessions: number; tokens: number; unknownSessions: number; costUsd: number; activeMs: number };
  result: string | null;
}

// ---------- governor ----------
/** repair: one focused fix. switch: same fix, another model. replan: change the approach. stop: hand back honestly. */
export interface GovernorDecision {
  action: "repair" | "switch" | "replan" | "ask" | "stop";
  reason: string;
}

// ---------- config ----------
export type Part = "planner" | "checker" | "parallel" | "governor" | "memory" | "router";
export interface Budget {
  minutes: number;
  tokens: number; // uncached input + output, all sessions
  sessions: number;
}
export interface Config {
  model: string; // THE one line: auto, or a model id such as claude, codex, gemini, or id:model
  checker: string; // auto (another lab where possible) or a model id
  planner: string; // auto (same as model) or a model id
  models: ModelRef[]; // built-ins plus the user's own, in order of preference
  budget: Budget;
  sessionMinutes: number;
  parallel: number;
  push: boolean; // push the work branch and the run state after every step
  markscheme: string[] | null; // argv prefix of the markscheme CLI, null = built-in checker
  results: string; // measured results file the router reads and longrun appends to
  commonplace: { url: string; tokenEnv: string } | null;
  off: Part[]; // parts switched off, for ablations
}

// ---------- router ----------
export interface Choice {
  ref: ModelRef;
  reason: string;
}
/** One measured outcome. longrun appends its own; markscheme bench output is converted to the same shape. */
export interface Measured {
  model: string; // ModelRef id
  type: string; // job type
  role: Role;
  passed: boolean;
  tokens: number;
  ms: number;
  at: string;
  source: string; // "longrun" or "markscheme"
}

// ---------- live run state (contract A) ----------
export type LiveStatus = "queued" | "running" | "needs_you" | "checking" | "done" | "failed";
export interface Needs {
  question: string;
  options: string[];
  url: string | null;
}
export interface LiveEvent {
  kind: "progress" | "decision" | "check" | "handback" | "error";
  text: string;
  data?: unknown;
}
/** What came of one update. refused: the server will never take it. gone: it has no such run. failed: it may or may not have got through. */
export type LiveSent = { ok: true; id?: string; event?: string } | { ok: false; kind: "refused" | "gone" | "failed"; why: string };
export interface SeenEvent {
  id: string;
  kind: string;
  text: string;
}
/** Commonplace, or local files. No method may throw: a dead memory server must not stop a run. LiveRecord decides what is sent. */
export interface Commonplace {
  name: string;
  /** True when no server is configured, so local files are where the record belongs. */
  local: boolean;
  brief(task: string, maxTokens: number): Promise<string>; // contract C; "" when there is none
  start(run: { title: string; repo: string; agent: string; chat_url: string | null; parent_id: string | null }, unsure: boolean): Promise<LiveSent>; // with the run's id
  update(id: string, change: { status?: LiveStatus; needs?: Needs | null; event?: LiveEvent }): Promise<LiveSent>; // with the event's id
  finish(id: string, status: "done" | "failed", result: string): Promise<LiveSent>;
  events(id: string): Promise<SeenEvent[] | LiveSent>; // oldest first
  /** Try the server again now, though it did not answer a moment ago. */
  wake(): void;
  remember(lines: string[]): Promise<void>; // lessons, each starting with [observed]
  warnings(): string[]; // what else went wrong, for the report
}

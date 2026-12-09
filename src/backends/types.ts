// The one interface every agent backend implements: Claude Agent SDK, `claude -p`, replay and scripted.
// Shared contract file: builders import it and never edit it.

export type AgentRole = "planner" | "worker" | "evaluator";

/**
 * What an agent may do. Backends map these to their own tool allowlists.
 * - "read": read and search files only (planner).
 * - "check": read, search, and run the listed check commands only (evaluator).
 * - "edit": read, search, write and edit files in cwd, and run the listed commands (worker).
 * No profile ever allows git push, git remote, network fetch tools, or permission bypass.
 */
export type ToolProfile = "read" | "check" | "edit";

export interface AgentRequest {
  role: AgentRole;
  /** Human-readable agent name used in traces, e.g. "worker:parser" or "evaluator". */
  agentName: string;
  /**
   * Stable key for this session, used by the recorder and the replay backend.
   * Format: "planner:s<n>", "worker:<id>:r<round>:s<session>", "evaluator:r<round>:s<n>".
   */
  sessionKey: string;
  /** Working directory: the worker's worktree, or a read-only checkout for planner and evaluator. */
  cwd: string;
  /**
   * The git admin directory of cwd's worktree, recorded by the harness when it created the worktree.
   * When set, the recorder and replay run git with --git-dir/--work-tree instead of trusting the
   * `.git` file in cwd, which an agent could have replaced.
   */
  gitDir?: string;
  systemPrompt: string;
  prompt: string;
  model: string;
  maxTurns: number;
  tools: ToolProfile;
  /** Shell commands the agent may run (exact command prefixes), e.g. the contract's check commands. */
  allowedCommands: string[];
  timeoutMs: number;
  /**
   * Spend cap for this one session in US dollars, set by the harness from the run's remaining budget
   * divided by the sessions that can run at once. Backends that can enforce it pass it on (cli:
   * --max-budget-usd, sdk: maxBudgetUsd). Per session: sessions already running can still take the run
   * past its budget, by at most their own caps.
   */
  maxBudgetUsd?: number;
  signal?: AbortSignal;
}

export interface ToolCallRecord {
  name: string;
  /** Arguments as JSON text, truncated to 2,000 characters by the backend. */
  args: string;
  ok: boolean;
  /** Offsets in milliseconds from the session start. */
  startOffsetMs: number;
  endOffsetMs: number;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface AgentResult {
  /** False when the backend failed or the agent ended in an error state. */
  ok: boolean;
  /** The agent's final message text. Treated as untrusted data by every caller. */
  finalText: string;
  sessionId?: string;
  /** The model that actually ran (may differ from the request, e.g. "scripted"). */
  model: string;
  usage: Usage;
  /** Cost as reported by the backend, if it reports one. Otherwise the harness estimates from usage. */
  costUsd?: number;
  numTurns: number;
  durationMs: number;
  toolCalls: ToolCallRecord[];
  /** Short machine-readable reason when ok is false, e.g. "error_max_turns" (the SDK result subtype), "timeout", "auth", "replay_missing". */
  error?: string;
}

export interface AgentBackend {
  /** "sdk" | "cli" | "replay" | "scripted" or a test name. */
  readonly name: string;
  /** Provider name for traces, e.g. "anthropic" or "replay". */
  readonly provider: string;
  run(req: AgentRequest): Promise<AgentResult>;
}

export const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

export class BackendError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "BackendError";
    this.code = code;
  }
}

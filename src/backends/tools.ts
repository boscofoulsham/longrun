// Pure mapping from a tool profile to tool lists, plus the stream-message accumulator that the sdk and cli
// backends share (the SDK yields the same message objects that `claude -p --output-format stream-json` prints).
import type { AgentResult, ToolCallRecord, ToolProfile, Usage } from "./types.ts";
import { BackendError, ZERO_USAGE } from "./types.ts";

const READ_TOOLS = ["Read", "Glob", "Grep"];
const EDIT_TOOLS = ["Write", "Edit"];

/** Always denied, whatever the profile: publishing, remote changes, git config and web access. */
export const ALWAYS_DISALLOWED = [
  "Bash(git push:*)",
  "Bash(git remote:*)",
  "Bash(git config:*)",
  "WebFetch",
  "WebSearch",
];

/** One `Bash(<cmd>:*)` rule. Parentheses and backslashes are escaped so a command cannot close the rule early. */
function bashRule(command: string): string {
  const trimmed = command.trim();
  if (trimmed === "") throw new BackendError("bad_command", "An allowed command must not be empty");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new BackendError("bad_command", "An allowed command must not contain control characters or newlines");
  }
  const escaped = trimmed.replace(/[\\()]/g, (c) => `\\${c}`);
  return `Bash(${escaped}:*)`;
}

export function toolsFor(profile: ToolProfile, allowedCommands: string[]): { allowed: string[]; disallowed: string[] } {
  const allowed = [...READ_TOOLS];
  if (profile === "edit") allowed.push(...EDIT_TOOLS);
  if (profile === "check" || profile === "edit") {
    for (const cmd of allowedCommands) {
      const rule = bashRule(cmd);
      if (!allowed.includes(rule)) allowed.push(rule);
    }
  }
  return { allowed, disallowed: [...ALWAYS_DISALLOWED] };
}

const ARGS_LIMIT = 2000;
const AUTH_PATTERN = /auth|api key|api_key|\/login|401|unauthori[sz]ed|credit balance/i;

export function looksLikeAuthFailure(text: string): boolean {
  return AUTH_PATTERN.test(text);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
}

interface OpenCall {
  record: ToolCallRecord;
  done: boolean;
}

/** Folds stream messages into an AgentResult. Unknown message shapes are ignored. */
export class SessionAccumulator {
  private readonly startedAt: number;
  private readonly open = new Map<string, OpenCall>();
  private readonly calls: ToolCallRecord[] = [];
  private result: Record<string, unknown> | undefined;
  private sessionId: string | undefined;

  constructor(startedAt: number) {
    this.startedAt = startedAt;
  }

  get hasResult(): boolean {
    return this.result !== undefined;
  }

  handle(msg: unknown, now: number): void {
    if (!isRecord(msg)) return;
    if (typeof msg["session_id"] === "string") this.sessionId = msg["session_id"];
    const offset = Math.max(0, now - this.startedAt);
    if (msg["type"] === "result") {
      this.result = msg;
      return;
    }
    const message = msg["message"];
    if (!isRecord(message) || !Array.isArray(message["content"])) return;
    for (const block of message["content"]) {
      if (!isRecord(block)) continue;
      if (msg["type"] === "assistant" && block["type"] === "tool_use") {
        const id = typeof block["id"] === "string" ? block["id"] : `anon-${this.calls.length}`;
        let args: string;
        try {
          args = JSON.stringify(block["input"] ?? {}) ?? "{}";
        } catch {
          args = "{}";
        }
        const record: ToolCallRecord = {
          name: typeof block["name"] === "string" ? block["name"] : "unknown",
          args: args.slice(0, ARGS_LIMIT),
          ok: false,
          startOffsetMs: offset,
          endOffsetMs: offset,
        };
        this.calls.push(record);
        this.open.set(id, { record, done: false });
      } else if (msg["type"] === "user" && block["type"] === "tool_result") {
        const id = block["tool_use_id"];
        const call = typeof id === "string" ? this.open.get(id) : undefined;
        if (call && !call.done) {
          call.done = true;
          call.record.ok = block["is_error"] !== true;
          call.record.endOffsetMs = Math.max(call.record.startOffsetMs, offset);
        }
      }
    }
  }

  /** Builds the result. `failure` overrides everything when the session ended abnormally (timeout, abort). */
  finish(now: number, model: string, failure?: { error: string; finalText?: string }): AgentResult {
    const elapsed = Math.max(0, now - this.startedAt);
    for (const call of this.open.values()) {
      if (!call.done) call.record.endOffsetMs = Math.max(call.record.startOffsetMs, elapsed);
    }
    const r = this.result;
    const usageRaw = r && isRecord(r["usage"]) ? r["usage"] : {};
    const usage: Usage = r
      ? {
          inputTokens: num(usageRaw["input_tokens"]),
          outputTokens: num(usageRaw["output_tokens"]),
          cacheReadTokens: num(usageRaw["cache_read_input_tokens"]),
          cacheWriteTokens: num(usageRaw["cache_creation_input_tokens"]),
        }
      : { ...ZERO_USAGE };
    const base: AgentResult = {
      ok: false,
      finalText: "",
      model,
      usage,
      numTurns: r ? num(r["num_turns"]) : 0,
      durationMs: r && typeof r["duration_ms"] === "number" ? num(r["duration_ms"]) : Math.round(elapsed),
      toolCalls: this.calls,
    };
    if (this.sessionId !== undefined) base.sessionId = this.sessionId;
    if (r && typeof r["total_cost_usd"] === "number" && r["total_cost_usd"] >= 0) base.costUsd = r["total_cost_usd"];
    if (failure) {
      base.error = failure.error;
      base.finalText = failure.finalText ?? (typeof r?.["result"] === "string" ? r["result"] : "");
      return base;
    }
    if (!r) {
      base.error = "no_result";
      return base;
    }
    const text = typeof r["result"] === "string" ? r["result"] : "";
    base.finalText = text;
    const subtype = typeof r["subtype"] === "string" ? r["subtype"] : "unknown";
    if (subtype === "success" && r["is_error"] !== true) {
      base.ok = true;
    } else if (subtype === "success") {
      base.error = looksLikeAuthFailure(text) ? "auth" : "agent_error";
    } else {
      base.error = subtype;
    }
    return base;
  }
}

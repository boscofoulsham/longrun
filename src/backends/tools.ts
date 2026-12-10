// Pure mapping from a tool profile to tool lists, plus the stream-message accumulator that the sdk and cli
// backends share (the SDK yields the same message objects that `claude -p --output-format stream-json` prints).
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentResult, ToolCallRecord, ToolProfile, Usage } from "./types.ts";
import { BackendError, ZERO_USAGE } from "./types.ts";

// Shapes of credentials that must not reach a recording or a trace. Loose on purpose: a false positive
// costs a redaction or a refused recording, a false negative leaks a key.
const SECRET_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]+/, // Anthropic
  /\bsk-proj-[A-Za-z0-9_-]+/, // OpenAI project keys
  /\bsk-[A-Za-z0-9_-]{20,}/, // OpenAI and similar
  /\bgh[pousr]_[A-Za-z0-9]{8,}/, // GitHub ghp_ gho_ ghu_ ghs_ ghr_
  /github_pat_[A-Za-z0-9_]{20,}/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, // AWS access key ids
  /aws_secret_access_key["']?\s*[=:]\s*["']?[A-Za-z0-9/+=]{20,}/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
];

/** True when the text contains something shaped like a credential. */
export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(text));
}

/** Replaces anything shaped like a credential with [redacted]. */
export function scrubSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(new RegExp(re.source, `${re.flags}g`), "[redacted]");
  return out;
}

// Which built-in tools exist in a session (passed as --tools / `tools`). A tool not named here does not
// exist at all, so NotebookEdit, the web tools, Task and the rest cannot be called.
const READ_TOOLS = ["Read", "Glob", "Grep"];
const EDIT_TOOLS = ["Write", "Edit"];

/**
 * The pre-approval rules for file tools, scoped to the session's working directory (a worker's worktree, or
 * the planner's or evaluator's checkout).
 * A bare `Read` or `Edit` rule would approve any path on the machine. In Claude Code, `Read(...)` rules
 * also govern Glob and Grep, and `Edit(...)` rules govern Write as well as Edit (a `Write(...)` rule
 * matches nothing), so these two rules cover all five tools. Under `--permission-mode dontAsk` anything
 * no rule approves is denied, so a path outside the working directory, `..` included and symlinks
 * resolved, is refused. Checked with Claude Code 2.1.340 and 2.1.341 (scripts/verify-claude-isolation.ts).
 */
export const READ_RULES: readonly string[] = ["Read(./**)"];
export const EDIT_RULES: readonly string[] = ["Edit(./**)"];

/**
 * Which Claude Code settings files agent sessions load. "user" is ~/.claude/settings.json, written by the
 * user, which can hold what their own login or gateway needs (apiKeyHelper, proxy env). "project" and
 * "local" are files in the repo, which the repo's author or a worker controls: their hooks would run before
 * approval and their `env` could redirect the API key. Claude Code ties project CLAUDE.md discovery to
 * the project source, so leaving it out also stops CLAUDE.md and AGENTS.md files in the repo reaching any session.
 */
export const SETTING_SOURCES: readonly string[] = ["user"];

/** The directory sessions' auto memory is moved to: inside the config dir, so the deny rules cover it. */
export const NO_MEMORY_DIR = "longrun-no-memory";

/**
 * Claude Code's config directory for a session with this environment: an absolute CLAUDE_CONFIG_DIR,
 * normalised, else ~/.claude under the environment's HOME (the home Claude Code itself will use).
 * agentEnv has already refused a relative CLAUDE_CONFIG_DIR.
 */
export function claudeConfigDir(env: NodeJS.ProcessEnv): string {
  const dir = env["CLAUDE_CONFIG_DIR"];
  if (dir !== undefined && dir !== "" && isAbsolute(dir)) return resolve(dir);
  const home = env["HOME"];
  return join(home !== undefined && isAbsolute(home) ? home : homedir(), ".claude");
}

/**
 * Settings every agent session gets on top of the user's (the CLI's --settings, which outranks
 * ~/.claude/settings.json). They switch off user-level features, so the run guard does not have to
 * watch what they load or run:
 * - hooks (disableAllHooks): no hook from the user's settings runs, so the scripts hooks name are not
 *   watched;
 * - auto memory (autoMemoryEnabled false, and CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 in `env`): neither
 *   projects/<key>/memory/ nor an autoMemoryDirectory is read or written. The `env` entry is needed
 *   because a CLAUDE_CODE_DISABLE_AUTO_MEMORY=0 in the user's own settings `env` would otherwise turn it
 *   back on; this one outranks it;
 * - the user's autoMemoryDirectory: Claude Code lets the file tools into the memory directory without
 *   any allow rule, even with auto memory off, so a user's autoMemoryDirectory outside the config dir
 *   would be a way out of the working directory. This one replaces it with a directory inside the
 *   config dir, where the deny rules (ALWAYS_DISALLOWED, configDirDenials) refuse every file tool;
 * - output styles (outputStyle "default"): a user's outputStyle would put
 *   <config dir>/output-styles/<name>.md, which the guard does not watch, into every system prompt.
 *   A plugin output style with force-for-plugin still applies (SECURITY.md).
 * Checked with Claude Code 2.1.341 in a throwaway HOME (scripts/verify-claude-isolation.ts), against
 * controls without the flag. Not switched off: apiKeyHelper and other settings that name a command
 * still run, the user's CLAUDE.md, its imports and rules/ still load. Hooks from managed settings
 * (/etc/claude-code) are the administrator's and are not affected.
 */
export function sessionSettings(env: NodeJS.ProcessEnv): Record<string, unknown> {
  return {
    disableAllHooks: true,
    // A user `agent` setting makes ~/.claude/agents/<name>.md the main system prompt of every session,
    // and that file is not watched; the empty string selects the default prompt (checked with 2.1.341).
    agent: "",
    autoMemoryEnabled: false,
    autoMemoryDirectory: join(claudeConfigDir(env), NO_MEMORY_DIR),
    // A name no style file has, so Claude Code falls back to its built-in default. "default" itself is
    // not safe: a user file output-styles/default.md (name: default) overrides the built-in one.
    outputStyle: "longrun-no-output-style",
    env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
  };
}

/**
 * Denied whatever the profile. This is a PREFIX rule on the command text, not a control. It stops the
 * plain forms (`git push origin main`) and nothing cleverer: `git -C . push`, `env git push` or a
 * script that runs git all bypass it. The controls that hold are in the harness (ownership enforcement,
 * integrity checks on every commit it merges, no push anywhere in longrun) and in `agentEnv` below,
 * which keeps token variables such as GH_TOKEN out of the agent's environment. That does not make a
 * push impossible: HOME is passed, so code a check runs can use the user's SSH keys and git credential
 * helpers. Allowed check commands also run code the worker wrote, so the edit profile is close to a
 * shell; for untrusted goals use a container.
 *
 * `Edit(~/.claude/**)` and `Read(~/.claude/**)` are real controls for the file tools: Claude Code lets
 * Write, Edit and Read into the session's own auto memory directory (~/.claude/projects/<key>/memory/,
 * or the autoMemoryDirectory) without any allow rule, even with auto memory switched off (checked with
 * 2.1.341), and a deny rule is the one thing that outranks that. The run guard does not watch auto
 * memory, so without them a worker could read the user's memory or leave instructions there for the
 * user's own later sessions. configDirDenials adds the same for a CLAUDE_CONFIG_DIR.
 */
export const ALWAYS_DISALLOWED = [
  "Bash(git push:*)",
  "Bash(git remote:*)",
  "Bash(git config:*)",
  "Edit(~/.claude/**)",
  "Read(~/.claude/**)",
  "WebFetch",
  "WebSearch",
];

const PASS_THROUGH = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "TMPDIR", "TZ",
  // Network plumbing, not credentials: without these, agents behind a corporate or sandbox proxy
  // cannot reach the model at all. A proxy URL with a password in it is the user's own choice.
  "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
]);
// What Claude Code needs to authenticate. ANTHROPIC_BASE_URL is deliberately absent: it can redirect
// the key to another server, so it only gets through when the caller passes it in `extra`.
const AUTH = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
]);
const BEDROCK_VARS = [
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_PROFILE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
];
const VERTEX_VARS = [
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLOUD_ML_REGION",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
];
const FOUNDRY_VARS = ["ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_RESOURCE", "ANTHROPIC_FOUNDRY_BASE_URL"];

function flagSet(value: string | undefined): boolean {
  return value !== undefined && value !== "" && !/^(0|false|no|off)$/i.test(value);
}

/**
 * The environment an agent process gets: an allowlist, not a copy of the parent's. Anything not named
 * here (GH_TOKEN, GITHUB_TOKEN, AWS keys, OPENAI_API_KEY, any *_SECRET) never reaches the agent, or
 * the commands it runs. Cloud-provider variables pass only when the matching CLAUDE_CODE_USE_* flag
 * is set. `extra` is applied next and may add anything, including ANTHROPIC_BASE_URL. Last of all,
 * CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 is set, so no session reads or writes auto memory.
 *
 * CLAUDE_CONFIG_DIR must be absolute (an empty one is dropped, as if unset). Claude Code resolves a
 * relative one, or a literal `~`, against the session's working directory, so a worker would load user
 * settings and their hooks from its own worktree, while the run guard watches the directory resolved
 * from longrun's. Refusing is simpler to reason about than resolving it once here: the guard
 * (userClaudeDir in core/integrity.ts) refuses it the same way, so both sides agree. Both also refuse
 * one with glob characters, parentheses or a backslash in it (assertRuleSafeConfigDir).
 */
export function agentEnv(base: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const keep = (name: string) => {
    const v = base[name];
    if (v !== undefined) env[name] = v;
  };
  for (const name of Object.keys(base)) {
    if (PASS_THROUGH.has(name) || AUTH.has(name) || name.startsWith("LC_")) keep(name);
  }
  if (flagSet(base["CLAUDE_CODE_USE_BEDROCK"])) BEDROCK_VARS.forEach(keep);
  if (flagSet(base["CLAUDE_CODE_USE_VERTEX"])) {
    VERTEX_VARS.forEach(keep);
    for (const name of Object.keys(base)) if (name.startsWith("VERTEX_REGION_CLAUDE_")) keep(name);
  }
  if (flagSet(base["CLAUDE_CODE_USE_FOUNDRY"])) FOUNDRY_VARS.forEach(keep);
  Object.assign(env, extra);
  // Set after extra on purpose: no caller turns auto memory back on (see sessionSettings).
  env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"] = "1";
  const home = env["HOME"];
  if (home !== undefined && home !== "" && !isAbsolute(home)) {
    throw new Error(
      `HOME must be an absolute path, not ${JSON.stringify(home)}: Claude Code would resolve ~/.claude against each session's working directory, so sessions would load user settings, helpers and CLAUDE.md from the repository they work in.`,
    );
  }
  const configDir = env["CLAUDE_CONFIG_DIR"];
  if (configDir === "") delete env["CLAUDE_CONFIG_DIR"];
  else if (configDir !== undefined && !isAbsolute(configDir)) {
    throw new Error(
      `CLAUDE_CONFIG_DIR must be an absolute path, not ${JSON.stringify(configDir)}: Claude Code would resolve it against each session's working directory, so sessions would load user settings and hooks from the repository they work in. Set it to an absolute path or unset it.`,
    );
  } else if (configDir !== undefined) assertRuleSafeConfigDir(resolve(configDir));
  return env;
}

// Characters that mean something in a permission rule's path (glob syntax, and the parentheses and
// backslash that delimit and escape a rule). A config dir path holding one would make its deny rule
// match something else, or nothing, so it is refused rather than escaped.
const RULE_SPECIAL = /[*?[\]{}()\\]/;

/**
 * Refuses a CLAUDE_CONFIG_DIR whose path a permission rule cannot name exactly. Exported so the run
 * guard (userClaudeDir) refuses the same paths at the start of a run.
 */
export function assertRuleSafeConfigDir(dir: string): void {
  if (RULE_SPECIAL.test(dir)) {
    throw new Error(
      `CLAUDE_CONFIG_DIR must not contain any of * ? [ ] { } ( ) or a backslash, as ${JSON.stringify(dir)} does: the rule that denies the file tools there would match a different path. Move the config directory to a plain path.`,
    );
  }
}

/**
 * The deny rules for a CLAUDE_CONFIG_DIR in the agent's environment, which ALWAYS_DISALLOWED's
 * `~/.claude/**` rules do not cover: Edit and Read, for the path normalised (Claude Code compares
 * rules against a normalised path, so `/a//cfg/./` would otherwise match nothing) and, when it
 * differs, for its real path. Claude Code writes an absolute path in a rule as `//path`. agentEnv has
 * already refused a relative one; a path with glob characters or parentheses is refused here.
 */
export function configDirDenials(env: NodeJS.ProcessEnv): string[] {
  const raw = env["CLAUDE_CONFIG_DIR"];
  if (raw === undefined || raw === "" || !isAbsolute(raw)) return [];
  const dirs = [resolve(raw)];
  try {
    const real = realpathSync(dirs[0] as string);
    if (real !== dirs[0]) dirs.push(real);
  } catch {
    // Not there yet: Claude Code creates it, at the path as given.
  }
  for (const dir of dirs) assertRuleSafeConfigDir(dir);
  return dirs.flatMap((dir) => {
    const body = dir === "/" ? "" : dir;
    return [`Edit(/${body}/**)`, `Read(/${body}/**)`];
  });
}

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

/**
 * The tools a profile gets. `tools` names the built-in tools that exist; `allowed` pre-approves them, file
 * tools only inside the working directory and Bash only for commands that start with an allowed prefix.
 */
export function toolsFor(
  profile: ToolProfile,
  allowedCommands: string[],
): { tools: string[]; allowed: string[]; disallowed: string[] } {
  const tools = [...READ_TOOLS];
  const allowed = [...READ_RULES];
  if (profile === "edit") {
    tools.push(...EDIT_TOOLS);
    allowed.push(...EDIT_RULES);
  }
  if (profile === "check" || profile === "edit") {
    for (const cmd of allowedCommands) {
      const rule = bashRule(cmd);
      if (!allowed.includes(rule)) allowed.push(rule);
    }
    if (allowed.some((r) => r.startsWith("Bash("))) tools.push("Bash");
  }
  return { tools, allowed, disallowed: [...ALWAYS_DISALLOWED] };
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
          args: scrubSecrets(args).slice(0, ARGS_LIMIT),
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
    const result = this.build(now, model, failure);
    // Traces carry these fields, so secrets are removed here, for every backend.
    result.finalText = scrubSecrets(result.finalText);
    return result;
  }

  private build(now: number, model: string, failure?: { error: string; finalText?: string }): AgentResult {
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

// Claude Code, headless. Flags checked against `claude --help` 2.1.358.
import type { Adapter, AgentRequest, AgentResult, ModelRef, Usage } from "../types.ts";
import { classifyFailure } from "./process.ts";
import { apiKeysAllowed, childEnv, findBinary, lastWords, num, type Outcome, parseLine, probe, record, runSession, str, toResult, unusedKey } from "./common.ts";

// Naming the tools keeps their definitions small and leaves subagents and workflows out.
const WRITE_TOOLS = "Bash,Edit,Write,Read,Glob,Grep,WebSearch,WebFetch";
const READ_TOOLS = "Bash,Read,Glob,Grep,WebSearch,WebFetch";

const env = (ref: ModelRef): Record<string, string> =>
  childEnv(ref, ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", ...(apiKeysAllowed() ? ["ANTHROPIC_API_KEY"] : [])]);

function argvFor(ref: ModelRef, req: AgentRequest): string[] {
  const tools = req.access === "write" ? WRITE_TOOLS : READ_TOOLS;
  return [
    ref.bin ?? "claude",
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    ...(ref.model ? ["--model", ref.model] : []),
    ...(ref.effort ? ["--effort", ref.effort] : []),
    // Bypass mode is refused to root, so edits are accepted and each tool is allowed by name.
    "--permission-mode", "acceptEdits",
    "--tools", tools,
    "--allowedTools", tools,
    ...(req.access === "read" ? ["--disallowedTools", "Edit,Write,NotebookEdit"] : []),
    // The repository under work must not bring its own hooks, settings or servers.
    "--setting-sources", "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    ...(ref.args ?? []),
  ];
}

function usageOf(result: Record<string, unknown>): { usage: Usage; model?: string } | undefined {
  const cost = typeof result["total_cost_usd"] === "number" ? result["total_cost_usd"] : null;
  const usage: Usage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: cost, known: true };
  // modelUsage covers every model the session billed; `usage` does not.
  const models = Object.entries(record(result["modelUsage"]) ?? {});
  let model: string | undefined;
  let most = -1;
  for (const [name, value] of models) {
    const m = record(value) ?? {};
    usage.inputTokens += num(m["inputTokens"]) + num(m["cacheCreationInputTokens"]);
    usage.cachedTokens += num(m["cacheReadInputTokens"]);
    usage.outputTokens += num(m["outputTokens"]);
    if (num(m["outputTokens"]) > most) [most, model] = [num(m["outputTokens"]), name];
  }
  if (!models.length) {
    const u = record(result["usage"]);
    if (!u) return undefined;
    usage.inputTokens = num(u["input_tokens"]) + num(u["cache_creation_input_tokens"]);
    usage.cachedTokens = num(u["cache_read_input_tokens"]);
    usage.outputTokens = num(u["output_tokens"]);
  }
  // A refused request reports all zeros, which is not a measurement.
  if (result["is_error"] === true && usage.inputTokens + usage.cachedTokens + usage.outputTokens === 0) return undefined;
  return { usage, ...(model ? { model } : {}) };
}

export const claude: Adapter = {
  name: "claude",

  async available(ref) {
    const bin = ref.bin ?? "claude";
    if (!findBinary(bin)) return { ok: false, reason: `${bin} is not installed.` };
    const proc = await probe([bin, "auth", "status"], env(ref));
    let status: Record<string, unknown> | null = null;
    try {
      status = record(JSON.parse(proc.stdout));
    } catch {
      // older output, or an error message
    }
    return proc.code === 0 && status?.["loggedIn"] === true
      ? { ok: true, reason: `${bin} is signed in.` }
      : { ok: false, reason: `${bin} is not signed in (try "claude setup-token").${unusedKey("ANTHROPIC_API_KEY")}` };
  },

  async run(ref, req): Promise<AgentResult> {
    let result: Record<string, unknown> | undefined;
    let limit: Record<string, unknown> | undefined;
    let sessionId: string | undefined;
    let model: string | undefined;
    const argv = argvFor(ref, req);
    const proc = await runSession(argv, env(ref), req, (line) => {
      const event = parseLine(line);
      if (!event) return;
      sessionId = str(event["session_id"]) ?? sessionId;
      if (event["type"] === "system" && event["subtype"] === "init") model = str(event["model"]);
      else if (event["type"] === "rate_limit_event") limit = record(event["rate_limit_info"]) ?? limit;
      else if (event["type"] === "result") result = event;
    });
    const used = result ? usageOf(result) : undefined;
    const outcome: Outcome = { text: str(result?.["result"]) ?? "", usage: used?.usage, sessionId, model: used?.model ?? model };

    // At a usage limit the result can read subtype "success" with is_error true.
    if (!result || result["is_error"] === true || result["subtype"] !== "success") {
      const errors = Array.isArray(result?.["errors"]) ? (result["errors"] as unknown[]).join("; ") : "";
      const message = str(result?.["result"]) || errors || (result ? `Session ended: ${str(result["subtype"])}.` : lastWords(proc));
      const status = result?.["api_error_status"];
      const byText = classifyFailure(message).kind;
      let kind = byText;
      if (/temporarily limiting requests/i.test(message)) kind = "transient";
      else if (limit?.["status"] === "rejected") kind = limit["errorCode"] === "credits_required" ? "auth" : "limit";
      else if (status === 401 || status === 403) kind = "auth";
      else if (status === 429) kind = byText === "limit" ? "limit" : "transient";
      else if (typeof status === "number" && status >= 500) kind = "transient";
      const resets = kind === "limit" && limit?.["status"] === "rejected" ? num(limit["resetsAt"]) : 0;
      outcome.failure = { kind, message, ...(resets ? { resetsAt: new Date(resets * 1000).toISOString() } : {}) };
    }
    return toResult(proc, argv, outcome);
  },
};

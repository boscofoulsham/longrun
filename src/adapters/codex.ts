// Codex CLI, non-interactive. Flags checked against `codex exec --help` 0.180.0.
import type { Adapter, AgentRequest, AgentResult, ModelRef, Usage } from "../types.ts";
import { apiKeysAllowed, childEnv, findBinary, lastWords, num, type Outcome, parseLine, probe, record, runSession, str, toResult, unusedKey } from "./common.ts";

const env = (ref: ModelRef): Record<string, string> =>
  childEnv(ref, ["CODEX_HOME", "CODEX_CA_CERTIFICATE", ...(apiKeysAllowed() ? ["OPENAI_API_KEY", "CODEX_API_KEY"] : [])]);

function argvFor(ref: ModelRef, req: AgentRequest): string[] {
  return [
    ref.bin ?? "codex",
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--ephemeral",
    "-s", req.access === "write" ? "workspace-write" : "read-only",
    "-C", req.cwd,
    ...(ref.model ? ["-m", ref.model] : []),
    ...(ref.effort ? ["--effort", ref.effort] : []),
    "--no-subagents",
    ...(ref.args ?? []),
    "-", // the prompt comes on stdin
  ];
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Only the dated form is unambiguous. It is in the CLI's local time, which is also ours. */
function resetTime(message: string): string | undefined {
  const m = /try again at ([A-Z][a-z]{2})\w* (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) (\d{1,2}):(\d{2}) ([AP])M/i.exec(message);
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[1]!.toLowerCase());
  if (month < 0) return undefined;
  const hour = (Number(m[4]) % 12) + (m[6]!.toUpperCase() === "P" ? 12 : 0);
  return new Date(Number(m[3]), month, Number(m[2]), hour, Number(m[5])).toISOString();
}

export const codex: Adapter = {
  name: "codex",

  async available(ref) {
    const bin = ref.bin ?? "codex";
    if (!findBinary(bin)) return { ok: false, reason: `${bin} is not installed.` };
    // A local model server needs no sign-in.
    if (ref.args?.some((a) => a === "--oss" || a.startsWith("--local-provider") || /^model_providers?[.=]/.test(a))) return { ok: true, reason: `${bin} uses the provider set in args.` };
    if (apiKeysAllowed() && (process.env["CODEX_API_KEY"] || process.env["OPENAI_API_KEY"])) return { ok: true, reason: `${bin} has an API key.` };
    const proc = await probe([bin, "login", "status"], env(ref));
    return proc.code === 0 ? { ok: true, reason: `${bin} is signed in.` } : { ok: false, reason: `${bin} is not signed in (try "codex login --device-auth").${unusedKey("CODEX_API_KEY", "OPENAI_API_KEY")}` };
  },

  async run(ref, req): Promise<AgentResult> {
    let text = "";
    let sessionId: string | undefined;
    let failed: string | undefined;
    let lastError: string | undefined;
    let completed = false;
    const usage: Usage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: null, known: true };
    const argv = argvFor(ref, req);
    const proc = await runSession(argv, env(ref), req, (line) => {
      const event = parseLine(line);
      if (!event) return;
      const type = event["type"];
      if (type === "thread.started") sessionId = str(event["thread_id"]);
      else if (type === "item.completed") {
        const item = record(event["item"]);
        if (item?.["type"] === "agent_message") text = str(item["text"]) ?? text;
      } else if (type === "turn.completed") {
        const u = record(event["usage"]);
        if (!u) return;
        completed = true;
        usage.inputTokens += Math.max(0, num(u["input_tokens"]) - num(u["cached_input_tokens"]));
        usage.cachedTokens += num(u["cached_input_tokens"]);
        usage.outputTokens += num(u["output_tokens"]); // reasoning is already inside this
      } else if (type === "turn.failed") failed = str(record(event["error"])?.["message"]) ?? "The turn failed.";
      else if (type === "error") lastError = str(event["message"]) ?? lastError;
    });
    const outcome: Outcome = { text, sessionId, usage: completed ? usage : undefined };
    // `error` events can be passing retries, so they only matter when the turn did not finish.
    if (failed !== undefined || proc.code !== 0 || !completed) {
      const message = failed ?? lastError ?? lastWords(proc);
      outcome.failure = { message, resetsAt: resetTime(message) };
    }
    return toResult(proc, argv, outcome);
  },
};

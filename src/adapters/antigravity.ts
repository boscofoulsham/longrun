// Antigravity CLI (`agy`), the way in for personal Google plans since Gemini CLI stopped serving them on 18 June 2026.
// Flags and events come from its documentation and a recorded signed-out run of agy 1.6.1. Not run live yet.
import type { Adapter, AgentRequest, AgentResult, ModelRef } from "../types.ts";
import { childEnv, findBinary, lastWords, num, type Outcome, parseLine, probe, record, runSession, str, toResult } from "./common.ts";

const ALLOW = { read: ["read_file(*)", "command(*)", "read_url(*)"], write: ["read_file(*)", "command(*)", "read_url(*)", "write_file(*)"] };
const ACTIONS = ["read_file(*)", "command(*)", "write_file(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"];

const env = (ref: ModelRef): Record<string, string> => ({ ...childEnv(ref, []), AGY_CLI_DISABLE_AUTO_UPDATE: "true" });

function argvFor(ref: ModelRef, access: AgentRequest["access"]): string[] {
  const allow = ALLOW[access];
  // An action without a rule ends the turn with no answer, so everything else is refused by name.
  const permissions = { allow, ask: [], deny: ACTIONS.filter((a) => !allow.includes(a)) };
  return [
    ref.bin ?? "agy",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--no-server", // a shared server would keep the environment of whoever started it
    "--disable-slash-commands",
    "--settings", JSON.stringify({ agentMode: "", toolPermission: "request-review", permissions, useG1Credits: false }), // credits cost extra
    ...(ref.model ? ["--model", ref.model] : []),
    ...(ref.effort ? ["--effort", ref.effort] : []),
    ...(ref.args ?? []),
  ];
}

export const antigravity: Adapter = {
  name: "antigravity",

  async available(ref) {
    const bin = ref.bin ?? "agy";
    if (!findBinary(bin)) return { ok: false, reason: `${bin} is not installed.` };
    // It also serves Claude and GPT. Under this lab's name they would make a check look independent when it is not.
    if (ref.model && !/^gemini/i.test(ref.model)) return { ok: false, reason: `${bin} is only used for Gemini models here.` };
    const proc = await probe([bin, "login", "--status"], env(ref));
    const ok = proc.code === 0 && !/not signed in/i.test(proc.stdout + proc.stderr);
    return { ok, reason: ok ? `${bin} is signed in.` : `${bin} is not signed in. Run: ${bin} login` };
  },

  async run(ref, req): Promise<AgentResult> {
    let result: Record<string, unknown> | null = null;
    const argv = argvFor(ref, req.access);
    const message = `${JSON.stringify({ event: "user", message: { content: req.prompt } })}\n`;
    const proc = await runSession(argv, env(ref), { ...req, prompt: message }, (line) => {
      const event = parseLine(line);
      if (event?.["event"] === "result") result = record(event["result"]);
    });
    const r = (result ?? {}) as Record<string, unknown>;
    const u = record(r["usage"]) ?? {};
    const [inputTokens, cachedTokens, outputTokens] = [num(u["input_tokens"]), num(u["cache_read_tokens"]), num(u["output_tokens"])];
    const outcome: Outcome = {
      text: str(r["response"]) ?? "", sessionId: str(r["conversation_id"]) || undefined, model: ref.model,
      ...(inputTokens + outputTokens > 0 ? { usage: { inputTokens, cachedTokens, outputTokens, costUsd: null, known: true } } : {}),
    };
    if (r["status"] !== "SUCCESS" || proc.code !== 0) outcome.failure = { message: [str(r["error"]), lastWords(proc)].filter(Boolean).join("\n") };
    // A refused action is reported as a success with nothing in it.
    else if (!outcome.text.trim()) outcome.failure = { kind: "error", message: `the session ended without an answer; refused: ${JSON.stringify(r["denied_actions"] ?? [])}` };
    return toResult(proc, argv, outcome);
  },
};

// Gemini CLI, headless. Flags checked against `gemini --help` 0.74.1.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Adapter, AgentRequest, AgentResult, FailureKind, ModelRef, Usage } from "../types.ts";
import { classifyFailure } from "./process.ts";
import { childEnv, findBinary, lastWords, num, type Outcome, parseLine, probe, record, runSession, str, toResult } from "./common.ts";

// This CLI has no plan sign-in, so its keys are passed whenever the person has set them.
const env = (ref: ModelRef): Record<string, string> =>
  childEnv(ref, ["GEMINI_API_KEY", "GEMINI_CLI_HOME", ...Object.keys(process.env).filter((n) => n.startsWith("GOOGLE_"))]);

// Plan mode cannot run commands, so read access is the default mode with a short allow list.
// Headless, anything not listed would ask, and asking counts as refusal.
const READ_POLICY = `[[rule]]
toolName = ["run_shell_command", "read_file", "read_many_files", "list_directory", "glob", "grep_search", "google_web_search", "web_fetch"]
decision = "allow"
priority = 500

[[rule]]
toolName = ["write_file", "replace"]
decision = "deny"
priority = 600
`;

function argvFor(ref: ModelRef, access: AgentRequest["access"], policy: string | null): string[] {
  return [
    ref.bin ?? "gemini",
    "-p", "", // the prompt comes on stdin and is put before this
    "-o", "stream-json",
    "--skip-trust",
    "--approval-mode", access === "write" ? "yolo" : "default",
    ...(policy ? ["--policy", policy] : []),
    ...(ref.model ? ["-m", ref.model] : []),
    ...(ref.args ?? []),
  ];
}

function usageOf(stats: Record<string, unknown> | null): { usage: Usage; model?: string } | undefined {
  if (!stats) return undefined;
  const models = Object.entries(record(stats["models"]) ?? {});
  const rows = models.length ? models.map(([name, v]) => [name, record(v) ?? {}] as const) : [["", stats] as const];
  const usage: Usage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: null, known: true };
  let model: string | undefined;
  let most = 0;
  let total = 0;
  for (const [name, m] of rows) {
    const prompt = num(m["input_tokens"]);
    const cached = num(m["cached"]);
    // output_tokens leaves out thinking; the total does not.
    const out = Math.max(num(m["output_tokens"]), num(m["total_tokens"]) - prompt);
    usage.inputTokens += typeof m["input"] === "number" ? num(m["input"]) : Math.max(0, prompt - cached);
    usage.cachedTokens += cached;
    usage.outputTokens += out;
    total += prompt + out;
    if (name && out >= most) [most, model] = [out, name];
  }
  return total > 0 ? { usage, ...(model ? { model } : {}) } : undefined;
}

/** Some errors, sign-in above all, arrive as a JSON document on stderr and never as an event. */
function errorFrom(stderr: string): Record<string, unknown> | null {
  const start = stderr.indexOf("{");
  if (start < 0) return null;
  try {
    return record(record(JSON.parse(stderr.slice(start, stderr.lastIndexOf("}") + 1)))?.["error"]);
  } catch {
    return null;
  }
}

function kindOf(code: unknown, exit: number | null, message: string): FailureKind {
  const byText = classifyFailure(message).kind;
  if (byText === "limit" || byText === "auth") return byText;
  if (exit === 41 || code === 401 || code === 403 || code === 41) return "auth";
  if (code === 429 || (typeof code === "number" && code >= 500)) return "transient";
  return byText;
}

/** "quota will reset after 5h30m2s" is relative to now, so it is safe to turn into a time. */
function resetTime(message: string): string | undefined {
  const m = /reset(?:s)? after (?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?/i.exec(message);
  const seconds = m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
  return seconds > 0 ? new Date(Date.now() + seconds * 1000).toISOString() : undefined;
}

export const gemini: Adapter = {
  name: "gemini",

  async available(ref) {
    const bin = ref.bin ?? "gemini";
    if (!findBinary(bin)) return { ok: false, reason: `${bin} is not installed.` };
    const set = env(ref);
    if (!set["GEMINI_API_KEY"] && !set["GOOGLE_API_KEY"] && !set["GOOGLE_APPLICATION_CREDENTIALS"]) {
      return { ok: false, reason: `${bin} needs GEMINI_API_KEY, GOOGLE_API_KEY or GOOGLE_APPLICATION_CREDENTIALS.` };
    }
    const proc = await probe([bin, "--version"], set);
    return proc.code === 0 ? { ok: true, reason: `${bin} has a key set.` } : { ok: false, reason: `${bin} does not start.` };
  },

  async run(ref, req): Promise<AgentResult> {
    let text = "";
    let sessionId: string | undefined;
    let model: string | undefined;
    let result: Record<string, unknown> | undefined;
    let streamError: Record<string, unknown> | null = null;
    // The policy lives outside cwd so that it never shows up as a change.
    const dir = req.access === "read" ? await mkdtemp(join(tmpdir(), "longrun-policy-")) : null;
    try {
      const policy = dir ? join(dir, "read.toml") : null;
      if (policy) await writeFile(policy, READ_POLICY);
      const argv = argvFor(ref, req.access, policy);
      const proc = await runSession(argv, env(ref), req, (line) => {
        const event = parseLine(line);
        if (!event) return;
        const type = event["type"];
        if (type === "init") {
          sessionId = str(event["session_id"]);
          model = str(event["model"]);
        } else if (type === "message" && event["role"] === "assistant") {
          const part = str(event["content"]) ?? "";
          text = event["delta"] === true ? text + part : part;
        } else if (type === "tool_use") text = ""; // the reply is what comes after the last tool
        else if (type === "error") streamError = event;
        else if (type === "result") result = event;
      });
      const used = usageOf(record(result?.["stats"]));
      const outcome: Outcome = { text, sessionId, usage: used?.usage, model: used?.model ?? model };
      // Exit codes are the HTTP status mod 256, so the JSON error is what counts.
      if (result?.["status"] !== "success" || proc.code !== 0) {
        const error: Record<string, unknown> | null = record(result?.["error"]) ?? errorFrom(proc.stderr) ?? streamError;
        const message = str(error?.["message"]) ?? lastWords(proc);
        outcome.failure = { kind: kindOf(error?.["code"], proc.code, `${str(error?.["type"]) ?? ""} ${message}`), message, resetsAt: resetTime(message) };
      }
      return toResult(proc, argv, outcome);
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  },
};

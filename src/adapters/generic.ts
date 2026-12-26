// Any other agent: the user's own command, prompt on stdin, reply on stdout.
import type { Adapter, AgentResult, Usage } from "../types.ts";
import { childEnv, findBinary, lastWords, num, type Outcome, parseLine, record, runSession, toResult } from "./common.ts";

/** An optional last line lets a wrapper report usage without any other protocol. */
function splitUsage(stdout: string): { text: string; usage?: Usage } {
  const body = stdout.trimEnd();
  const cut = body.lastIndexOf("\n") + 1;
  const u = record(parseLine(body.slice(cut))?.["longrun_usage"]);
  if (!u || ["input", "cached", "output"].some((k) => typeof u[k] !== "number")) return { text: body };
  return {
    text: body.slice(0, cut).trimEnd(),
    usage: { inputTokens: num(u["input"]), cachedTokens: num(u["cached"]), outputTokens: num(u["output"]), costUsd: null, known: true },
  };
}

export const generic: Adapter = {
  name: "generic",

  async available(ref) {
    const bin = ref.command?.[0];
    if (!bin) return { ok: false, reason: `Model ${ref.id} has no command.` };
    return findBinary(bin) ? { ok: true, reason: `${bin} is installed.` } : { ok: false, reason: `${bin} is not installed.` };
  },

  async run(ref, req): Promise<AgentResult> {
    const values: Record<string, string> = { model: ref.model ?? "", cwd: req.cwd, access: req.access };
    const argv = [...(ref.command ?? []), ...(ref.args ?? [])].map((a) => a.replace(/\{(model|cwd|access)\}/g, (_, k: string) => values[k]!));
    if (!argv.length) {
      const none = { code: null, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: 0 };
      return toResult(none, argv, { text: "", failure: { kind: "error", message: `Model ${ref.id} has no command.` } });
    }
    const proc = await runSession(argv, childEnv(ref, []), req);
    const reply = splitUsage(proc.stdout);
    const outcome: Outcome = { ...reply, model: ref.model };
    if (proc.code !== 0) outcome.failure = { message: lastWords(proc) };
    return toResult(proc, argv, outcome);
  },
};

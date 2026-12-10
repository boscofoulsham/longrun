// Backend over the Claude Agent SDK. The SDK is not a dependency of longrun: it is imported only on first use.
import type { AgentBackend, AgentRequest, AgentResult } from "./types.ts";
import { BackendError } from "./types.ts";
import { SETTING_SOURCES, SessionAccumulator, agentEnv, configDirDenials, sessionSettings, toolsFor } from "./tools.ts";

export type QueryFn = (params: { prompt: string; options: Record<string, unknown> }) => AsyncIterable<unknown>;

const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

async function loadQuery(): Promise<QueryFn> {
  let mod: unknown;
  try {
    // A variable specifier keeps the type checker and bundlers from resolving the optional package.
    mod = await import(SDK_PACKAGE);
  } catch {
    throw new BackendError("sdk_missing", "Install @anthropic-ai/claude-agent-sdk to use --backend sdk");
  }
  const query = (mod as { query?: unknown }).query;
  if (typeof query !== "function") {
    throw new BackendError("sdk_missing", "Install @anthropic-ai/claude-agent-sdk to use --backend sdk");
  }
  return query as QueryFn;
}

export function createSdkBackend(opts: { query?: QueryFn } = {}): AgentBackend {
  let query: QueryFn | undefined = opts.query;
  return {
    name: "sdk",
    provider: "anthropic",
    async run(req: AgentRequest): Promise<AgentResult> {
      if (!process.env["ANTHROPIC_API_KEY"]) {
        throw new BackendError("auth", "ANTHROPIC_API_KEY is not set; the sdk backend needs it");
      }
      query ??= await loadQuery();
      const { tools, allowed, disallowed: always } = toolsFor(req.tools, req.allowedCommands);
      // An allowlisted environment: no GitHub tokens, cloud keys or other secrets.
      const env = agentEnv(process.env);
      const disallowed = [...always, ...configDirDenials(env)];
      const controller = new AbortController();
      let timedOut = false;
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        controller.abort();
      };
      if (req.signal?.aborted) onAbort();
      else req.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, req.timeoutMs);

      const options: Record<string, unknown> = {
        cwd: req.cwd,
        model: req.model,
        maxTurns: req.maxTurns,
        // Append to Claude Code's own prompt, as the CLI backend's --append-system-prompt does.
        systemPrompt: { type: "preset", preset: "claude_code", append: req.systemPrompt },
        // `tools` names the built-in tools that exist; the rule strings (Read(./**), Bash(cmd:*)) only
        // pre-approve, file tools only inside cwd, as for the CLI backend.
        tools,
        allowedTools: allowed,
        disallowedTools: disallowed,
        permissionMode: "dontAsk",
        // The same sources as the CLI backend's --setting-sources: the user's own settings, never the repo's.
        settingSources: [...SETTING_SOURCES],
        // extraArgs become CLI flags of the Claude Code process the SDK starts: the same --settings as the
        // CLI backend (no hooks, auto memory or output style). Not confirmed against a live SDK run.
        extraArgs: { settings: JSON.stringify(sessionSettings(env)) },
        abortController: controller,
        env,
      };
      // The SDK option name is taken from its result subtype (error_max_budget_usd); not confirmed against a live SDK run.
      const budget = req.maxBudgetUsd;
      if (budget !== undefined) options["maxBudgetUsd"] = budget;

      const started = Date.now();
      const acc = new SessionAccumulator(started);
      try {
        for await (const msg of query({ prompt: req.prompt, options })) {
          acc.handle(msg, Date.now());
          if (controller.signal.aborted) break;
        }
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        if (timedOut) return acc.finish(Date.now(), req.model, { error: "timeout" });
        if (aborted) return acc.finish(Date.now(), req.model, { error: "aborted" });
        if (err instanceof BackendError) throw err;
        return acc.finish(Date.now(), req.model, { error: "sdk_error", finalText: text.slice(0, 2000) });
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
      }
      if (timedOut) return acc.finish(Date.now(), req.model, { error: "timeout" });
      if (aborted) return acc.finish(Date.now(), req.model, { error: "aborted" });
      return acc.finish(Date.now(), req.model);
    },
  };
}

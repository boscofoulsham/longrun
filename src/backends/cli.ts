// Backend over the `claude` command line in print mode. Uses the user's Claude login or API key.
import { spawn } from "node:child_process";
import type { AgentBackend, AgentRequest, AgentResult } from "./types.ts";
import { BackendError } from "./types.ts";
import { trackGroup, untrackGroup } from "../core/children.ts";
import { SETTING_SOURCES, SessionAccumulator, agentEnv, configDirDenials, looksLikeAuthFailure, sessionSettings, toolsFor } from "./tools.ts";

export interface CliBackendOptions {
  claudePath?: string;
  mcpConfig?: string;
  extraEnv?: Record<string, string>;
}

const STDERR_LIMIT = 4000;

export function createCliBackend(opts: CliBackendOptions = {}): AgentBackend {
  return {
    name: "cli",
    provider: "anthropic",
    run(req: AgentRequest): Promise<AgentResult> {
      // --tools limits which built-in tools exist at all; --allowedTools pre-approves them, file tools only
      // inside req.cwd. Under dontAsk anything not pre-approved is denied.
      const { tools, allowed, disallowed: always } = toolsFor(req.tools, req.allowedCommands);
      // An allowlisted environment: no GitHub tokens, cloud keys or other secrets, and no base URL unless asked for.
      const env = agentEnv(process.env, opts.extraEnv);
      const disallowed = [...always, ...configDirDenials(env)];
      const args = [
        "-p",
        // Only the user's own settings: the repo's .claude/settings*.json (hooks, env, permissions) and its
        // CLAUDE.md files are never loaded, so a repo or a worker cannot run code or redirect the key.
        "--setting-sources",
        SETTING_SOURCES.join(","),
        // On top of those: no hooks, no auto memory (moved under the denied config dir) and no output style.
        "--settings",
        JSON.stringify(sessionSettings(env)),
        "--tools",
        tools.join(","),
        // No MCP servers unless the user passes a config, and no transcripts left behind in ~/.claude.
        "--strict-mcp-config",
        "--no-session-persistence",
        "--output-format",
        "stream-json",
        "--verbose",
        "--max-turns",
        String(req.maxTurns),
        "--model",
        req.model,
        "--permission-mode",
        "dontAsk",
        "--allowedTools",
        ...allowed,
        "--disallowedTools",
        ...disallowed,
        "--append-system-prompt",
        req.systemPrompt,
      ];
      const budget = req.maxBudgetUsd;
      if (budget !== undefined) args.push("--max-budget-usd", String(budget));
      if (opts.mcpConfig) args.push("--mcp-config", opts.mcpConfig);

      return new Promise<AgentResult>((resolve, reject) => {
        const started = Date.now();
        const acc = new SessionAccumulator(started);
        // detached makes claude a process group leader, so the whole group can be killed with it.
        const child = spawn(opts.claudePath ?? "claude", args, { cwd: req.cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
        // Registered so that longrun's own exit handler can kill the group if the run dies mid-session.
        const pid = child.pid;
        if (pid !== undefined && process.platform !== "win32") trackGroup(pid);
        let timedOut = false;
        let aborted = false;
        let settled = false;
        let buffer = "";
        let stderr = "";

        // Kills claude and everything it started in its group. A process that called setsid has left the
        // group and survives; only a container or cgroup gives a real guarantee (see SECURITY.md).
        const kill = () => {
          try {
            if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch {
            // The group is already gone.
          }
        };
        const onAbort = () => {
          aborted = true;
          kill();
        };
        if (req.signal?.aborted) onAbort();
        else req.signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => {
          timedOut = true;
          kill();
        }, req.timeoutMs);

        const settle = (fn: () => void) => {
          if (settled) return;
          settled = true;
          if (pid !== undefined) untrackGroup(pid);
          clearTimeout(timer);
          req.signal?.removeEventListener("abort", onAbort);
          fn();
        };

        const feed = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith("{")) return;
          try {
            acc.handle(JSON.parse(trimmed), Date.now());
          } catch {
            // Not JSON after all: ignore, as the contract says.
          }
        };

        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          buffer += chunk;
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            feed(buffer.slice(0, nl));
            buffer = buffer.slice(nl + 1);
          }
        });
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          if (stderr.length < STDERR_LIMIT) stderr += chunk;
        });
        // The child may exit before reading stdin; that is reported through its exit code, not an EPIPE crash.
        child.stdin.on("error", () => undefined);
        child.on("error", (err: NodeJS.ErrnoException) => {
          settle(() => {
            if (err.code === "ENOENT") {
              reject(new BackendError("cli_missing", `Could not find the claude command (${opts.claudePath ?? "claude"})`));
            } else {
              reject(new BackendError("cli_spawn", `Could not start claude: ${err.message}`));
            }
          });
        });
        // Reap strays when the session ends normally too. This also frees stdout, which a surviving child
        // would hold open and so delay "close".
        child.on("exit", kill);
        child.on("close", (code) => {
          settle(() => {
            if (buffer !== "") feed(buffer);
            const now = Date.now();
            if (timedOut) return resolve(acc.finish(now, req.model, { error: "timeout" }));
            if (aborted) return resolve(acc.finish(now, req.model, { error: "aborted" }));
            const result = acc.finish(now, req.model);
            if (!acc.hasResult) {
              const tail = stderr.trim().slice(0, 2000);
              if (code !== 0 && looksLikeAuthFailure(stderr)) {
                result.error = "auth";
              }
              result.finalText = tail;
            }
            resolve(result);
          });
        });

        child.stdin.end(req.prompt);
      });
    },
  };
}

// Scripted backend: hand-written agent behaviour for tests, eval scenarios and the no-key demo.
import { mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { AgentBackend, AgentRequest, AgentResult } from "./types.ts";
import { ZERO_USAGE } from "./types.ts";
import type { Script } from "../recording/format.ts";
import { ScriptSchema } from "../recording/format.ts";

export async function loadScript(file: string): Promise<Script> {
  const text = await readFile(file, "utf8");
  const raw: unknown = file.endsWith(".json") ? JSON.parse(text) : parseYaml(text);
  return ScriptSchema.parse(raw);
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/** Resolves a script path against cwd. Returns undefined when it would land outside cwd. */
function resolveInside(cwd: string, p: string): string | undefined {
  if (p === "" || path.isAbsolute(p)) return undefined;
  const target = path.resolve(cwd, p);
  return target !== path.resolve(cwd) && isInside(path.resolve(cwd), target) ? target : undefined;
}

/** True when the nearest existing ancestor of `target` really lives inside cwd (no symlink hop out of it). */
async function ancestorInside(realCwd: string, target: string): Promise<boolean> {
  let dir = path.dirname(target);
  for (;;) {
    try {
      return isInside(realCwd, await realpath(dir));
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return false;
      dir = parent;
    }
  }
}

export function createScriptedBackend(script: Script): AgentBackend {
  return {
    name: "scripted",
    provider: "scripted",
    async run(req: AgentRequest): Promise<AgentResult> {
      const session = script[req.sessionKey];
      const empty = { ok: false, model: "scripted", usage: { ...ZERO_USAGE }, numTurns: 0, durationMs: 0, toolCalls: [] };
      if (!session) {
        return { ...empty, finalText: `The script has no session with key "${req.sessionKey}".`, error: "script_missing" };
      }
      const realCwd = await realpath(req.cwd);
      // Validate every path before touching the disk so a refused session changes nothing.
      const writes: Array<[string, string | null]> = [];
      const links: Array<[string, string]> = [];
      const refused: string[] = [];
      for (const [p, content] of Object.entries(session.writes)) {
        const target = resolveInside(req.cwd, p);
        if (target && (await ancestorInside(realCwd, target))) writes.push([target, content]);
        else refused.push(p);
      }
      for (const [p, to] of Object.entries(session.symlinks)) {
        const target = resolveInside(req.cwd, p);
        if (target && (await ancestorInside(realCwd, target))) links.push([target, to]);
        else refused.push(p);
      }
      if (refused.length > 0) {
        return {
          ...empty,
          finalText: `Refused: the script writes outside the working directory: ${refused.join(", ")}`,
          error: "script_path_refused",
        };
      }
      for (const [target, content] of writes) {
        if (content === null) {
          await rm(target, { force: true });
        } else {
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, content);
        }
      }
      for (const [target, to] of links) {
        await mkdir(path.dirname(target), { recursive: true });
        await rm(target, { force: true });
        await symlink(to, target);
      }
      const result: AgentResult = {
        ok: session.ok,
        finalText: session.finalText,
        model: "scripted",
        usage: { inputTokens: session.inputTokens, outputTokens: session.outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 },
        numTurns: session.numTurns,
        durationMs: session.durationMs,
        toolCalls: session.toolCalls.map((c) => ({ ...c })),
      };
      if (session.costUsd !== undefined) result.costUsd = session.costUsd;
      if (session.error !== undefined) result.error = session.error;
      else if (!session.ok) result.error = "scripted_failure";
      return result;
    },
  };
}

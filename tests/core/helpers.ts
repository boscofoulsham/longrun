// Test doubles shared by the orchestrator and attack tests: a scripted backend that writes files in
// req.cwd, a tracer that records spans, and evaluator replies.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentBackend, AgentRequest, AgentResult } from "../../src/backends/types.ts";
import { HANDOFF_FILE, PROGRESS_FILE } from "../../src/core/handoff.ts";
import type { Handoff } from "../../src/core/types.ts";
import type { SpanAttributes, SpanHandle, SpanOperation, Tracer } from "../../src/trace/types.ts";

export interface Step {
  /** Repo-relative path -> content, or null to delete. */
  writes?: Record<string, string | null>;
  /** The handoff to write; null writes none. Defaults to done. */
  handoff?: Handoff | null;
  progress?: string;
  finalText?: string;
  costUsd?: number;
  tokens?: number;
  ok?: boolean;
  error?: string;
  delayMs?: number;
  /** Runs first, in the session's cwd: assertions about what the session sees, clock changes, git misuse. */
  before?: (req: AgentRequest) => void | Promise<void>;
}

export class FakeBackend implements AgentBackend {
  readonly name = "fake";
  readonly provider = "fake-provider";
  readonly requests: AgentRequest[] = [];
  readonly script: Record<string, Step>;
  constructor(script: Record<string, Step>) {
    this.script = script;
  }
  async run(req: AgentRequest): Promise<AgentResult> {
    this.requests.push(req);
    const step = this.script[req.sessionKey];
    if (!step) throw new Error(`no scripted session for ${req.sessionKey}`);
    await step.before?.(req);
    if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
    for (const [path, content] of Object.entries(step.writes ?? {})) {
      const abs = join(req.cwd, path);
      if (content === null) await rm(abs, { force: true });
      else {
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, content);
      }
    }
    if (req.role === "worker") {
      const handoff = step.handoff === undefined ? { status: "done", summary: `${req.sessionKey} finished`, remaining: [], notes_for_next: "" } : step.handoff;
      if (handoff) await writeFile(join(req.cwd, HANDOFF_FILE), JSON.stringify(handoff));
      if (step.progress) await writeFile(join(req.cwd, PROGRESS_FILE), step.progress);
    }
    const tokens = step.tokens ?? 100;
    return {
      ok: step.ok ?? true,
      finalText: step.finalText ?? `${req.sessionKey} done`,
      model: req.model,
      usage: { inputTokens: tokens, outputTokens: tokens, cacheReadTokens: 0, cacheWriteTokens: 0 },
      costUsd: step.costUsd ?? 0.01,
      numTurns: 3,
      durationMs: 1000,
      toolCalls: [{ name: "Write", args: "{}", ok: true, startOffsetMs: 10, endOffsetMs: 20 }],
      ...(step.error ? { error: step.error } : {}),
    };
  }
  keys(): string[] {
    return this.requests.map((r) => r.sessionKey);
  }
  request(key: string): AgentRequest {
    const r = this.requests.find((x) => x.sessionKey === key);
    if (!r) throw new Error(`no request ${key}`);
    return r;
  }
}

export interface Span {
  name: SpanOperation;
  id: string;
  parent: string | null;
  attributes: Record<string, unknown>;
  ended: boolean;
}

export function recordingTracer(): Tracer & { spans: Span[] } {
  const spans: Span[] = [];
  return {
    spans,
    start(name, attributes, parent) {
      const id = (spans.length + 1).toString(16).padStart(16, "0");
      spans.push({ name, id, parent: parent?.spanId ?? null, attributes: { ...attributes, "gen_ai.operation.name": name }, ended: false });
      return { traceId: "b".repeat(32), spanId: id };
    },
    end(span: SpanHandle, attributes?: Partial<SpanAttributes>) {
      const s = spans.find((x) => x.id === span.spanId);
      if (!s) throw new Error(`end of unknown span ${span.spanId}`);
      if (s.ended) throw new Error(`span ${span.spanId} ended twice`);
      Object.assign(s.attributes, attributes);
      s.ended = true;
    },
    flush: async () => {},
  };
}

/** The evaluator's reply as a ```json block: one item per given check id. */
export function verdicts(items: Record<string, "pass" | "fail">, notes = "fix it"): Step {
  const list = Object.entries(items).map(([id, verdict]) => ({ id, verdict, evidence: `ran ${id}`, notes_for_worker: verdict === "fail" ? notes : "" }));
  return { finalText: `I ran everything.\n\`\`\`json\n${JSON.stringify({ items: list, summary: "evaluated" })}\n\`\`\`` };
}

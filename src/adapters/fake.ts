// An adapter that is a function, for tests and dry runs.
import type { Adapter, AgentRequest, AgentResult, ModelRef } from "../types.ts";

type Handler = (ref: ModelRef, req: AgentRequest, call: number) => Promise<Partial<AgentResult>> | Partial<AgentResult>;

export class FakeAdapter implements Adapter {
  readonly name: string;
  private readonly handler: Handler;
  private calls = 0;

  constructor(name: string, handler: Handler) {
    this.name = name;
    this.handler = handler;
  }

  async available(_ref: ModelRef): Promise<{ ok: boolean; reason: string }> {
    return { ok: true, reason: "Fake adapter." };
  }

  async run(ref: ModelRef, req: AgentRequest): Promise<AgentResult> {
    const call = ++this.calls;
    const usage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: null, known: true };
    try {
      return { ok: true, text: "", usage, durationMs: 1, ...(await this.handler(ref, req, call)) };
    } catch (e) {
      // Adapters never throw, and neither does a fake one.
      return { ok: false, text: "", usage, durationMs: 1, failure: { kind: "error", message: (e as Error).message } };
    }
  }
}

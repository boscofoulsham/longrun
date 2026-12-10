// A tiny local stand-in for the Anthropic Messages API, for scripts/verify-claude-isolation.ts. It needs
// no key and no network: each streamed request gets the next scripted tool call, then a final "done".
// Every request body is kept, so the caller can see exactly what Claude Code sent to the model.
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** One scripted model turn: call this tool with this input. */
export type ToolStep = [name: string, input: Record<string, unknown>];

export interface FakeAnthropic {
  url: string;
  /** Raw JSON bodies of the streamed /v1/messages requests, in order. */
  bodies: string[];
  /** The x-api-key header of each of those requests, in the same order ("" when absent). */
  apiKeys: string[];
  /** Sets the tool calls for the next session and clears the recorded bodies. */
  script(steps: ToolStep[]): void;
  close(): Promise<void>;
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function startFakeAnthropic(): Promise<FakeAnthropic> {
  let steps: ToolStep[] = [];
  const bodies: string[] = [];
  const apiKeys: string[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void readBody(req).then((raw) => {
      let body: { stream?: boolean; model?: string; messages?: { role: string }[] } = {};
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        // Not JSON: answered as a plain message below.
      }
      if (req.url?.includes("count_tokens") || body.stream !== true) {
        res.writeHead(200, { "content-type": "application/json" });
        const message = { id: "m", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
        res.end(JSON.stringify(req.url?.includes("count_tokens") ? { input_tokens: 10 } : message));
        return;
      }
      bodies.push(raw);
      apiKeys.push(String(req.headers["x-api-key"] ?? ""));
      // The number of assistant turns so far says which step comes next.
      const turn = (body.messages ?? []).filter((m) => m.role === "assistant").length;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sse("message_start", { type: "message_start", message: { id: `msg${bodies.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }));
      const step = steps[turn];
      if (step) {
        const [name, input] = step;
        res.write(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `tu${turn}`, name, input: {} } }));
        res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }));
        res.write(sse("content_block_stop", { type: "content_block_stop", index: 0 }));
        res.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }));
      } else {
        res.write(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
        res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } }));
        res.write(sse("content_block_stop", { type: "content_block_stop", index: 0 }));
        res.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }));
      }
      res.end(sse("message_stop", { type: "message_stop" }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    bodies,
    apiKeys,
    script(next) {
      steps = next;
      bodies.length = 0;
      apiKeys.length = 0;
    },
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

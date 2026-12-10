import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateTraceFile, validateTraceLines } from "../../src/trace/validate.ts";
import { createFileTracer, createMemoryTracer, parseSpanLine, serialiseSpan } from "../../src/trace/writer.ts";
import type { SpanRecord } from "../../src/trace/types.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
});

describe("serialiseSpan and parseSpanLine", () => {
  const rec: SpanRecord = {
    name: "chat",
    trace_id: "a".repeat(32),
    span_id: "b".repeat(16),
    parent_span_id: null,
    start_time_unix_nano: 1765270800123456789n,
    end_time_unix_nano: 1765270900987654321n,
    attributes: { "gen_ai.operation.name": "chat", "gen_ai.usage.input_tokens": 5, "error.type": undefined, "gen_ai.request.model": "m" },
  };

  it("writes exact integer literals and the documented key order", () => {
    const line = serialiseSpan(rec);
    expect(line).toContain('"start_time_unix_nano":1765270800123456789,');
    expect(line).toContain('"end_time_unix_nano":1765270900987654321,');
    expect(Object.keys(JSON.parse(line) as object)).toEqual([
      "name", "trace_id", "span_id", "parent_span_id", "start_time_unix_nano", "end_time_unix_nano", "attributes",
    ]);
    expect(line).not.toContain("error.type");
    expect(line).not.toContain("\n");
  });

  it("round trips nanoseconds without rounding", () => {
    const back = parseSpanLine(serialiseSpan(rec));
    expect(back.start_time_unix_nano).toBe(1765270800123456789n);
    expect(back.end_time_unix_nano).toBe(1765270900987654321n);
    expect(back.parent_span_id).toBeNull();
    expect(back.attributes["gen_ai.request.model"]).toBe("m");
  });

  it("is not fooled by time field names inside attribute text", () => {
    const tricky: SpanRecord = { ...rec, attributes: { "gen_ai.operation.name": "chat", "longrun.note": '"start_time_unix_nano":1' } };
    expect(parseSpanLine(serialiseSpan(tricky)).start_time_unix_nano).toBe(1765270800123456789n);
  });

  it("rejects float times", () => {
    const line = serialiseSpan(rec).replace("1765270800123456789", "1.5e18");
    expect(() => parseSpanLine(line)).toThrow();
  });
});

describe("memory tracer", () => {
  it("makes lowercase hex ids and inherits the trace id", () => {
    const t = createMemoryTracer();
    const root = t.start("invoke_agent", { "gen_ai.agent.name": "longrun" });
    const child = t.start("chat", {}, root);
    const other = t.start("invoke_agent", {});
    expect(root.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(root.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(child.traceId).toBe(root.traceId);
    expect(other.traceId).not.toBe(root.traceId);
    t.end(child);
    t.end(root);
    const recs = t.records();
    expect(recs[0]?.parent_span_id).toBe(root.spanId);
    expect(recs[1]?.parent_span_id).toBeNull();
  });

  it("uses injected clock and ids, and merges end attributes", () => {
    let n = 0;
    const t = createMemoryTracer({ now: () => 1000, randomHex: (b) => String(++n).padStart(b * 2, "0") });
    const s = t.start("chat", { "gen_ai.request.model": "x" });
    expect(s.spanId).toBe("0000000000000002");
    t.end(s, { "gen_ai.usage.input_tokens": 3 }, 1500.5);
    const r = t.records()[0];
    expect(r?.start_time_unix_nano).toBe(1000_000_000n);
    expect(r?.end_time_unix_nano).toBe(1500_500_000n);
    expect(r?.attributes["gen_ai.operation.name"]).toBe("chat");
    expect(r?.attributes["gen_ai.usage.input_tokens"]).toBe(3);
    expect(r?.attributes["gen_ai.request.model"]).toBe("x");
  });

  it("honours startMs and never lets end precede start", () => {
    const t = createMemoryTracer();
    const s = t.start("chat", {}, undefined, 2000);
    t.end(s, undefined, 1000);
    const r = t.records()[0];
    expect(r?.start_time_unix_nano).toBe(2000_000_000n);
    expect(r?.end_time_unix_nano).toBe(2000_000_000n);
  });

  it("ends spans still open at flush with error.type unfinished, and ignores double end", async () => {
    const t = createMemoryTracer();
    const root = t.start("invoke_agent", {});
    const done = t.start("chat", {}, root);
    t.end(done);
    t.end(done);
    await t.flush();
    await t.flush();
    expect(t.records()).toHaveLength(2);
    expect(t.records()[1]?.attributes["error.type"]).toBe("unfinished");
    expect(validateTraceLines(t.lines()).valid).toBe(true);
  });
});

describe("file tracer", () => {
  it("creates the directory and writes valid lines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "longrun-trace-"));
    dirs.push(dir);
    const path = join(dir, "nested", ".traces", "run.jsonl");
    const t = createFileTracer(path);
    const root = t.start("invoke_agent", { "gen_ai.agent.name": "longrun" });
    const chat = t.start("chat", { "gen_ai.usage.input_tokens": 1 }, root);
    t.end(chat);
    t.end(root);
    const open = t.start("execute_tool", { "gen_ai.tool.name": "x" }, root);
    expect(open.spanId).toBeTruthy();
    await t.flush();
    const text = await readFile(path, "utf8");
    expect(text.trim().split("\n")).toHaveLength(3);
    const check = await validateTraceFile(path);
    expect(check.errors).toEqual([]);
    expect(check).toMatchObject({ valid: true, spans: 3, chat: 1, invokeAgent: 1, executeTool: 1, roots: 1, orphans: 0 });
    expect(t.records()).toHaveLength(3);
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateTraceLines } from "../../src/trace/validate.ts";

const T = "a".repeat(32);
const ROOT = "1".repeat(16);
const KID = "2".repeat(16);

function span(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    name: "invoke_agent",
    trace_id: T,
    span_id: ROOT,
    parent_span_id: null,
    start_time_unix_nano: 100,
    end_time_unix_nano: 200,
    attributes: { "gen_ai.operation.name": "invoke_agent" },
    ...over,
  });
}
function kid(over: Record<string, unknown> = {}): string {
  return span({ name: "chat", span_id: KID, parent_span_id: ROOT, attributes: { "gen_ai.operation.name": "chat" }, ...over });
}

describe("validateTraceLines", () => {
  it("passes a good trace and counts spans", () => {
    const c = validateTraceLines([span(), kid(), ""]);
    expect(c).toMatchObject({ valid: true, errors: [], spans: 2, orphans: 0, invokeAgent: 1, chat: 1, executeTool: 0, roots: 1 });
  });

  it("passes the report fixture", () => {
    const text = readFileSync(new URL("../fixtures/report/spans.jsonl", import.meta.url), "utf8");
    const c = validateTraceLines(text.split("\n"));
    expect(c.errors).toEqual([]);
    expect(c).toMatchObject({ spans: 9, invokeAgent: 5, chat: 2, executeTool: 2, roots: 1 });
  });

  it("catches invalid JSON and non-objects", () => {
    expect(validateTraceLines(["{nope"]).errors[0]).toMatch(/not valid JSON/);
    expect(validateTraceLines(["[1]"]).errors[0]).toMatch(/not a JSON object/);
  });

  const cases: [string, string, RegExp][] = [
    ["unknown operation", span({ name: "other", attributes: { "gen_ai.operation.name": "other" } }), /name must be/],
    ["name mismatch", span({ attributes: { "gen_ai.operation.name": "chat" } }), /must equal/],
    ["short trace id", span({ trace_id: "abc" }), /trace_id/],
    ["uppercase span id", span({ span_id: "A".repeat(16) }), /span_id/],
    ["bad parent id", span({ parent_span_id: "zz" }), /parent_span_id must be/],
    ["missing start", span({ start_time_unix_nano: undefined }), /start_time_unix_nano must/],
    ["float end", span({ end_time_unix_nano: 1.5 }), /end_time_unix_nano must/],
    ["end before start", span({ start_time_unix_nano: 300 }), /before/],
    ["no attributes", span({ attributes: null }), /attributes must be an object/],
    ["foreign attribute", span({ attributes: { "gen_ai.operation.name": "invoke_agent", "http.url": "x" } }), /outside gen_ai/],
    ["negative tokens", span({ attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.usage.input_tokens": -1 } }), /non-negative integer/],
    ["fractional tokens", span({ attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.usage.output_tokens": 1.5 } }), /non-negative integer/],
  ];
  it.each(cases)("catches %s", (_label, line, re) => {
    const c = validateTraceLines([line]);
    expect(c.valid).toBe(false);
    expect(c.errors.join("\n")).toMatch(re);
  });

  it("accepts error.type, longrun.* and null token-free attributes", () => {
    const attrs = { "gen_ai.operation.name": "invoke_agent", "error.type": null, "longrun.round": 1 };
    expect(validateTraceLines([span({ attributes: attrs })]).valid).toBe(true);
  });

  it("counts orphans, including a parent that exists only in another trace", () => {
    const c = validateTraceLines([span(), kid({ parent_span_id: "9".repeat(16) })]);
    expect(c.orphans).toBe(1);
    expect(c.valid).toBe(false);
    const other = span({ trace_id: "b".repeat(32), span_id: "3".repeat(16) });
    const cross = kid({ parent_span_id: "3".repeat(16) });
    expect(validateTraceLines([span(), other, cross]).orphans).toBe(1);
  });

  it("requires exactly one root per trace", () => {
    expect(validateTraceLines([kid()]).errors.join("\n")).toMatch(/found 0/);
    const second = span({ span_id: "4".repeat(16) });
    expect(validateTraceLines([span(), second]).errors.join("\n")).toMatch(/found 2/);
  });

  it("flags duplicate span ids", () => {
    expect(validateTraceLines([span(), kid({ span_id: ROOT })]).errors.join("\n")).toMatch(/duplicate/);
  });

  it("compares large nanosecond values exactly", () => {
    const text = `{"name":"invoke_agent","trace_id":"${T}","span_id":"${ROOT}","parent_span_id":null,"start_time_unix_nano":1765270800123456789,"end_time_unix_nano":1765270800123456788,"attributes":{"gen_ai.operation.name":"invoke_agent"}}`;
    expect(validateTraceLines([text]).errors.join("\n")).toMatch(/before/);
  });
});

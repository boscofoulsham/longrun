// Structural checks for a longrun trace file, so a broken trace is caught before anything ingests it.
import { readFile } from "node:fs/promises";

export interface TraceCheck {
  valid: boolean;
  errors: string[];
  spans: number;
  orphans: number;
  invokeAgent: number;
  chat: number;
  executeTool: number;
  roots: number;
}

const OPERATIONS = new Set(["invoke_agent", "chat", "execute_tool"]);
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;
const NANOS = /^\d+$/;
const USAGE_KEYS = ["gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens"];

interface Parsed {
  line: number;
  traceId: string;
  spanId: string;
  parent: string | null;
}

/** Reads the integer literal text of the two time fields so large values are compared exactly. */
function readNanos(line: string, o: Record<string, unknown>, key: string): bigint | undefined {
  const v = o[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) return undefined;
  const m = new RegExp(`"${key}":(\\d+)`).exec(line);
  const text = m?.[1] ?? String(v);
  return NANOS.test(text) ? BigInt(text) : undefined;
}

export function validateTraceLines(lines: string[]): TraceCheck {
  const errors: string[] = [];
  const check: TraceCheck = { valid: false, errors, spans: 0, orphans: 0, invokeAgent: 0, chat: 0, executeTool: 0, roots: 0 };
  const parsed: Parsed[] = [];

  lines.forEach((text, i) => {
    const n = i + 1;
    if (text.trim() === "") return;
    check.spans++;
    let o: unknown;
    try {
      o = JSON.parse(text);
    } catch {
      errors.push(`line ${n}: not valid JSON`);
      return;
    }
    if (o === null || typeof o !== "object" || Array.isArray(o)) {
      errors.push(`line ${n}: not a JSON object`);
      return;
    }
    const r = o as Record<string, unknown>;
    const before = errors.length;

    const name = r["name"];
    if (typeof name !== "string" || !OPERATIONS.has(name)) errors.push(`line ${n}: name must be invoke_agent, chat or execute_tool`);
    const traceId = r["trace_id"];
    if (typeof traceId !== "string" || !TRACE_ID.test(traceId)) errors.push(`line ${n}: trace_id must be 32 lowercase hex characters`);
    const spanId = r["span_id"];
    if (typeof spanId !== "string" || !SPAN_ID.test(spanId)) errors.push(`line ${n}: span_id must be 16 lowercase hex characters`);
    const parent = r["parent_span_id"];
    if (parent !== null && (typeof parent !== "string" || !SPAN_ID.test(parent))) {
      errors.push(`line ${n}: parent_span_id must be null or 16 lowercase hex characters`);
    }

    const start = readNanos(text, r, "start_time_unix_nano");
    const end = readNanos(text, r, "end_time_unix_nano");
    if (start === undefined) errors.push(`line ${n}: start_time_unix_nano must be a non-negative integer`);
    if (end === undefined) errors.push(`line ${n}: end_time_unix_nano must be a non-negative integer`);
    if (start !== undefined && end !== undefined && end < start) errors.push(`line ${n}: end_time_unix_nano is before start_time_unix_nano`);

    const attrs = r["attributes"];
    if (attrs === null || typeof attrs !== "object" || Array.isArray(attrs)) {
      errors.push(`line ${n}: attributes must be an object`);
    } else {
      const a = attrs as Record<string, unknown>;
      if (a["gen_ai.operation.name"] !== name) errors.push(`line ${n}: name must equal attributes["gen_ai.operation.name"]`);
      for (const key of Object.keys(a)) {
        if (!key.startsWith("gen_ai.") && !key.startsWith("longrun.") && key !== "error.type") {
          errors.push(`line ${n}: attribute "${key}" is outside gen_ai.*, error.type and longrun.*`);
        }
      }
      for (const key of USAGE_KEYS) {
        const v = a[key];
        if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 0)) {
          errors.push(`line ${n}: ${key} must be a non-negative integer`);
        }
      }
    }

    if (name === "invoke_agent") check.invokeAgent++;
    else if (name === "chat") check.chat++;
    else if (name === "execute_tool") check.executeTool++;

    if (errors.length === before) {
      parsed.push({ line: n, traceId: traceId as string, spanId: spanId as string, parent: (parent ?? null) as string | null });
    }
  });

  const idsByTrace = new Map<string, Set<string>>();
  for (const p of parsed) {
    const set = idsByTrace.get(p.traceId) ?? new Set<string>();
    if (set.has(p.spanId)) errors.push(`line ${p.line}: duplicate span_id in trace ${p.traceId}`);
    set.add(p.spanId);
    idsByTrace.set(p.traceId, set);
  }

  const rootsByTrace = new Map<string, number>();
  for (const p of parsed) {
    if (p.parent === null) {
      check.roots++;
      rootsByTrace.set(p.traceId, (rootsByTrace.get(p.traceId) ?? 0) + 1);
    } else if (!idsByTrace.get(p.traceId)?.has(p.parent)) {
      check.orphans++;
      errors.push(`line ${p.line}: parent_span_id ${p.parent} is not a span in the same trace`);
    }
  }
  for (const traceId of idsByTrace.keys()) {
    const roots = rootsByTrace.get(traceId) ?? 0;
    if (roots !== 1) errors.push(`trace ${traceId}: expected exactly one root span, found ${roots}`);
  }

  check.valid = errors.length === 0;
  return check;
}

export async function validateTraceFile(path: string): Promise<TraceCheck> {
  const text = await readFile(path, "utf8");
  return validateTraceLines(text.split("\n"));
}

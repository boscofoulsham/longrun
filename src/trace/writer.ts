// Span writers: an in-memory tracer for tests and a file tracer that appends one JSON line per ended span.
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { SpanAttributes, SpanHandle, SpanOperation, SpanRecord, Tracer } from "./types.ts";

export interface TracerOptions {
  now?: () => number;
  randomHex?: (bytes: number) => string;
}

interface OpenSpan {
  name: SpanOperation;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  startMs: number;
  attributes: Record<string, unknown>;
}

const NANOS_PER_MS = 1_000_000n;

function toNanos(ms: number): bigint {
  // Millisecond inputs may be fractional (performance.now style); keep nanosecond resolution.
  const whole = Math.floor(ms);
  return BigInt(whole) * NANOS_PER_MS + BigInt(Math.round((ms - whole) * 1e6));
}

function dropUndefined(attrs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) out[k] = v;
  return out;
}

export function serialiseSpan(r: SpanRecord): string {
  // JSON.stringify cannot write a bigint, and going through Number would round, so splice the literals in.
  return (
    `{"name":${JSON.stringify(r.name)},"trace_id":${JSON.stringify(r.trace_id)},"span_id":${JSON.stringify(r.span_id)},` +
    `"parent_span_id":${JSON.stringify(r.parent_span_id)},"start_time_unix_nano":${r.start_time_unix_nano.toString()},` +
    `"end_time_unix_nano":${r.end_time_unix_nano.toString()},"attributes":${JSON.stringify(dropUndefined({ ...r.attributes }))}}`
  );
}

export function parseSpanLine(line: string): SpanRecord {
  const raw: unknown = JSON.parse(line, function (this: unknown, key: string, value: unknown, context?: { source?: string }) {
    // Number source text is only available through the reviver context, which keeps the exact digits.
    if (
      (key === "start_time_unix_nano" || key === "end_time_unix_nano") &&
      typeof value === "number" &&
      context?.source !== undefined &&
      this !== null &&
      typeof this === "object" &&
      "trace_id" in this
    ) {
      if (!/^\d+$/.test(context.source)) throw new Error(`${key} is not an integer literal`);
      return BigInt(context.source);
    }
    return value;
  });
  if (raw === null || typeof raw !== "object") throw new Error("span line is not an object");
  const o = raw as Record<string, unknown>;
  const start = o["start_time_unix_nano"];
  const end = o["end_time_unix_nano"];
  if (typeof start !== "bigint" || typeof end !== "bigint") throw new Error("span times must be integer nanoseconds");
  return {
    name: o["name"] as SpanOperation,
    trace_id: o["trace_id"] as string,
    span_id: o["span_id"] as string,
    parent_span_id: (o["parent_span_id"] ?? null) as string | null,
    start_time_unix_nano: start,
    end_time_unix_nano: end,
    attributes: (o["attributes"] ?? {}) as SpanAttributes,
  };
}

class BaseTracer {
  protected readonly now: () => number;
  protected readonly hex: (bytes: number) => string;
  protected readonly open = new Map<string, OpenSpan>();
  protected readonly done: SpanRecord[] = [];

  constructor(opts: TracerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.hex = opts.randomHex ?? ((n) => randomBytes(n).toString("hex"));
  }

  start(name: SpanOperation, attributes: Omit<SpanAttributes, "gen_ai.operation.name">, parent?: SpanHandle, startMs?: number): SpanHandle {
    const traceId = parent ? parent.traceId : this.hex(16);
    const spanId = this.hex(8);
    this.open.set(spanId, {
      name,
      traceId,
      spanId,
      parentSpanId: parent ? parent.spanId : null,
      startMs: startMs ?? this.now(),
      attributes: { ...attributes },
    });
    return { traceId, spanId };
  }

  end(span: SpanHandle, attributes?: Partial<SpanAttributes>, endMs?: number): void {
    const s = this.open.get(span.spanId);
    if (!s) return; // already ended or never started: ending twice is harmless
    this.open.delete(span.spanId);
    this.finish(s, attributes, endMs ?? this.now());
  }

  protected finish(s: OpenSpan, extra: Partial<SpanAttributes> | undefined, endMs: number): void {
    const attributes = dropUndefined({ ...s.attributes, ...extra, "gen_ai.operation.name": s.name });
    const start = toNanos(s.startMs);
    let end = toNanos(endMs);
    if (end < start) end = start;
    const record: SpanRecord = {
      name: s.name,
      trace_id: s.traceId,
      span_id: s.spanId,
      parent_span_id: s.parentSpanId,
      start_time_unix_nano: start,
      end_time_unix_nano: end,
      attributes: attributes as unknown as SpanAttributes,
    };
    this.done.push(record);
    this.emit(record);
  }

  protected emit(_record: SpanRecord): void {}

  protected closeOpen(): void {
    const now = this.now();
    for (const s of [...this.open.values()]) {
      this.open.delete(s.spanId);
      this.finish(s, { "error.type": "unfinished" }, now);
    }
  }

  records(): SpanRecord[] {
    return [...this.done];
  }
}

class MemoryTracer extends BaseTracer implements Tracer {
  private readonly out: string[] = [];

  protected override emit(record: SpanRecord): void {
    this.out.push(serialiseSpan(record));
  }

  lines(): string[] {
    return [...this.out];
  }

  async flush(): Promise<void> {
    this.closeOpen();
  }
}

class FileTracer extends BaseTracer implements Tracer {
  private readonly path: string;
  private dirMade = false;

  constructor(path: string, opts?: TracerOptions) {
    super(opts);
    this.path = path;
  }

  protected override emit(record: SpanRecord): void {
    if (!this.dirMade) {
      mkdirSync(dirname(this.path), { recursive: true });
      this.dirMade = true;
    }
    // Appending per span keeps the trace readable if the run is killed part way.
    appendFileSync(this.path, serialiseSpan(record) + "\n");
  }

  async flush(): Promise<void> {
    this.closeOpen();
  }
}

export function createMemoryTracer(opts?: TracerOptions): Tracer & { records(): SpanRecord[]; lines(): string[] } {
  return new MemoryTracer(opts);
}

export function createFileTracer(path: string, opts?: TracerOptions): Tracer & { records(): SpanRecord[] } {
  return new FileTracer(path, opts);
}

// Trace contract: JSON lines in .traces/*.jsonl, one span per line, using OpenTelemetry GenAI semantic-convention
// span and attribute names (invoke_agent, chat, execute_tool; gen_ai.*). Not the OTLP envelope.
// The field list is frozen across the portfolio (markscheme ingests exactly this shape).
// Shared contract file: builders import it and never edit it.

export type SpanOperation = "invoke_agent" | "chat" | "execute_tool";

export interface SpanAttributes {
  "gen_ai.operation.name": SpanOperation;
  "gen_ai.provider.name"?: string;
  "gen_ai.request.model"?: string;
  "gen_ai.agent.name"?: string;
  "gen_ai.tool.name"?: string;
  "gen_ai.tool.call.arguments"?: string;
  "gen_ai.tool.call.result"?: string;
  "gen_ai.usage.input_tokens"?: number;
  "gen_ai.usage.output_tokens"?: number;
  "error.type"?: string | null;
  /** longrun extensions, all optional: role, session key, round, estimated cost, verdicts. */
  [key: `longrun.${string}`]: string | number | boolean | null | undefined;
}

/** One line of .traces/<runId>.jsonl. Times are integer nanoseconds since the Unix epoch. */
export interface SpanRecord {
  name: SpanOperation;
  trace_id: string; // 32 lowercase hex
  span_id: string; // 16 lowercase hex
  parent_span_id: string | null;
  start_time_unix_nano: bigint;
  end_time_unix_nano: bigint;
  attributes: SpanAttributes;
}

export interface SpanHandle {
  readonly traceId: string;
  readonly spanId: string;
}

/**
 * The tracer the core and backends write through. Implementations: file tracer (src/trace/writer.ts),
 * memory tracer for tests (also src/trace/writer.ts), and NULL_TRACER below.
 */
export interface Tracer {
  /** Starts a span. Omitting parent starts a new root (only the run itself should do that). */
  start(name: SpanOperation, attributes: Omit<SpanAttributes, "gen_ai.operation.name">, parent?: SpanHandle, startMs?: number): SpanHandle;
  /** Ends a span, merging extra attributes. endMs defaults to now. */
  end(span: SpanHandle, attributes?: Partial<SpanAttributes>, endMs?: number): void;
  /** Flushes buffered lines. Safe to call more than once. */
  flush(): Promise<void>;
}

export const NULL_TRACER: Tracer = {
  start: () => ({ traceId: "0".repeat(32), spanId: "0".repeat(16) }),
  end: () => {},
  flush: async () => {},
};

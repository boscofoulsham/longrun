// Live run state (contract A), the starting brief (contract C) and lessons, over MCP. Falls back to local files.
// Nothing here may throw: a memory server that is down must not stop a run.
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { scrubSecrets } from "../adapters/process.ts";
import type { Commonplace, Config, LiveEvent, LiveSent, SeenEvent } from "../types.ts";

const LESSONS = "topics/agent-lessons.md";
const TIMEOUT_MS = 10_000;
const REST_MS = 60_000; // after a failed connection, so a dead server costs one timeout a minute, not one per update
type StartInput = Parameters<Commonplace["start"]>[0];
type Change = Parameters<Commonplace["update"]>[1];
type Ending = Parameters<Commonplace["finish"]>[1];
type Json = Record<string, unknown>;

export function connectCommonplace(config: Config, repo: string): Commonplace {
  const local = new FakeCommonplace(repo);
  return config.commonplace ? new McpCommonplace(config.commonplace, local) : local;
}

const failedTo = (why: string): LiveSent => ({ ok: false, kind: "failed", why });
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const errorText = (e: unknown): string => {
  if (!(e instanceof Error)) return String(e);
  return e.cause instanceof Error ? `${e.message}: ${e.cause.message}` : e.message;
};
function parseObject(text: string): Json {
  try {
    const v: unknown = JSON.parse(text);
    return isObject(v) ? v : {};
  } catch {
    return {};
  }
}
/** One line each, always tagged: the server refuses line breaks and missing tags. */
function tidyLessons(lines: string[]): string[] {
  return lines.map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean)
    .map((l) => scrubSecrets(l.startsWith("[observed]") ? l : `[observed] ${l}`).slice(0, 2000));
}

// ---------- what the server takes ----------

// Its limits (docs/runs.md there). One value over a limit gets the whole update refused, so cut it rather than lose it.
const MAX = { line: 200, agent: 100, text: 4000, question: 1000, options: 10, evidence: 5000, claim: 1500, data: 8000 };
const WITHHELD = "Withheld by the server's privacy filter. See the report on the machine longrun ran on.";
// eslint-disable-next-line no-control-regex
const CONTROL = /\u001b\[[0-9;?]*[A-Za-z]|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|[\uD800-\uDFFF]/gu;

/** `keepEnd`: cut from the middle, because the error is at the end of what a command printed. */
function fit(value: string, max: number, { oneLine = false, keepEnd = false } = {}): string {
  const text = (oneLine ? value.replace(/\s+/g, " ") : value).replace(CONTROL, "").trim();
  const head = keepEnd ? Math.floor(max / 4) : max - 5;
  const cut = text.length <= max ? text : `${text.slice(0, head)} ... ${keepEnd ? text.slice(head + 5 - max) : ""}`;
  return cut.replace(CONTROL, "").trim() || "(empty)"; // again: a cut can leave half an emoji
}
const fitStart = (run: StartInput): Json => Object.fromEntries(Object.entries(run).filter(([, v]) => v !== null)
  .map(([k, v]) => [k, k === "title" || k === "repo" ? fit(String(v), MAX.line, { oneLine: true }) : k === "agent" ? fit(String(v), MAX.agent, { oneLine: true }) : v]));
function fitChange({ status, needs, event }: Change): Json {
  return {
    ...(status ? { status } : {}),
    ...(needs === undefined ? {} : { needs: needs && { ...needs, question: fit(needs.question, MAX.question), options: needs.options.slice(0, MAX.options).map((o) => fit(o, MAX.line)) } }),
    ...(event ? { event: { ...event, text: fit(event.text, MAX.text), ...(isObject(event.data) ? { data: fitData(event.data) } : {}) } } : {})
  };
}
function fitData(data: Json): Json {
  const out = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, typeof v === "string" ? (k === "evidence" ? fit(v, MAX.evidence, { keepEnd: true }) : fit(v, MAX.claim)) : v]));
  // The limit is on the JSON, where a quote or a line break counts twice.
  while (JSON.stringify(out).length > MAX.data && String(out["evidence"] ?? "").length > 100) out["evidence"] = fit(String(out["evidence"]), Math.floor(String(out["evidence"]).length / 2), { keepEnd: true });
  return out;
}
/** The same change without the words the privacy filter disliked: the status and the verdict still get through. */
function withoutWords({ status, needs, event }: Change): Change {
  const verdict = isObject(event?.data) ? event.data["verdict"] : undefined;
  return {
    ...(status ? { status } : {}),
    ...(needs === undefined ? {} : { needs: needs && { question: WITHHELD, options: [], url: null } }),
    ...(event ? { event: { kind: event.kind, text: WITHHELD, ...(verdict ? { data: { claim: WITHHELD, verdict, evidence: "", checker: "" } } : {}) } } : {})
  };
}

/** True when `seen`, read back from the server, is this event as it would have been sent. */
export const sameEvent = (event: LiveEvent, seen: SeenEvent): boolean => seen.kind === event.kind && (seen.text === fit(event.text, MAX.text) || seen.text === WITHHELD);

// ---------- local files ----------

/** Kept in the owner's home, not in the repository: a clone could bring its own "memory", or a link to the owner's files. */
export const memoryDir = (repo: string): string =>
  join(homedir(), ".longrun", "memory", `${basename(repo)}-${createHash("sha256").update(resolve(repo)).digest("hex").slice(0, 6)}`);

/** The exact contract shapes, in files. Used when no server is configured. */
class FakeCommonplace implements Commonplace {
  readonly name = "local files";
  readonly local = true;
  private readonly dir: string;
  private readonly problems = new Set<string>();
  private queue: Promise<void> = Promise.resolve();

  constructor(repo: string) {
    this.dir = memoryDir(repo);
  }

  async brief(_task: string, maxTokens: number): Promise<string> {
    const read = async (name: string) => (await readFile(join(this.dir, name), "utf8").catch(() => "")).trim();
    const lessons = (await read("lessons.md")).split("\n").slice(-10).join("\n");
    return [await read("brief.md"), lessons && `Lessons from earlier runs here:\n${lessons}`].filter(Boolean).join("\n\n").slice(0, maxTokens * 4);
  }

  async start(run: StartInput): Promise<LiveSent> {
    const id = `local-${randomUUID().slice(0, 8)}`;
    const at = new Date().toISOString();
    const { title, repo, chat_url, agent, parent_id } = run;
    const sent = await this.edit((d) => {
      d.runs.push({ id, title, repo, chat_url, agent, parent_id, status: "running", started_at: at, updated_at: at, needs: null, result: null });
    });
    return sent.ok ? { ok: true, id } : sent;
  }

  update(id: string, change: Change): Promise<LiveSent> {
    return this.change(id, { ...(change.status ? { status: change.status } : {}), ...(change.needs !== undefined ? { needs: change.needs } : {}) }, change.event);
  }

  finish(id: string, status: Ending, result: string): Promise<LiveSent> {
    return this.change(id, { status, result, needs: null });
  }

  /** A write to a file either happened or it did not, so there is never anything to look up. */
  async events(): Promise<SeenEvent[]> {
    return [];
  }

  wake(): void {}

  async remember(lines: string[]): Promise<void> {
    const clean = tidyLessons(lines);
    if (clean.length === 0) return;
    try {
      await mkdir(this.dir, { recursive: true });
      await appendFile(join(this.dir, "lessons.md"), clean.map((l) => `- ${l}\n`).join(""));
    } catch (e) {
      this.problems.add(`lessons were not saved in local files: ${errorText(e)}`);
    }
  }

  warnings(): string[] {
    return [...this.problems];
  }

  private async change(id: string, fields: Json, event?: LiveEvent): Promise<LiveSent> {
    let known = true;
    const sent = await this.edit((d) => {
      const run = d.runs.find((r) => r["id"] === id);
      if (!run) return void (known = false);
      const at = new Date().toISOString();
      Object.assign(run, fields, { updated_at: at });
      if (event) d.events.push({ run_id: id, at, kind: event.kind, text: event.text, data: event.data ?? null });
    });
    return known ? sent : { ok: false, kind: "gone", why: `there is no run ${id}` };
  }

  /** One edit at a time, written to a new file and renamed, so a crash never leaves half a file. */
  private edit(change: (d: { runs: Json[]; events: Json[] }) => void): Promise<LiveSent> {
    const file = join(this.dir, "runs.json");
    const work = this.queue.then(async (): Promise<LiveSent> => {
      const text = await readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return "{}";
        throw e;
      });
      const saved = JSON.parse(text) as { runs?: Json[]; events?: Json[] };
      const data = { runs: saved.runs ?? [], events: saved.events ?? [] };
      change(data);
      await mkdir(this.dir, { recursive: true });
      const next = `${file}.${process.pid}.tmp`;
      await writeFile(next, JSON.stringify(data, null, 2));
      await rename(next, file);
      return { ok: true };
    }).catch((e: unknown) => failedTo(errorText(e)));
    this.queue = work.then(() => {});
    return work;
  }
}

// ---------- the real server ----------

class HttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(status === 401 || status === 403 ? `not signed in (HTTP ${status})` : `HTTP ${status}`);
    this.status = status;
  }
}

interface Reply {
  text: string;
  data: Json;
}

/** The server ran the tool, and the tool said no. Anything else that goes wrong may or may not have got through. */
class ToolError extends Error {}

/** Just enough of MCP Streamable HTTP to call tools. */
class McpClient {
  private readonly url: string;
  private readonly token: string;
  private session: string | null = null;
  private version = "2025-06-18";
  private nextId = 1;
  private connected: Promise<Set<string>> | null = null;
  /** The server can be reached: it has answered at least once. */
  answered = false;

  constructor(url: string, token: string) {
    this.url = url;
    this.token = token;
  }

  /** Connects once and returns the names of the server's tools. */
  tools(): Promise<Set<string>> {
    this.connected ??= this.connect().catch((e: unknown) => {
      this.connected = null;
      throw e;
    });
    return this.connected;
  }

  async call(name: string, args: Json): Promise<Reply> {
    await this.tools();
    const request = (): Promise<Json> => this.request("tools/call", { name, arguments: args });
    const result = await request().catch(async (e: unknown) => {
      // 404 with a session means the server forgot it, and did not run the call: start a new session, once.
      if (!(e instanceof HttpError && e.status === 404 && this.session)) throw e;
      this.connected = null;
      await this.tools();
      return request();
    });
    const content = Array.isArray(result["content"]) ? result["content"].filter(isObject) : [];
    const text = content.map((c) => (typeof c["text"] === "string" ? c["text"] : "")).join("\n").trim();
    if (result["isError"] === true) throw new ToolError(text || "the tool reported an error");
    // The text is written for a model to read. commonplace puts the fields a program needs in structuredContent.
    return { text, data: isObject(result["structuredContent"]) ? result["structuredContent"] : parseObject(text) };
  }

  private async connect(): Promise<Set<string>> {
    this.session = null;
    const hello = await this.request("initialize", { protocolVersion: this.version, capabilities: {}, clientInfo: { name: "longrun", version: "2" } });
    if (typeof hello["protocolVersion"] === "string") this.version = hello["protocolVersion"];
    await (await this.post({ jsonrpc: "2.0", method: "notifications/initialized" })).body?.cancel();
    const names = new Set<string>();
    let cursor: unknown;
    for (let page = 0; page < 20; page++) {
      const list = await this.request("tools/list", cursor ? { cursor } : {});
      for (const t of Array.isArray(list["tools"]) ? list["tools"].filter(isObject) : []) names.add(String(t["name"]));
      cursor = list["nextCursor"];
      if (!cursor) break;
    }
    return names;
  }

  private async post(body: Json): Promise<Response> {
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        ...(this.session ? { "mcp-session-id": this.session } : {}),
        ...(body["method"] === "initialize" ? {} : { "mcp-protocol-version": this.version })
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    this.answered = true;
    if (!res.ok) {
      await res.body?.cancel();
      throw new HttpError(res.status);
    }
    this.session = res.headers.get("mcp-session-id") ?? this.session;
    return res;
  }

  private async request(method: string, params: Json): Promise<Json> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, params });
    const sse = (res.headers.get("content-type") ?? "").includes("text/event-stream");
    const reply = sse ? await this.fromStream(res, id) : parseObject(await res.text());
    if (isObject(reply["error"])) throw new Error(String(reply["error"]["message"] ?? "the server reported an error"));
    if (!isObject(reply["result"])) throw new Error("the server's reply was not valid MCP");
    return reply["result"];
  }

  /** Reads events until our answer comes. The server may keep the stream open afterwards, so do not wait for its end. */
  private async fromStream(res: Response, id: number): Promise<Json> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of res.body ?? []) {
      buffer += decoder.decode(chunk, { stream: true });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? "";
      for (const event of events) {
        const data = event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
        const reply = parseObject(data);
        if (reply["id"] === id) return reply; // leaving the loop closes the stream
      }
    }
    throw new Error("the server closed the stream without answering");
  }
}

class McpCommonplace implements Commonplace {
  readonly name: string;
  readonly local = false;
  private readonly client: McpClient;
  private readonly files: FakeCommonplace;
  private readonly token: string;
  private readonly problems = new Set<string>();
  private restUntil = 0;
  private restWhy = "";

  constructor(at: { url: string; tokenEnv: string }, files: FakeCommonplace) {
    this.name = `commonplace (${URL.canParse(at.url) ? new URL(at.url).host : "bad url"})`;
    this.token = process.env[at.tokenEnv] ?? "";
    this.client = new McpClient(at.url, this.token);
    this.files = files;
    if (!this.token) this.problems.add(`commonplace: the variable ${at.tokenEnv} is not set, so calls are made without a sign-in`);
  }

  async brief(task: string, maxTokens: number): Promise<string> {
    const max = maxTokens * 4;
    if (await this.has("memory_brief")) {
      const reply = await this.call("memory_brief", { task, max_tokens: maxTokens });
      if (reply) return (typeof reply.data["brief"] === "string" ? reply.data["brief"] : reply.text).trim().slice(0, max);
    }
    // An older server: past lessons, newest last in the file, and whatever matches the task's words.
    const parts: string[] = [];
    if (await this.has("memory_read")) {
      const reply = (await this.call("memory_read", { path: LESSONS }))?.data ?? {};
      const content = typeof reply["content"] === "string" ? reply["content"].replace(/^---\n[\s\S]*?\n---\n/, "").trim() : "";
      if (content) parts.push(`Lessons from earlier work:\n${content.slice(-Math.floor(max / 2))}`);
    }
    if (await this.has("memory_search")) {
      const words = [...new Set(task.toLowerCase().match(/[\p{L}\p{N}-]{4,}/gu) ?? [])];
      const query = words.join(" ").slice(0, 500);
      const reply = (query ? (await this.call("memory_search", { query, limit: 10 }))?.data : null) ?? {};
      const hits = Array.isArray(reply["results"]) ? reply["results"].filter(isObject) : [];
      if (hits.length > 0) parts.push(`From memory:\n${hits.map((h) => `- ${String(h["text"])} (${String(h["path"])}:${String(h["line"])})`).join("\n")}`);
    }
    return parts.join("\n\n").slice(0, max);
  }

  /** `unsure`: an earlier try may have got through. Then a run like this one that nothing was ever added to is used. */
  async start(run: StartInput, unsure: boolean): Promise<LiveSent> {
    const args = fitStart(run);
    const hidden = fitStart({ ...run, title: "A longrun job (title withheld)" });
    if (unsure) {
      const list = await this.send("run_list", { open_only: true, limit: 50 });
      if (!list.ok) return list;
      const runs = Array.isArray(list.data["runs"]) ? list.data["runs"].filter(isObject) : [];
      const mine = runs.find((r) => (r["title"] === args["title"] || r["title"] === hidden["title"]) && r["agent"] === args["agent"] && r["repo"] === args["repo"] && r["status"] === "running" && r["started_at"] === r["updated_at"]);
      if (typeof mine?.["id"] === "string") return { ok: true, id: mine["id"] };
    }
    const sent = await this.send("run_start", args, hidden);
    if (!sent.ok) return sent;
    const id = isObject(sent.data["run"]) ? sent.data["run"]["id"] : undefined;
    return typeof id === "string" && id ? { ok: true, id } : failedTo("run_start gave no run id");
  }

  async update(id: string, change: Change): Promise<LiveSent> {
    const sent = await this.send("run_update", { id, ...fitChange(change) }, { id, ...withoutWords(change) });
    if (!sent.ok) return sent;
    const event = isObject(sent.data["event"]) ? sent.data["event"]["id"] : undefined;
    return { ok: true, ...(change.event && typeof event === "string" ? { event } : {}) };
  }

  finish(id: string, status: Ending, result: string): Promise<LiveSent> {
    return this.send("run_finish", { id, status, result: fit(result, MAX.text) }, { id, status, result: WITHHELD });
  }

  async events(id: string): Promise<SeenEvent[] | LiveSent> {
    const sent = await this.send("run_list", { id });
    if (!sent.ok) return sent;
    const events = Array.isArray(sent.data["events"]) ? sent.data["events"].filter(isObject) : [];
    return events.map((e) => ({ id: String(e["id"] ?? ""), kind: String(e["kind"]), text: typeof e["text"] === "string" ? e["text"] : "" }));
  }

  wake(): void {
    this.restUntil = 0;
  }

  async remember(lines: string[]): Promise<void> {
    const clean = tidyLessons(lines);
    if (clean.length === 0) return;
    if ((await this.has("memory_append")) && (await this.call("memory_append", { path: LESSONS, lines: clean })) !== null) return;
    this.problems.add("commonplace: lessons could not be sent, so they are in ~/.longrun/memory");
    await this.files.remember(clean);
  }

  warnings(): string[] {
    return [...this.problems, ...this.files.warnings()];
  }

  private async has(tool: string): Promise<boolean> {
    if (Date.now() < this.restUntil) return false;
    try {
      return (await this.client.tools()).has(tool);
    } catch (e) {
      this.failed("cannot connect", e);
      return false;
    }
  }

  /** One call for the live record, or the version without the words if the server's privacy filter refuses them. */
  private async send(tool: string, args: Json, without?: Json): Promise<Extract<LiveSent, { ok: false }> | { ok: true; data: Json }> {
    if (Date.now() < this.restUntil) return { ok: false, kind: "failed", why: this.restWhy };
    try {
      if (!(await this.client.tools()).has(tool)) return { ok: false, kind: "failed", why: `the server has no ${tool}` };
      return { ok: true, data: (await this.client.call(tool, args)).data };
    } catch (e) {
      const text = errorText(e);
      if (without && /PRIVACY_REFUSED/.test(text)) return this.send(tool, without);
      const why = this.reason(e);
      if (e instanceof ToolError && /NOT_FOUND/.test(text)) return { ok: false, kind: "gone", why };
      return { ok: false, kind: e instanceof ToolError && /INVALID_FORMAT|PRIVACY_REFUSED|TOO_LARGE|Input validation error/.test(text) ? "refused" : "failed", why };
    }
  }

  private async call(tool: string, args: Json): Promise<Reply | null> {
    if (Date.now() < this.restUntil) return null;
    try {
      return await this.client.call(tool, args);
    } catch (e) {
      if (!/NOT_FOUND/.test(errorText(e))) this.failed(`${tool} failed`, e); // no lessons file yet is normal
      return null;
    }
  }

  private failed(what: string, e: unknown): void {
    this.problems.add(`commonplace: ${what}: ${this.reason(e)}`);
  }

  /** What went wrong, in one line without the token. A server that does not answer is left alone for a while. */
  private reason(e: unknown): string {
    let why = scrubSecrets(errorText(e));
    if (this.token) why = why.replaceAll(this.token, "[token]");
    why = why.replace(/\s+/g, " ").slice(0, 200);
    const network = e instanceof Error && (e.name === "TimeoutError" || e.message === "fetch failed");
    if (network) [this.restUntil, this.restWhy] = [Date.now() + REST_MS, why];
    const proxied = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].some((n) => process.env[n]);
    if (network && proxied && !this.client.answered && process.env["NODE_USE_ENV_PROXY"] !== "1") {
      this.problems.add("commonplace: a proxy is set, but Node's fetch ignores it unless NODE_USE_ENV_PROXY=1 is also set");
    }
    return why;
  }
}

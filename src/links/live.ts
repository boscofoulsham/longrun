// The live record of one run: what the person sees on their dashboard. Every update is first written, in order, to
// live.jsonl in the run's folder, and then sent. What does not get through stays there and goes with the next update, at
// the end of the run, or when a later process carries on. So a server that is away for a moment loses nothing, and what
// never arrived can be said plainly.
//
// Sending something twice: a status and an ending are safe to repeat, an event is not. After a send that may or may not
// have got through, and at the start of every process, the run's events are read back and those already there are passed over.
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { scrubSecrets } from "../adapters/process.ts";
import type { RunLog } from "../store/log.ts";
import type { Commonplace } from "../types.ts";
import { sameEvent } from "./commonplace.ts";

type StartInput = Parameters<Commonplace["start"]>[0];
type Change = Parameters<Commonplace["update"]>[1];
type Entry = { change: Change } | { finish: { status: "done" | "failed"; result: string } };
/** How far the record has got on one server. */
interface Place {
  server: string;
  id: string | null;
  sent: number;
  /** The newest event known to be there. */
  last: string | null;
  refused: string[];
}

const QUEUE = "live.jsonl";
const TRIES_MS = [500, 2000];
const PATIENCE_MS = 15_000;
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function scrub<T>(value: T): T {
  if (typeof value === "string") return scrubSecrets(value) as T;
  if (Array.isArray(value)) return value.map(scrub) as T;
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)])) as T;
  return value;
}

export class LiveRecord {
  private readonly to: Commonplace;
  private readonly log: RunLog;
  private readonly run: StartInput;
  private readonly entries: Entry[];
  private readonly place: Place;
  private readonly missing: string;
  /** Something before this may have got through without our knowing. */
  private unsure: boolean;
  private restarted = false;
  private why = "";
  /** The file ends in the half line of a process that was killed: the next update must not be glued to it. */
  private torn = false;
  private work: Promise<void> = Promise.resolve();

  private constructor(to: Commonplace, log: RunLog, run: StartInput, entries: Entry[], place: Place, missing: string) {
    [this.to, this.log, this.run, this.entries, this.place, this.missing] = [to, log, run, entries, place, missing];
    this.unsure = entries.length > place.sent;
  }

  /** Reads what earlier processes left. Sends nothing. */
  static async open(to: Commonplace, log: RunLog, run: StartInput): Promise<LiveRecord> {
    const read = (name: string): Promise<string> => readFile(join(log.dir, name), "utf8").catch(() => "");
    const queue = await read(QUEUE);
    const entries = queue.split("\n").flatMap((line): Entry[] => {
      try {
        return line ? [JSON.parse(line) as Entry] : [];
      } catch {
        return []; // the half line of a process that was killed
      }
    });
    const place: Place = { server: to.name, id: null, sent: 0, last: null, refused: [] };
    let missing = "";
    try {
      const saved = JSON.parse(await read(fileOf(to))) as Partial<Place>;
      // Older versions kept only an id, and nothing says what was sent under it.
      const old = saved.server === undefined && typeof saved.id === "string";
      if (saved.server === to.name) Object.assign(place, saved);
      else if (old && saved.id!.startsWith("local-") === to.local) Object.assign(place, { id: saved.id, sent: entries.length });
      else if (old) missing = "what an older longrun recorded for this run before now stayed in local files on the machine that ran it";
    } catch {
      // no record yet
    }
    place.sent = Math.min(place.sent, entries.length); // a count beyond the lines would swallow the next update
    const record = new LiveRecord(to, log, run, entries, place, missing);
    record.torn = queue !== "" && !queue.endsWith("\n");
    return record;
  }

  /** A run can be killed after its log says how it ended and before the ending is queued. Queues what is missing. */
  async ended(status: "done" | "failed", result: string): Promise<void> {
    const last = this.entries.at(-1);
    if (last && "finish" in last && last.finish.status === status) return;
    const handedBack = last && "change" in last && last.change.event?.kind === "handback";
    if (status === "done" && !handedBack) await this.update({ event: { kind: "handback", text: result } });
    await this.finish(status, result);
  }

  update(change: Change): Promise<void> {
    return this.add({ change });
  }

  finish(status: "done" | "failed", result: string): Promise<void> {
    return this.add({ finish: { status, result } });
  }

  /** Makes sure the server has everything, trying a few times. Then behind() says what it does not have. */
  async settle(): Promise<void> {
    const from = Date.now();
    for (let i = 0; ; i++) {
      this.to.wake();
      await this.flush();
      const pause = TRIES_MS[i];
      if (this.waiting() === 0 || pause === undefined || Date.now() - from > PATIENCE_MS) return;
      await wait(pause);
    }
  }

  /** In plain words, everything the server does not have. Empty when it has it all. */
  behind(): string[] {
    const { id, refused } = this.place;
    const out: string[] = [];
    const n = this.waiting();
    const then = `Kept in ${join(this.log.dir, QUEUE)}; the next longrun approve, or resume once it is approved, sends it.`;
    if (n > 0 && id === null) out.push(`this run is NOT on ${this.to.name}: ${this.why || "nothing was sent yet"}. It is recorded only on this machine. ${then}`);
    else if (n > 0) out.push(`${this.to.name} is behind: the last ${n} update(s) of this run did not arrive, so it may still show an old status (${this.why || "not sent yet"}). ${then}`);
    if (refused.length > 0) out.push(`${this.to.name} refused ${refused.length} update(s), which never arrived: ${refused.slice(0, 3).join("; ")}`);
    if (this.missing && n === 0) out.push(this.missing);
    return out;
  }

  waiting(): number {
    return this.entries.length - this.place.sent;
  }

  private add(entry: Entry): Promise<void> {
    const clean = scrub(entry);
    // Counted only once it is on disk, so that nothing can be sent, or marked as sent, that a later process cannot read.
    this.work = this.work.then(async () => {
      await appendFile(join(this.log.dir, QUEUE), `${this.torn ? "\n" : ""}${JSON.stringify(clean)}\n`);
      this.torn = false;
      this.entries.push(clean);
    });
    return this.flush();
  }

  /** One sender at a time, so that order holds when steps run side by side. */
  private flush(): Promise<void> {
    this.work = this.work.then(() => this.send());
    return this.work;
  }

  private keep(): Promise<void> {
    return this.log.writeFile(fileOf(this.to), `${JSON.stringify(this.place)}\n`);
  }

  private async send(): Promise<void> {
    const { to, place } = this;
    while (this.waiting() > 0) {
      if (place.id === null) {
        const r = await to.start(this.run, this.unsure);
        if (!r.ok) return this.stopped(r.why);
        place.id = r.id ?? null;
        await this.keep();
      }
      const id = place.id!;
      if (this.unsure) {
        const seen = await to.events(id);
        if (!Array.isArray(seen)) {
          if (!seen.ok && seen.kind === "gone" && this.restart()) continue;
          return this.stopped(seen.ok ? "" : seen.why);
        }
        let at = seen.findIndex((e) => e.id === place.last && e.id !== "") + 1;
        // Up to the newest one that is there. What stands before it was sent before it.
        let passed = 0;
        for (const [i, entry] of this.entries.slice(place.sent).entries()) {
          if (!("change" in entry) || !entry.change.event) continue;
          const { event } = entry.change;
          const hit = seen.findIndex((e, k) => k >= at && sameEvent(event, e));
          if (hit < 0) break;
          [at, passed, place.last] = [hit + 1, i + 1, seen[hit]!.id];
        }
        place.sent += passed;
        this.unsure = false;
        await this.keep();
        continue;
      }
      const entry = this.entries[place.sent]!;
      const r = "change" in entry ? await to.update(id, entry.change) : await to.finish(id, entry.finish.status, entry.finish.result);
      if (!r.ok && r.kind === "gone" && this.restart()) continue;
      if (!r.ok && r.kind !== "refused") return this.stopped(r.why);
      // Something the server will never take must not hold up what comes after it.
      if (!r.ok) place.refused.push(`${"change" in entry ? (entry.change.event?.text ?? entry.change.status ?? "an update") : "the ending"}`.slice(0, 80) + ` (${r.why})`);
      else if (r.event) place.last = r.event;
      place.sent++;
      await this.keep();
    }
    this.why = "";
  }

  private stopped(why: string): void {
    this.unsure = true;
    this.why = why;
  }

  /** The server has forgotten the run, or never had it: tell it everything again, once. */
  private restart(): boolean {
    if (this.restarted) return false;
    this.restarted = true;
    Object.assign(this.place, { id: null, sent: 0, last: null, refused: [] });
    this.unsure = false;
    return true;
  }
}

/** A run kept in local files means nothing on another machine, so its place does not travel (store/checkpoint.ts). */
const fileOf = (to: Commonplace): string => (to.local ? "live-local.json" : "live.json");

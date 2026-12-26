// The event log is the only truth about a run, so every write here has to survive kill -9.
import { randomBytes, randomInt } from "node:crypto";
import { link, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { EventBody, RunEvent } from "../types.ts";

/** Ids become folder and branch names. */
export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function runsDir(repo: string): string {
  return join(resolve(repo), ".longrun", "runs");
}

export function newRunId(now: Date = new Date()): string {
  const t = now.toISOString(); // UTC, so ids sort the same on every machine
  // The last part starts with the second, so of two runs begun in one minute the later one sorts later.
  return `${t.slice(0, 10).replaceAll("-", "")}-${t.slice(11, 16).replace(":", "")}-${(now.getUTCSeconds() * 1024 + randomInt(1024)).toString(16).padStart(4, "0")}`;
}

/** Write to a temporary file, flush, rename: readers see the old file or the new one, never half. */
export async function atomicWrite(path: string, data: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  const fh = await open(tmp, "wx");
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, path);
}

async function readOr(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Events up to the last whole line, and how many bytes they take. Only the last line may be damaged. */
function parseLog(data: Buffer, path: string): { events: RunEvent[]; bytes: number } {
  const events: RunEvent[] = [];
  let bytes = 0;
  for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, bytes)) {
    try {
      events.push(JSON.parse(data.toString("utf8", bytes, end)) as RunEvent);
    } catch {
      if (end !== data.length - 1) throw new Error(`${path} is damaged at line ${events.length + 1}: it is not JSON and more lines follow it`);
      break;
    }
    bytes = end + 1;
  }
  return { events, bytes };
}

/** When a process started, so that a reused pid is not mistaken for the old holder. Linux only. */
export async function startedAt(pid: number): Promise<string | null> {
  try {
    const text = await readFile(`/proc/${pid}/stat`, "utf8");
    return text.slice(text.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

async function holderAlive(text: string): Promise<boolean> {
  let held: { pid?: number; host?: string; start?: string | null };
  try {
    held = JSON.parse(text) as typeof held;
  } catch {
    return false;
  }
  // Run folders belong to one machine (state travels by git), so another host name means a restarted container.
  if (typeof held.pid !== "number" || held.host !== hostname()) return false;
  try {
    process.kill(held.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  return !held.start || (await startedAt(held.pid)) === held.start;
}

export class RunLog {
  readonly id: string;
  readonly dir: string;
  readonly repo: string;
  #events: RunEvent[] = [];
  #tail: Promise<unknown> = Promise.resolve();
  #clean = false; // false: the file may end in half a line, check before writing

  private constructor(repo: string, id: string) {
    if (!RUN_ID.test(id)) throw new Error(`not a run id: ${JSON.stringify(id)}`);
    this.repo = resolve(repo);
    this.id = id;
    this.dir = join(runsDir(repo), id);
  }

  get #file(): string {
    return join(this.dir, "events.jsonl");
  }

  static async create(repo: string, id: string): Promise<RunLog> {
    const log = new RunLog(repo, id);
    await mkdir(log.dir, { recursive: true });
    // An empty log is a create that was killed half way, so it may be taken again.
    if (await readOr(log.#file)) throw new Error(`run ${id} already exists`);
    await (await open(log.#file, "a")).close();
    return log;
  }

  static async open(repo: string, id: string): Promise<RunLog> {
    const log = new RunLog(repo, id);
    let data: Buffer;
    try {
      data = await readFile(log.#file);
    } catch {
      throw new Error(`there is no run ${id} in ${log.repo}`);
    }
    // Reading never changes the file: another process may be half way through a line right now.
    log.#events = parseLog(data, log.#file).events;
    return log;
  }

  events(): RunEvent[] {
    return [...this.#events];
  }

  append(body: EventBody): Promise<RunEvent> {
    const next = this.#tail.then(() => this.#append(body));
    this.#tail = next.catch(() => undefined);
    return next;
  }

  async #append(body: EventBody): Promise<RunEvent> {
    if (!this.#clean) {
      const data = await readFile(this.#file);
      const { events, bytes } = parseLog(data, this.#file);
      this.#events = events;
      if (bytes < data.length) {
        const fh = await open(this.#file, "r+");
        await fh.truncate(bytes).finally(() => fh.close());
      }
    }
    const event = { ...body, seq: (this.#events.at(-1)?.seq ?? 0) + 1, at: new Date().toISOString() } as RunEvent;
    this.#clean = false;
    const fh = await open(this.#file, "a");
    try {
      await fh.writeFile(`${JSON.stringify(event)}\n`);
      await fh.sync();
    } finally {
      await fh.close();
    }
    this.#clean = true;
    this.#events.push(event);
    return event;
  }

  /** The process working on this run on this machine, if there is one. */
  async worker(): Promise<number | null> {
    const held = await readOr(join(this.dir, "lock"));
    return held !== null && (await holderAlive(held)) ? (JSON.parse(held) as { pid: number }).pid : null;
  }

  /** One process per run. The file is linked into place whole, so it is never seen empty. */
  async lock(): Promise<() => Promise<void>> {
    const path = join(this.dir, "lock");
    const mine = JSON.stringify({ pid: process.pid, host: hostname(), start: await startedAt(process.pid), token: randomBytes(8).toString("hex") });
    const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
    await atomicWrite(tmp, mine);
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await link(tmp, path);
          this.#clean = false;
          return async () => {
            if ((await readOr(path)) === mine) await rm(path, { force: true });
          };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
        const held = await readOr(path);
        if (held === null) continue;
        if (await holderAlive(held)) break;
        // Move the dead lock aside, then check it was the one judged dead and not a newer one.
        const aside = `${tmp}.stale`;
        try {
          await rename(path, aside);
        } catch {
          continue;
        }
        if ((await readOr(aside)) !== held) await link(aside, path).catch(() => undefined);
        await rm(aside, { force: true });
      }
      throw new Error(`run ${this.id} is already being worked on by another process (${path})`);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async writeFile(name: string, text: string): Promise<void> {
    const path = resolve(this.dir, name);
    if (!path.startsWith(this.dir + sep)) throw new Error(`${name} is outside the run folder`);
    await atomicWrite(path, text);
  }
}

// What this machine's owner said about a run: that it is theirs, and the flags given with it. It lives outside the
// repository on purpose. A repository can carry run folders and branches of its own, and those must never be picked by
// default, or choose what runs, what is pushed or what is switched off.
const mineFile = (id: string) => join(homedir(), ".longrun", "mine", `${id}.json`);

/** The flags given for a run on this machine, or null if it was never started or named here. */
export async function myFlags(id: string): Promise<object | null> {
  const text = RUN_ID.test(id) ? await readOr(mineFile(id)) : null;
  return text === null ? null : (JSON.parse(text) as object);
}

export async function makeMine(id: string, flags: object): Promise<void> {
  await atomicWrite(mineFile(id), JSON.stringify(flags));
}

export async function listRuns(repo: string): Promise<string[]> {
  const ids = await readdir(runsDir(repo)).catch(() => [] as string[]);
  const real = await Promise.all(ids.map((id) => stat(join(runsDir(repo), id, "events.jsonl")).then((f) => (f.size > 0 ? id : null), () => null)));
  return real.filter((id): id is string => id !== null).sort().reverse();
}

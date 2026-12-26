// Copies the run folder to its own branch, so any machine that can fetch the repository can resume.
// These stay behind: logs and locks, and brief.md, which comes from the owner's private memory.
const STAYS = new Set(["logs", "lock", "brief.md", "background.log"]);
import { mkdir, readdir, readFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RunEvent } from "../types.ts";
import type { Git } from "./git.ts";
import { atomicWrite, RunLog, runsDir } from "./log.ts";

// Well-known key shapes only: a looser rule would trip on ordinary prose in the log and stop checkpoints.
const SECRET =
  /AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_\w{40}|\bsk-[A-Za-z0-9_-]{32}|AIza[0-9A-Za-z_-]{35}|xox[abprs]-[0-9A-Za-z-]{20}|-----BEGIN [A-Z ]*PRIVATE KEY-----\s*(\\n)?[A-Za-z0-9+/]{20}/;

const stateRef = (id: string) => `refs/heads/longrun-state/${id}`;

/** Every file in the run folder that may travel. Symlinks are ignored. */
async function runFiles(dir: string, under = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(dir, under), { withFileTypes: true })) {
    const path = under ? `${under}/${e.name}` : e.name;
    if (STAYS.has(path) || /\.(tmp|stale)$/.test(e.name)) continue;
    if (e.isDirectory()) out.push(...(await runFiles(dir, path)));
    else if (e.isFile()) out.push(path);
  }
  return out.sort();
}

async function commitState(git: Git, log: RunLog): Promise<string | null> {
  const files: { path: string; data: Buffer }[] = [];
  for (const path of await runFiles(log.dir)) {
    const data = await readFile(join(log.dir, path));
    if (SECRET.test(data.toString("utf8"))) return `the run state was not saved to git: ${path} looks as if it holds a secret`;
    files.push({ path, data });
  }
  const ref = stateRef(log.id);
  const old = await git.head(ref).catch(() => "");
  const tree = await git.withIndex(async (env) => {
    for (const f of files) {
      const blob = await git.text(["hash-object", "-w", "--no-filters", "--stdin"], { input: f.data });
      await git.text(["update-index", "--add", "--cacheinfo", `100644,${blob},${f.path}`], { env });
    }
    return git.text(["write-tree"], { env });
  });
  if (old && (await git.text(["rev-parse", `${old}^{tree}`])) === tree) return null;
  const commit = await git.commitTree(tree, old ? [old] : [], `longrun state ${log.id}`);
  return (await git.updateRef(ref, commit, old)) ? null : `the run state was not saved to git: ${ref} could not be moved`;
}

async function pushBoth(git: Git, log: RunLog, branch: string): Promise<string | null> {
  if ((await git.run(["remote", "get-url", "origin"])).code !== 0) return "nothing was pushed: there is no origin";
  const refs = [stateRef(log.id)];
  let warning: string | null = null;
  const base = log.events().find((e) => e.kind === "run.created")?.base;
  if (await git.branchExists(branch)) {
    const range = base ? `${base}..refs/heads/${branch}` : `refs/heads/${branch}`;
    const added = (await git.text(["log", "-p", "--no-ext-diff", "--no-textconv", "--format=", range])).split("\n").filter((l) => l.startsWith("+"));
    if (SECRET.test(added.join("\n"))) warning = `${branch} was not pushed: a commit on it looks as if it holds a secret`;
    else refs.push(`refs/heads/${branch}`);
  }
  const r = await git.run(["push", "--quiet", "origin", ...refs.map((ref) => `${ref}:${ref}`)], { remote: true });
  return r.code === 0 ? warning : `push failed: ${r.stderr.trim()}`;
}

export async function checkpoint(git: Git, log: RunLog, push: boolean, branch: string): Promise<string | null> {
  try {
    const saved = await commitState(git, log);
    const pushed = push ? await pushBoth(git, log, branch) : null;
    return [saved, pushed].filter(Boolean).join("; ") || null;
  } catch (err) {
    return `checkpoint failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

const remoteRef = (ref: string) => ref.replace("refs/heads/", "refs/remotes/origin/");

/** Learns what other machines have done. Offline, the copy a clone already holds is better than nothing. */
export async function fetchRuns(git: Git): Promise<void> {
  if ((await git.run(["remote", "get-url", "origin"])).code !== 0) return;
  await git.run(["fetch", "--quiet", "origin", ...["longrun-state", "longrun"].map((b) => `+refs/heads/${b}/*:refs/remotes/origin/${b}/*`)], { remote: true });
}

/** Runs that origin has and this clone has not opened yet, newest first. */
export async function runsOnOrigin(git: Git): Promise<string[]> {
  return (await git.text(["for-each-ref", "--format=%(refname:lstrip=4)", "refs/remotes/origin/longrun-state/"])).split("\n").filter(Boolean).sort().reverse();
}

const parse = (log: Buffer): RunEvent[] => log.toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as RunEvent);
const startsWith = (long: Buffer, short: Buffer) => long.length >= short.length && long.subarray(0, short.length).equals(short);
const steps = (log: Buffer) => parse(log).filter((e) => e.kind === "node.done").length;

/** This machine's copy of a run and origin's, and which of them has got further. */
async function compare(git: Git, id: string): Promise<{ local: RunLog | null; tip: string | null; theirs: Buffer; use: "local" | "origin"; split: boolean }> {
  const local = await RunLog.open(git.repo, id).catch((err: unknown) => {
    if (/^not a run id/.test((err as Error).message)) throw err;
    return null;
  });
  const none = Buffer.alloc(0);
  const ours = await readFile(join(runsDir(git.repo), id, "events.jsonl")).catch(() => none);
  const tip = await git.head(remoteRef(stateRef(id))).catch(() => git.head(stateRef(id)).catch(() => null));
  const saved = tip ? await git.run(["cat-file", "blob", `${tip}:events.jsonl`]) : null;
  const theirs = saved?.code === 0 ? saved.stdout : none;
  if (ours.length === 0 && theirs.length === 0) throw new Error(`there is no run ${id} here or on origin`);
  const split = !startsWith(ours, theirs) && !startsWith(theirs, ours);
  const ahead = split ? steps(theirs) > steps(ours) || parse(theirs).at(-1)?.kind === "run.finished" : theirs.length > ours.length;
  // A run being worked on here is always the newest.
  const use = ahead && !(await local?.worker()) ? "origin" : "local";
  return { local, tip, theirs, use, split };
}

/** For looking only: the newest copy of a run, wherever it is. Changes nothing. */
export async function lookAt(git: Git, id: string): Promise<{ events: RunEvent[]; working: boolean; report: string | null }> {
  const { local, tip, theirs, use } = await compare(git, id);
  if (use === "local") return { events: local!.events(), working: (await local!.worker()) !== null, report: await readFile(join(local!.dir, "report.md"), "utf8").catch(() => null) };
  const report = await git.run(["cat-file", "blob", `${tip}:report.md`]);
  return { events: parse(theirs), working: false, report: report.code === 0 ? report.stdout.toString("utf8") : null };
}

/** Points `branch` at origin's version. Work that only exists here is kept under another name, never dropped. */
async function takeBranch(git: Git, branch: string, aside: string): Promise<void> {
  const ref = `refs/heads/${branch}`;
  const next = await git.head(remoteRef(ref)).catch(() => null);
  const now = await git.head(ref).catch(() => "");
  if (!next || next === now) return;
  if (await git.isCheckedOut(branch)) throw new Error(`${branch} is checked out and origin has a newer one. Switch that checkout to another branch, then try again`);
  if (now && (await git.run(["merge-base", "--is-ancestor", now, next])).code !== 0) await git.updateRef(`${ref}-${aside}`, now, "");
  if (!(await git.updateRef(ref, next, now))) throw new Error(`${branch} could not be brought up to date`);
}

/**
 * Opens a run to work on it. A run is worked on by one machine at a time, and this is how it changes hands: the copy
 * that got further is used, and the other one is kept to one side.
 */
export async function takeOver(git: Git, id: string, say: (line: string) => void): Promise<RunLog> {
  const { local, tip, theirs, use, split } = await compare(git, id);
  if (use === "local") {
    if (split) say("warning: another machine worked on this run too, but this copy got further, so it is used. Pushing it will be refused until you rename or delete the copy on origin.");
    return local!;
  }
  const dir = join(runsDir(git.repo), id);
  const aside = `aside-${Date.now()}`;
  await takeBranch(git, `longrun/${id}`, aside); // first, because it can refuse
  if (split) {
    const kept = join(git.repo, ".longrun", "aside", `${id}-${aside}`);
    await mkdir(dirname(kept), { recursive: true });
    await rename(dir, kept);
    say(`another machine got further with this run, so its copy is used. The one from this machine is kept in ${kept}`);
  }
  // The log goes last: while it is missing or short, a take-over that was killed is simply done again.
  for (const name of (await git.files(tip!, 10_000)).filter((n) => n !== "events.jsonl")) {
    if (name.split("/").includes("..")) continue;
    await atomicWrite(join(dir, name), (await git.run(["cat-file", "blob", `${tip}:${name}`])).stdout);
  }
  const old = await git.head(stateRef(id)).catch(() => "");
  if (old !== tip) await git.updateRef(stateRef(id), tip!, old);
  await atomicWrite(join(dir, "events.jsonl"), theirs);
  await git.excludeLongrun();
  return RunLog.open(git.repo, id);
}

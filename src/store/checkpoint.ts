// Copies the run folder to its own branch, so any machine that can fetch the repository can resume.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Git } from "./git.ts";
import { atomicWrite, RunLog, runsDir } from "./log.ts";

// Well-known key shapes only: a looser rule would trip on ordinary prose in the log and stop checkpoints.
const SECRET =
  /AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_\w{40}|\bsk-[A-Za-z0-9_-]{32}|AIza[0-9A-Za-z_-]{35}|xox[abprs]-[0-9A-Za-z-]{20}|-----BEGIN [A-Z ]*PRIVATE KEY-----\s*(\\n)?[A-Za-z0-9+/]{20}/;

const stateRef = (id: string) => `refs/heads/longrun-state/${id}`;

/** Every file in the run folder except logs, locks and half-written temporaries. Symlinks are ignored. */
async function runFiles(dir: string, under = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(dir, under), { withFileTypes: true })) {
    const path = under ? `${under}/${e.name}` : e.name;
    if (path === "logs" || path === "lock" || /\.(tmp|stale)$/.test(e.name)) continue;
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

/** The newest commit of a branch: local, else fetched from origin (and then kept locally). */
async function localOrOrigin(git: Git, ref: string): Promise<string | null> {
  const local = await git.head(ref).catch(() => null);
  if (local) return local;
  const fetched = await git.run(["fetch", "--quiet", "origin", ref], { remote: true });
  // Offline, the copy a clone already holds is better than nothing.
  const tip = await git.head(fetched.code === 0 ? "FETCH_HEAD" : ref.replace("refs/heads/", "refs/remotes/origin/")).catch(() => null);
  if (tip) await git.updateRef(ref, tip, "");
  return tip;
}

export async function restoreRun(git: Git, id: string): Promise<RunLog> {
  const local = await RunLog.open(git.repo, id).catch(() => null);
  if (local && local.events().length > 0) return local;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw new Error(`not a run id: ${JSON.stringify(id)}`);
  const tip = await localOrOrigin(git, stateRef(id));
  if (!tip) throw new Error(`there is no run ${id} here or on origin`);
  const names = await git.files(tip, 10_000);
  // The log goes last: while it is missing, a restore that was killed is simply done again.
  for (const name of [...names.filter((n) => n !== "events.jsonl"), "events.jsonl"]) {
    if (name.split("/").includes("..")) continue;
    const blob = await git.run(["cat-file", "blob", `${tip}:${name}`]);
    if (blob.code !== 0) throw new Error(`run ${id} is missing ${name} in git`);
    await atomicWrite(join(runsDir(git.repo), id, name), blob.stdout);
  }
  const log = await RunLog.open(git.repo, id);
  const branch = log.events().find((e) => e.kind === "run.created")?.branch;
  if (branch) await localOrOrigin(git, `refs/heads/${branch}`);
  await git.excludeLongrun();
  return log;
}

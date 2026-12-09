// Recorder: wraps a backend and writes each session, with the patch it produced, to a recording directory.
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentBackend, AgentRequest, AgentResult } from "./types.ts";
import { runGit, runGitChecked } from "./git.ts";
import { containsSecret, scrubSecrets } from "./tools.ts";
import { BackendError } from "./types.ts";
import type { Manifest, RecordedSession } from "../recording/format.ts";
import { MANIFEST_FILE, RECORDING_FORMAT, RecordedSessionSchema, SESSIONS_FILE } from "../recording/format.ts";

export interface RecorderMeta {
  name: string;
  source: "live" | "scripted";
  model: string;
  goal: string;
  notes?: string;
  longrunVersion: string;
}

function scrub(text: string, cwd: string): string {
  let out = text;
  out = scrubSecrets(out);
  // The working directory first: it is usually under the home directory and is the more specific match.
  if (cwd.length > 1) out = out.split(cwd).join(".");
  const home = os.homedir();
  if (home.length > 1) out = out.split(home).join("~");
  return out;
}

const git = runGitChecked;

/** Points git at the admin dir the harness recorded, so a replaced `.git` file in cwd is never read. */
function repoArgs(cwd: string, gitDir?: string): string[] {
  return gitDir ? [`--git-dir=${gitDir}`, `--work-tree=${cwd}`] : [];
}

/** Status of the working tree, as a list of records, without the harness's own folders. */
async function statusRecords(cwd: string, gitDir?: string): Promise<string[]> {
  const out = await git(cwd, ["status", "--porcelain=v2", "-z"], undefined, repoArgs(cwd, gitDir));
  return out.split("\0").filter((r) => r !== "" && !/(^|\s)\.(longrun|traces)(\/|$)/.test(r));
}

/**
 * Paths of added or changed files in the temporary index whose content looks like it holds a credential.
 * Each blob is read raw with cat-file (no filters, no textconv); gitlinks have no content here and are skipped.
 */
async function blobsWithSecrets(cwd: string, base: string, env: Record<string, string>, r: string[]): Promise<string[]> {
  const raw = await git(cwd, ["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", "--diff-filter=AMT", base], env, r);
  // Records are ":<old mode> <new mode> <old id> <new id> <status>" then the path, NUL-separated.
  const fields = raw.split("\0");
  const hits: string[] = [];
  const checked = new Map<string, boolean>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, newMode, , newId] = (fields[i] as string).slice(1).split(" ");
    const file = fields[i + 1] as string;
    if (newMode === undefined || newId === undefined || newMode === "160000") continue;
    let secret = checked.get(newId);
    if (secret === undefined) {
      secret = containsSecret(await git(cwd, ["cat-file", "blob", newId], env, r));
      checked.set(newId, secret);
    }
    if (secret) hits.push(file);
  }
  return hits;
}

/**
 * Reads the patch a session produced without touching the real index: the files are staged into a
 * temporary index seeded from HEAD, and the diff is taken against that. Throws record_secret when the
 * patch or the content of any added or changed file looks like it holds a credential. The user's staged files,
 * their own index and their untracked files (which `git add -A` would otherwise pull in) are left alone.
 */
async function capturePatch(cwd: string, gitDir?: string): Promise<string> {
  const r = repoArgs(cwd, gitDir);
  const dir = await mkdtemp(path.join(os.tmpdir(), "longrun-rec-"));
  const env = { GIT_INDEX_FILE: path.join(dir, "index") };
  try {
    const hasHead = (await runGit(cwd, ["rev-parse", "--verify", "-q", "HEAD"], undefined, env, r)).code === 0;
    const base = hasHead ? "HEAD" : "4b825dc642cb6eb9a060e54bf8d69288fbee4904"; // the empty tree
    await git(cwd, hasHead ? ["read-tree", "HEAD"] : ["read-tree", "--empty"], env, r);
    // Patches are captured without running filters: runGit blanks every configured clean/smudge/process
    // filter, and core.attributesFile=/dev/null drops any global attributes file. The repository's own
    // info/attributes (in the common dir) still applies, but every filter it names is blanked.
    await git(cwd, ["-c", "core.attributesFile=/dev/null", "add", "-A"], env, r);
    // Belt and braces with ensureExcluded: run state and traces are never part of a recorded session.
    // (An exclude pathspec cannot be used here: git rejects it when the folder is also git-ignored.)
    await git(cwd, ["reset", "-q", "--", ".longrun", ".traces"], env, r);
    const patch = await git(cwd, ["diff", "--binary", "--no-textconv", "--no-ext-diff", "--cached", base], env, r);
    // `--binary` encodes binary files in base85, where a credential no longer reads as one, so the
    // content of every added or changed blob is scanned too, not only the patch text.
    const leaked = await blobsWithSecrets(cwd, base, env, r);
    if (containsSecret(patch) || leaked.length > 0) {
      const where = leaked.length > 0 ? ` (in ${leaked.slice(0, 5).map((f) => JSON.stringify(f)).join(", ")}${leaked.length > 5 ? ", ..." : ""})` : "";
      throw new BackendError("record_secret", `its patch contains what looks like a credential${where}`);
    }
    return patch;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function scrubResult(result: AgentResult, cwd: string): AgentResult {
  return {
    ...result,
    finalText: scrub(result.finalText, cwd),
    // A relay answerer writes model and error itself, so they are untrusted text like the final text.
    model: scrub(result.model, cwd),
    ...(result.error !== undefined ? { error: scrub(result.error, cwd) } : {}),
    toolCalls: result.toolCalls.map((c) => ({ ...c, args: scrub(c.args, cwd) })),
  };
}

export function withRecorder(inner: AgentBackend, dir: string, meta: RecorderMeta): AgentBackend & { finish(): Promise<void> } {
  let started: Promise<void> | undefined;
  let writes: Promise<void> = Promise.resolve();
  const seen = new Set<string>();

  const begin = (): Promise<void> => {
    started ??= (async () => {
      await mkdir(dir, { recursive: true });
      const manifest: Manifest = {
        format: RECORDING_FORMAT,
        name: meta.name,
        created_at: new Date().toISOString(),
        source: meta.source,
        backend: inner.name,
        model: meta.model,
        longrun_version: meta.longrunVersion,
        goal: meta.goal,
        notes: meta.notes ?? "",
      };
      await writeFile(path.join(dir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n");
      await writeFile(path.join(dir, SESSIONS_FILE), "");
    })();
    return started;
  };

  return {
    name: inner.name,
    provider: inner.provider,
    async run(req: AgentRequest): Promise<AgentResult> {
      if (seen.has(req.sessionKey)) {
        throw new BackendError("record_duplicate", `Session key "${req.sessionKey}" was already recorded in this run`);
      }
      seen.add(req.sessionKey);
      await begin();
      // Read-only sessions (planner, evaluator) run in the user's own checkout. They get no patch at all,
      // and if one changed anything the recording fails rather than carry the user's files.
      const readOnly = req.tools !== "edit";
      const before = readOnly ? await statusRecords(req.cwd, req.gitDir) : [];
      const result = await inner.run(req);
      if (readOnly && JSON.stringify(await statusRecords(req.cwd, req.gitDir)) !== JSON.stringify(before)) {
        throw new BackendError("record_readonly_changed", `Refusing to record session "${req.sessionKey}": a read-only session changed files in ${req.cwd}`);
      }
      let patch = "";
      if (!readOnly) {
        try {
          patch = await capturePatch(req.cwd, req.gitDir);
        } catch (err) {
          if (err instanceof BackendError && err.code === "record_secret") {
            throw new BackendError("record_secret", `Refusing to record session "${req.sessionKey}": ${err.message}`);
          }
          throw err;
        }
      }
      const session: RecordedSession = RecordedSessionSchema.parse({
        key: req.sessionKey,
        role: req.role,
        result: scrubResult(result, req.cwd),
        patch,
      });
      const line = JSON.stringify(session) + "\n";
      // Parallel workers finish in any order; appends are queued so lines never interleave.
      writes = writes.then(() => appendFile(path.join(dir, SESSIONS_FILE), line));
      await writes;
      return result;
    },
    async finish(): Promise<void> {
      await writes;
    },
  };
}

// Taking a worktree's content as a tree without `git add -A`. `git add` runs the clean filter the
// repository's config and attributes select, with the harness's environment; another session running at
// the same time could plant one between the run guard's check and the add. So the harness walks the files
// itself, hashes them with filters off (hash-object --no-filters on its own private copies), builds a
// temporary index with update-index --index-info and writes it as a tree. Nothing it runs reads
// attributes or starts a filter.
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { GitError, ObjectReader, assertSha, bytesToPath, git, gitOk, treeFiles } from "./git.ts";
import type { TreeFile } from "./git.ts";

/** What worktreeTree took: the tree, and paths git refused to store (a ".git" segment in any case or spelling git treats as one). */
export interface WorktreeCapture {
  tree: string;
  refused: string[];
}

// A nested repository (a directory holding ".git") is recorded as a gitlink, as `git add -A` would,
// and the ownership check rejects every added or changed gitlink. Its commit is not read, since reading
// it would mean running git inside a repository the session made; this id stands in for it. It can
// never be committed: a tree holding it is always rejected.
const NESTED_REPO_PLACEHOLDER = { sha1: "1".repeat(40), sha256: "1".repeat(64) };

type Entry = { path: string; mode: string; oid: string };

/** Raw bytes held one per character, as an absolute path under root. */
function absolute(root: string, rel: string): Buffer {
  return rel === "" ? Buffer.from(root) : Buffer.concat([Buffer.from(`${root}/`), Buffer.from(rel, "latin1")]);
}

/**
 * Reads a regular file without following a symlink (O_NOFOLLOW), without blocking on a FIFO, and only if
 * it is still a regular file on the worktree's file system when opened: a file swapped for a symlink to
 * /proc/self/environ or ~/.ssh between the directory listing and the read is refused.
 */
async function readRegular(path: Buffer, dev: number): Promise<{ data: Buffer; executable: boolean }> {
  const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((err: NodeJS.ErrnoException) => {
    throw new GitError([], null, "", `${path.toString("latin1")} changed while the harness read it (${err.code ?? err.message}); nothing was taken`);
  });
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.dev !== dev) throw new GitError([], null, "", `${path.toString("latin1")} is no longer a regular file in the worktree; nothing was taken`);
    return { data: await fh.readFile(), executable: (st.mode & 0o100) !== 0 };
  } finally {
    await fh.close();
  }
}

/** Paths, among candidates (raw bytes, directories ending in "/"), that the repository's ignore rules ignore. */
async function ignored(cwd: string, gitDir: string, candidates: string[]): Promise<Set<string>> {
  if (candidates.length === 0) return new Set();
  const input = Buffer.from(`${candidates.join("\0")}\0`, "latin1");
  // --no-index: tracked files are handled by the caller, which never drops them.
  const r = await git(["check-ignore", "--no-index", "--stdin", "-z"], { cwd, gitDir, input });
  // Exit 1: nothing is ignored.
  if (r.code === 1) return new Set();
  if (r.code !== 0) throw new GitError(["check-ignore"], r.code, r.stderr);
  // check-ignore prints paths as it read them; utf8 decoding of the output would alter non-UTF-8 bytes,
  // so the output is matched back against the candidates by their UTF-8 form.
  const out = new Set(r.stdout.split("\0").filter((p) => p.length > 0));
  return new Set(candidates.filter((c) => out.has(bytesToPath(c))));
}

/**
 * The worktree's content as a tree, with no commit, no history and no filter: every file not ignored by
 * the repository's ignore rules (files in baseTree are never ignored, as with `git add -A`), regular
 * files with mode 100755 when executable and 100644 otherwise (or baseTree's mode when core.fileMode is
 * false), symlinks as blobs of their target with mode 120000 so ownership rejects them, a directory
 * holding ".git" as a gitlink, and baseTree's gitlinks kept as they are while their directory exists.
 * The worktree's root `.git` file is skipped. Content is stored exactly as it is on disk: no clean
 * filter and no end-of-line conversion. Throws GitError if a file changes kind while it is read.
 */
export async function worktreeTree(cwd: string, gitDir: string, baseTree: string): Promise<WorktreeCapture> {
  assertSha(baseTree);
  const where = { cwd, gitDir };
  const reader = await ObjectReader.open(cwd);
  let base: Map<string, TreeFile>;
  try {
    base = await treeFiles(reader, baseTree);
  } finally {
    reader.close();
  }
  const algorithm = reader.algorithm;
  const fileMode = (await git(["config", "--type=bool", "--get", "core.fileMode"], where)).stdout.trim() !== "false";
  // Directories that hold a tracked path: never dropped by ignore rules.
  const trackedDirs = new Set<string>();
  for (const p of base.keys()) {
    for (let i = p.indexOf("/"); i !== -1; i = p.indexOf("/", i + 1)) trackedDirs.add(p.slice(0, i));
  }
  const rootDev = (await lstat(cwd)).dev;
  const blobId = (data: Buffer) => createHash(algorithm).update(`blob ${data.length}\0`).update(data).digest("hex");

  const entries: Entry[] = [];
  const scratch = await mkdtemp(join(tmpdir(), "longrun-capture-"));
  const toWrite: { file: string; oid: string }[] = [];
  const keep = async (path: string, mode: string, data: Buffer) => {
    const oid = blobId(data);
    entries.push({ path, mode, oid });
    if (base.get(path)?.oid === oid) return;
    // hash-object reads the harness's private copy, never a path in the worktree, so nothing can be
    // swapped under it between this read and git's.
    const file = join(scratch, String(toWrite.length));
    await writeFile(file, data, { mode: 0o600 });
    toWrite.push({ file, oid });
  };

  try {
    let level = [""];
    while (level.length > 0) {
      const next: string[] = [];
      const candidates: { path: string; kind: "dir" | "file" | "link"; tracked: boolean }[] = [];
      for (const dir of level) {
        const abs = absolute(cwd, dir);
        const before = await lstat(abs);
        if (!before.isDirectory() || before.dev !== rootDev) throw new GitError([], null, "", `${bytesToPath(dir) || "the worktree"} changed while the harness read it; nothing was taken`);
        const names = await readdir(abs, { withFileTypes: true, encoding: "latin1" });
        if (dir !== "" && names.some((d) => d.name === ".git")) {
          // A nested repository: a gitlink, never walked.
          const kept = base.get(dir);
          entries.push({ path: dir, mode: "160000", oid: kept?.mode === "160000" ? kept.oid : NESTED_REPO_PLACEHOLDER[algorithm] });
          continue;
        }
        for (const d of names) {
          if (dir === "" && d.name === ".git") continue;
          const path = dir === "" ? d.name : `${dir}/${d.name}`;
          const kind = d.isDirectory() ? "dir" : d.isFile() ? "file" : d.isSymbolicLink() ? "link" : null;
          // FIFOs, sockets and devices are never content.
          if (kind === null) continue;
          candidates.push({ path, kind, tracked: kind === "dir" ? trackedDirs.has(path) || base.get(path)?.mode === "160000" : base.has(path) });
        }
      }
      const drop = await ignored(
        cwd,
        gitDir,
        candidates.filter((c) => !c.tracked).map((c) => (c.kind === "dir" ? `${c.path}/` : c.path)),
      );
      for (const c of candidates) {
        if (drop.has(c.kind === "dir" ? `${c.path}/` : c.path)) continue;
        const abs = absolute(cwd, c.path);
        if (c.kind === "dir") {
          const kept = base.get(c.path);
          // A submodule the worktree does not populate: git keeps its gitlink, and so does the harness.
          if (kept?.mode === "160000") entries.push({ path: c.path, mode: "160000", oid: kept.oid });
          else next.push(c.path);
        } else if (c.kind === "link") {
          await keep(c.path, "120000", await readlink(abs, { encoding: "buffer" }));
        } else {
          const { data, executable } = await readRegular(abs, rootDev);
          const was = base.get(c.path)?.mode;
          const mode = fileMode ? (executable ? "100755" : "100644") : was === "100755" ? "100755" : "100644";
          await keep(c.path, mode, data);
        }
      }
      level = next;
    }

    if (toWrite.length > 0) {
      const written = await gitOk(["hash-object", "-w", "--no-filters", "--stdin-paths"], { cwd, input: `${toWrite.map((w) => w.file).join("\n")}\n` });
      const ids = written.split("\n");
      toWrite.forEach((w, i) => {
        if (ids[i] !== w.oid) throw new GitError(["hash-object"], null, "", `git stored ${ids[i] ?? "nothing"} for content the harness hashed as ${w.oid}`);
      });
    }

    const index = join(scratch, "index");
    const opts = { cwd, gitDir, indexFile: index };
    const info = Buffer.from(entries.map((e) => `${e.mode} ${e.oid}\t${e.path}\0`).join(""), "latin1");
    // update-index skips, with a warning, any path git will not store (".git" in any spelling it treats
    // as one); those are reported, never silently lost.
    await gitOk(["update-index", "-z", "--index-info"], { ...opts, input: info });
    const listed = await git(["ls-files", "-z"], opts);
    if (listed.code !== 0) throw new GitError(["ls-files"], listed.code, listed.stderr);
    const stored = new Set(listed.stdout.split("\0"));
    const refused = entries.map((e) => bytesToPath(e.path)).filter((p) => !stored.has(p));
    const tree = await gitOk(["write-tree"], opts);
    assertSha(tree);
    return { tree, refused: [...new Set(refused)].sort() };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

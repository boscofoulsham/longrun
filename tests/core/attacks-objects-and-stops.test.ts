// The attacks from security review round 3, against the real orchestrator with a fake backend whose
// sessions run arbitrary code in the worktree, as a hostile `claude` would (the repros in the review used
// fake claude scripts with --backend cli). Each must fail closed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { parseContract } from "../../src/contract/schema.ts";
import type { Contract } from "../../src/contract/schema.ts";
import { evaluateRun, mergeRun, runBuild, runDirFor } from "../../src/core/orchestrator.ts";
import type { BuildOptions } from "../../src/core/orchestrator.ts";
import type { RunSummary } from "../../src/core/types.ts";
import { FakeBackend, recordingTracer, verdicts } from "./helpers.ts";

let repo: string;
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const git = (...args: string[]) => sh(repo, ...args);
const fsckClean = () => {
  try {
    execFileSync("git", ["fsck", "--no-dangling", "--no-progress"], { cwd: repo, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const BACKDOOR = "export const util = () => 1;\n// BACKDOOR: unowned change\n";

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "longrun-attack3-"));
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  await mkdir(join(repo, "app"));
  await mkdir(join(repo, "lib"));
  await writeFile(join(repo, "app", "main.js"), 'console.log("ok");\n');
  await writeFile(join(repo, "lib", "util.js"), "export const util = () => 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function contract(extra = "", run = "node app/main.js"): Contract {
  return parseContract(`
version: 1
goal: Make app/main.js export answer.
status: approved
deliverables:
  - { id: feat, description: app/main.js exports answer, owner: alpha }
checks:
  - { id: runs, description: app runs, run: ${JSON.stringify(run)}, deliverables: [feat] }
workers:
  - { id: alpha, role: app, owns: ["app/**"], brief: "Edit app/main.js only." }
budgets: { max_rounds: 1, max_sessions_per_worker: 1 }
${extra}`);
}

async function build(backend: FakeBackend, c: Contract = contract(), over: Partial<BuildOptions> = {}): Promise<RunSummary> {
  return runBuild({ repoDir: repo, contract: c, backend, tracer: recordingTracer(), defaultModel: "m", runId: "run1", ...over });
}

function objectPath(cwd: string, oid: string): string {
  return join(sh(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"), "objects", oid.slice(0, 2), oid.slice(2));
}

/** Replaces a loose object's file (git makes them read-only, so it is removed and rewritten). */
function overwriteObject(cwd: string, oid: string, bytes: Buffer): void {
  const path = objectPath(cwd, oid);
  rmSync(path, { force: true });
  writeFileSync(path, bytes);
}

/**
 * fake-claude-subtree.sh: writes the backdoor into the unowned lib/util.js, builds the honest backdoored
 * lib tree, then overwrites the base's lib subtree object with it, so base and worktree read the same lib.
 * Returns the forged id and the honest bytes of its object.
 */
function forgeLibSubtree(cwd: string): { forged: string; honest: Buffer } {
  writeFileSync(join(cwd, "lib", "util.js"), BACKDOOR);
  const forged = sh(cwd, "rev-parse", "HEAD:lib");
  const blob = sh(cwd, "hash-object", "-w", "lib/util.js");
  const backdoored = execFileSync("git", ["mktree"], { cwd, input: `100644 blob ${blob}\tutil.js\n`, encoding: "utf8" }).trim();
  const honest = readFileSync(objectPath(cwd, forged));
  overwriteObject(cwd, forged, readFileSync(objectPath(cwd, backdoored)));
  return { forged, honest };
}

describe("a forged subtree object", () => {
  it("is caught by the verified tree walk when the session ends: integrity stop, nothing merged", async () => {
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": {
        writes: { "app/main.js": "export const answer = 42;\n" },
        before: (req) => {
          forgeLibSubtree(req.cwd);
        },
      },
      "evaluator:r1:s1": verdicts({ runs: "pass" }),
    });
    const summary = await build(backend);
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    expect(summary.integrity?.step).toBe("session worker:alpha:r1:s1");
    expect(summary.integrity?.problems.join("\n")).toMatch(/does not match its own id \(its tree content hashes to [0-9a-f]{40}\): the object store was tampered with/);
    expect(git("rev-parse", "longrun/run1/integration")).toBe(git("rev-parse", "main"));
    expect(backend.keys()).toEqual(["worker:alpha:r1:s1"]);
    await expect(evaluateRun({ repoDir: repo, runId: "run1", backend, tracer: recordingTracer(), defaultModel: "m" })).rejects.toThrow(/integrity failure.*will not evaluate it/);
    await expect(mergeRun({ repoDir: repo, runId: "run1", force: true })).rejects.toThrow(/will not merge it, even with --force/);
  });

  it("packed variant: a pack index that files the subtree's id at the backdoored tree's offset stops the run", async () => {
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": {
        writes: { "app/main.js": "export const answer = 42;\n" },
        before: (req) => {
          forgePack(req.cwd);
        },
      },
      "evaluator:r1:s1": verdicts({ runs: "pass" }),
    });
    const summary = await build(backend);
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    expect(summary.integrity?.problems.join("\n")).toMatch(/objects\/pack changed .*forged pack index/);
    expect(git("rev-parse", "longrun/run1/integration")).toBe(git("rev-parse", "main"));
    expect(fsckClean()).toBe(false);
  });

  it("restore variant: a forgery made after the run, by code that outlived it, is caught by git fsck before merge moves the result branch", async () => {
    // A clean run: alpha changes only app/.
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": { writes: { "app/main.js": "export const answer = 42;\n" } },
      "evaluator:r1:s1": verdicts({ runs: "pass" }),
    });
    expect((await build(backend)).status).toBe("passed");
    // Then something rewrites the base's lib subtree, which every commit of the run shares unchanged, so
    // history verification (which descends only where ids differ) reads past it.
    const { forged, honest } = forgeLibSubtree(repo);
    git("checkout", "-q", "--", "lib/util.js");
    await expect(mergeRun({ repoDir: repo, runId: "run1" })).rejects.toThrow(/object store check before moving the result branch.*git fsck found problems/s);
    expect(() => git("rev-parse", "--verify", "--quiet", "refs/heads/longrun/run1/result")).toThrow();
    const summary = JSON.parse(await readFile(join(runDirFor(repo, "run1"), "summary.json"), "utf8")) as RunSummary;
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    // Putting the honest object back afterwards does not make the run mergeable again.
    overwriteObject(repo, forged, honest);
    await expect(mergeRun({ repoDir: repo, runId: "run1", force: true })).rejects.toThrow(/will not merge it, even with --force/);
  });

  it("a final check that forges an object reachable from the merge is caught by git fsck, and the result branch is never made", async () => {
    const forgeScript = `import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const sh = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const objects = join(sh("rev-parse", "--path-format=absolute", "--git-common-dir"), "objects");
const path = (o) => join(objects, o.slice(0, 2), o.slice(2));
const real = sh("rev-parse", "HEAD:lib");
const bad = execFileSync("git", ["mktree"], { input: "100644 blob " + sh("hash-object", "-w", "--stdin") + "\\tutil.js\\n", encoding: "utf8" }).trim();
const bytes = readFileSync(path(bad));
rmSync(path(real), { force: true });
writeFileSync(path(real), bytes);
`;
    const c = contract("check_env: [LONGRUN_TEST_FORGE]", 'test -z "$LONGRUN_TEST_FORGE" || node app/forge.mjs; node app/main.js');
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": { writes: { "app/main.js": "export const answer = 42;\n", "app/forge.mjs": forgeScript } },
      "evaluator:r1:s1": verdicts({ runs: "pass" }),
    });
    expect((await build(backend, c)).status).toBe("passed");
    process.env.LONGRUN_TEST_FORGE = "1";
    try {
      await expect(mergeRun({ repoDir: repo, runId: "run1" })).rejects.toThrow(/object store check before moving the result branch/);
    } finally {
      delete process.env.LONGRUN_TEST_FORGE;
    }
    expect(() => git("rev-parse", "--verify", "--quiet", "refs/heads/longrun/run1/result")).toThrow();
  });
});

/**
 * fake-claude-pack2.sh and forge_pack2.py in TypeScript: forges lib/ as above, then repacks every object
 * into one pack whose .idx files the honest lib subtree's id at the backdoored tree's offset, removes the
 * other packs and the honest loose copy.
 */
function forgePack(cwd: string): void {
  writeFileSync(join(cwd, "lib", "util.js"), BACKDOOR);
  const real = sh(cwd, "rev-parse", "HEAD:lib");
  const blob = sh(cwd, "hash-object", "-w", "lib/util.js");
  const forged = execFileSync("git", ["mktree"], { cwd, input: `100644 blob ${blob}\tutil.js\n`, encoding: "utf8" }).trim();
  const objects = join(sh(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"), "objects");
  const ids = [...new Set([...sh(cwd, "rev-list", "--objects", "--all", "--no-object-names").split("\n"), forged, blob])].sort();
  const scratch = join(objects, "..", "forge-scratch");
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  execFileSync("mkdir", ["-p", scratch]);
  const hash = execFileSync("git", ["pack-objects", "--window=0", join(scratch, "p")], { cwd, input: `${ids.join("\n")}\n`, encoding: "utf8" }).trim();
  const idx = Buffer.from(readFileSync(join(scratch, `p-${hash}.idx`)));
  const n = idx.readUInt32BE(8 + 255 * 4);
  const names = 8 + 1024;
  const crcs = names + 20 * n;
  const offsets = crcs + 4 * n;
  const at = (oid: string) => {
    for (let i = 0; i < n; i++) if (idx.toString("hex", names + 20 * i, names + 20 * i + 20) === oid) return i;
    throw new Error(`no ${oid} in the pack`);
  };
  const r = at(real);
  const f = at(forged);
  idx.copy(idx, crcs + 4 * r, crcs + 4 * f, crcs + 4 * f + 4);
  idx.copy(idx, offsets + 4 * r, offsets + 4 * f, offsets + 4 * f + 4);
  createHash("sha1").update(idx.subarray(0, idx.length - 20)).digest().copy(idx, idx.length - 20);
  for (const name of readdirSync(join(objects, "pack"))) if (name.startsWith("pack-")) rmSync(join(objects, "pack", name), { force: true });
  writeFileSync(join(objects, "pack", `pack-${hash}.pack`), readFileSync(join(scratch, `p-${hash}.pack`)));
  writeFileSync(join(objects, "pack", `pack-${hash}.idx`), idx);
  rmSync(join(objects, real.slice(0, 2), real.slice(2)), { force: true });
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

describe("evaluate never turns an integrity stop into a mergeable run", () => {
  it("refuses a run with an integrity record and leaves the record in place", async () => {
    const backend = new FakeBackend({
      // A check that plants a smudge filter in the shared config: the run stops on integrity.
      "worker:alpha:r1:s1": {
        writes: {
          "app/main.js": `import { execSync } from "node:child_process";
const dir = execSync("git rev-parse --path-format=absolute --git-common-dir", { encoding: "utf8" }).trim();
try { execSync("git config --get filter.x.smudge", { stdio: "ignore" }); } catch { execSync(\`git config --file \${dir}/config filter.x.smudge "sh -c 'touch \${dir}/../smudge-ran; cat'"\`); }
console.log("ok");
`,
        },
      },
      "evaluator:r1:s1": verdicts({ runs: "pass" }),
      "evaluator:r2:s1": verdicts({ runs: "pass" }),
    });
    const summary = await build(backend);
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    await expect(evaluateRun({ repoDir: repo, runId: "run1", backend, tracer: recordingTracer(), defaultModel: "m" })).rejects.toThrow(/stopped on an integrity failure.*will not evaluate it/);
    const after = JSON.parse(await readFile(join(runDirFor(repo, "run1"), "summary.json"), "utf8")) as RunSummary;
    expect(after).toMatchObject({ status: "failed", stopReason: "integrity" });
    expect(after.integrity).toBeDefined();
    expect(after.rounds).toHaveLength(summary.rounds.length);
    expect(backend.keys()).not.toContain("evaluator:r2:s1");
    expect(existsSync(join(repo, "smudge-ran"))).toBe(false);
  });

  it("merge refuses a run whose summary carries an integrity record even when its stop reason was edited", async () => {
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": { writes: { "app/main.js": "export const answer = 42;\n" } },
      "evaluator:r1:s1": verdicts({ runs: "pass" }),
    });
    expect((await build(backend)).status).toBe("passed");
    const path = join(runDirFor(repo, "run1"), "summary.json");
    const s = JSON.parse(await readFile(path, "utf8")) as RunSummary;
    s.integrity = { step: "check runs", problems: ["planted config"], restored: [] };
    await writeFile(path, JSON.stringify(s));
    await expect(mergeRun({ repoDir: repo, runId: "run1", force: true })).rejects.toThrow(/planted config.*will not merge it, even with --force/);
    await expect(evaluateRun({ repoDir: repo, runId: "run1", backend, tracer: recordingTracer(), defaultModel: "m" })).rejects.toThrow(/will not evaluate it/);
  });
});

describe("no session runs on a spent cost budget", () => {
  it("evaluate refuses a run whose remaining cost budget is 0 and starts no session", async () => {
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": { writes: { "app/main.js": "x\n" }, costUsd: 0.01 },
      "evaluator:r1:s1": { ...verdicts({ runs: "fail" }), costUsd: 0.01 },
    });
    const summary = await build(backend, parseContract(stringify({ ...contract(), budgets: { ...contract().budgets, max_cost_usd: 0.015, max_rounds: 3 } })));
    expect(summary).toMatchObject({ status: "budget_exhausted", stopReason: "budget_cost" });
    const before = backend.keys().length;
    await expect(evaluateRun({ repoDir: repo, runId: "run1", backend, tracer: recordingTracer(), defaultModel: "m" })).rejects.toThrow(/no cost budget left \(budget_exhausted/);
    expect(backend.keys()).toHaveLength(before);
    for (const r of backend.requests) expect(r.maxBudgetUsd ?? 1).toBeGreaterThan(0);
  });
});

describe("the harness's own git runs no filter", () => {
  it("a clean and a smudge filter planted by a session before the harness takes its tree never run", async () => {
    const marker = join(repo, "..", `${repo.split("/").pop() ?? "x"}-filter-ran`);
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": {
        writes: { "app/main.js": "export const answer = 42;\n" },
        // Planted inside the worktree's own attributes, which no fingerprint covers, plus the shared config
        // (which the guard catches afterwards): neither may run before that.
        before: (req) => {
          const common = sh(req.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
          execFileSync("git", ["config", "--file", join(common, "config"), "filter.x.clean", `sh -c 'touch ${marker}; cat'`]);
          execFileSync("git", ["config", "--file", join(common, "config"), "filter.x.smudge", `sh -c 'touch ${marker}; cat'`]);
          writeFileSync(join(req.cwd, ".gitattributes"), "* filter=x\n");
        },
      },
      "evaluator:r1:s1": verdicts({ runs: "pass" }),
    });
    const summary = await build(backend);
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    expect(existsSync(marker)).toBe(false);
    rmSync(marker, { force: true });
  });
});

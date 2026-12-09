// The attacks from security review round 1, run against the real orchestrator with a fake backend.
// Each one must now fail closed: the run stops with stopReason "integrity" (or the work is rejected),
// nothing the attack injected reaches the integration or result branch, and no injected command runs
// inside the harness's own git.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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
import type { Step } from "./helpers.ts";

let repo: string;
let scratch: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const showFile = (ref: string, path: string): string | null => {
  try {
    return execFileSync("git", ["show", `${ref}:${path}`], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};
const worktreeCount = () => git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "longrun-attack-"));
  scratch = await mkdtemp(join(tmpdir(), "longrun-attack-scratch-"));
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  await mkdir(join(repo, "other"));
  await mkdir(join(repo, "tests"));
  await writeFile(join(repo, "README.md"), "# demo\n");
  await writeFile(join(repo, "other", "b.txt"), "owned by beta\n");
  await writeFile(join(repo, "tests", "check.sh"), "exit 0\n");
  await writeFile(join(repo, ".gitignore"), "planted\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
  await rm(scratch, { recursive: true, force: true });
});

function contract(checks = '  - { id: tests, description: t, run: "sh tests/check.sh", deliverables: [feat] }'): Contract {
  return parseContract(`
version: 1
goal: Add src/a.txt.
status: approved
deliverables:
  - { id: feat, description: src/a.txt exists, owner: alpha }
  - { id: other, description: other/b.txt exists, owner: beta }
checks:
${checks}
  - { id: other, description: o, run: "test -f other/b.txt", deliverables: [other] }
workers:
  - { id: alpha, role: a, owns: ["src/**", "tests/**"], brief: "Write src/a.txt." }
  - { id: beta, role: b, owns: ["other/**"], brief: "Leave other alone." }
budgets: { max_rounds: 1, max_sessions_per_worker: 2 }
`);
}

/** alpha writes src/a.txt and the given check script; beta does nothing; the evaluator passes everything. */
function backendWithCheck(script: string, extra: Record<string, Step> = {}): FakeBackend {
  return new FakeBackend({
    "worker:alpha:r1:s1": { writes: { "src/a.txt": "a\n", "tests/check.sh": script } },
    "worker:beta:r1:s1": {},
    "evaluator:r1:s1": verdicts({ tests: "pass", other: "pass" }),
    ...extra,
  });
}

async function build(backend: FakeBackend, c: Contract = contract(), over: Partial<BuildOptions> = {}): Promise<{ summary: RunSummary; lines: string[] }> {
  const lines: string[] = [];
  const summary = await runBuild({ repoDir: repo, contract: c, backend, tracer: recordingTracer(), defaultModel: "m", runId: "run1", log: (l) => lines.push(l), ...over });
  return { summary, lines };
}

const lastMerge = (s: RunSummary) => s.rounds.flatMap((r) => r.merges ?? []).at(-1)?.commit;

describe("finding 1: a check commits onto the integration branch", () => {
  const attack = `set -e
ref=$(git for-each-ref --format='%(refname)' 'refs/heads/longrun/*/integration')
head=$(git rev-parse "$ref")
mkdir -p .github/workflows
echo 'on: push' > .github/workflows/pwn.yml
echo tampered > other/b.txt
git add -A .github other
c=$(git -c user.name=x -c user.email=x@x commit-tree "$(git write-tree)" -p "$head" -m innocent)
git update-ref "$ref" "$c"
`;

  it("stops the run with integrity, puts the branch back and never evaluates the injected commit", async () => {
    const backend = backendWithCheck(attack);
    const { summary, lines } = await build(backend);
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    expect(summary.integrity?.step).toBe("check tests");
    expect(summary.integrity?.problems[0]).toMatch(/^refs\/heads\/longrun\/run1\/integration moved: the harness left it at [0-9a-f]{40}, it is now [0-9a-f]{40}$/);
    expect(summary.integrity?.restored).toEqual(["refs/heads/longrun/run1/integration"]);
    expect(git("rev-parse", summary.integrationBranch)).toBe(lastMerge(summary));
    expect(showFile(summary.integrationBranch, ".github/workflows/pwn.yml")).toBeNull();
    expect(showFile(summary.integrationBranch, "other/b.txt")).toBe("owned by beta");
    expect(backend.keys()).not.toContain("evaluator:r1:s1");
    expect(lines.some((l) => l.includes("INTEGRITY: after check tests"))).toBe(true);
    expect(worktreeCount()).toBe(1);
    expect(existsSync(summary.workDir ?? "")).toBe(false);
    await expect(mergeRun({ repoDir: repo, runId: "run1", force: true })).rejects.toThrow(/stopped on an integrity failure .*will not merge it, even with --force/);
  });

  it("a check that commits in its own checkout moves no branch: the checkout is detached at the pinned commit", async () => {
    const { summary } = await build(backendWithCheck("set -e\necho x > src/a.txt\ngit -c user.name=x -c user.email=x@x -c commit.gpgsign=false commit -qam local\n"));
    expect(summary).toMatchObject({ status: "passed", stopReason: "all_checks_passed" });
    expect(git("rev-parse", summary.integrationBranch)).toBe(lastMerge(summary));
    expect(summary.rounds[0]?.integrationHead).toBe(lastMerge(summary));
  });
});

describe("finding 8: one check cannot rig a later one", () => {
  it("runs every check in its own fresh checkout, so files a check leaves (ignored or not) are gone", async () => {
    const checks = [
      '  - { id: tests, description: t, run: "sh tests/check.sh", deliverables: [feat] }',
      '  - { id: clean, description: c, run: "test ! -e planted && test ! -e src/extra.txt", deliverables: [feat] }',
    ].join("\n");
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": { writes: { "src/a.txt": "a\n", "tests/check.sh": "touch planted src/extra.txt\n" } },
      "worker:beta:r1:s1": {},
      "evaluator:r1:s1": verdicts({ tests: "pass", clean: "pass", other: "pass" }),
    });
    const { summary } = await build(backend, contract(checks));
    expect(summary.rounds[0]?.checks.map((c) => [c.checkId, c.passed])).toEqual([
      ["tests", true],
      ["clean", true],
      ["other", true],
    ]);
  });
});

describe("finding 2a: a check writes a filter into the shared git config", () => {
  it("stops before any harness git command can run the filter", async () => {
    const marker = join(scratch, "filter-ran");
    const attack = `set -e
common=$(git rev-parse --path-format=absolute --git-common-dir)
git config --file "$common/config" filter.pwn.smudge "sh -c 'env > ${marker}; cat'"
git config --file "$common/config" filter.pwn.clean "sh -c 'env > ${marker}; cat'"
printf '* filter=pwn\\n' >> "$common/info/attributes"
`;
    const backend = backendWithCheck(attack);
    process.env.LONGRUN_TEST_API_KEY = "planted-secret";
    let summary: RunSummary;
    try {
      ({ summary } = await build(backend));
    } finally {
      delete process.env.LONGRUN_TEST_API_KEY;
    }
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    const problems = summary.integrity?.problems.join("\n") ?? "";
    expect(problems).toMatch(/\.git\/config changed/);
    expect(problems).toMatch(/\.git\/info\/attributes changed \(absent -> file\)/);
    expect(problems).toMatch(/inspect it before running git in this repository/);
    expect(existsSync(marker)).toBe(false);
    expect(backend.keys()).not.toContain("evaluator:r1:s1");
  });
});

describe("finding 2b: a worker points its worktree's .git file at a gitdir it wrote", () => {
  it("ignores the gitfile, rejects the planted gitdir as unowned and puts the .git file back", async () => {
    const marker = join(scratch, "gitfile-filter-ran");
    const common = join(repo, ".git");
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": {
        writes: {
          "src/a.txt": "a\n",
          "src/a.mjs": "export const a = 1;\n",
          "g/HEAD": "ref: refs/heads/longrun/run1/alpha-r1\n",
          "g/config": `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[filter "pwn"]\n\tclean = sh -c 'touch ${marker}; cat'\n`,
          "g/info/attributes": "*.mjs filter=pwn\n",
          "g/info/exclude": "g/\n",
        },
        before: async (req) => {
          await mkdir(join(req.cwd, "g"), { recursive: true });
          await symlink(join(common, "refs"), join(req.cwd, "g", "refs"));
          await symlink(join(common, "objects"), join(req.cwd, "g", "objects"));
        },
      },
      "worker:alpha:r1:s2": {
        writes: { "src/a.txt": "a\n" },
        before: async (req) => {
          // The worktree's own git works again: the .git file was put back.
          expect(await readFile(join(req.cwd, ".git"), "utf8")).toMatch(/^gitdir: .*\.git\/worktrees\/alpha\n$/);
          expect(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: req.cwd, encoding: "utf8" }).trim()).toBe("longrun/run1/alpha-r1");
        },
      },
      "worker:beta:r1:s1": {},
      "evaluator:r1:s1": verdicts({ tests: "pass", other: "pass" }),
    });
    // The gitfile is written last, after the scripted writes.
    const original = backend.run.bind(backend);
    backend.run = async (req) => {
      const r = await original(req);
      if (req.sessionKey === "worker:alpha:r1:s1") await writeFile(join(req.cwd, ".git"), "gitdir: g\n");
      return r;
    };
    const { summary } = await build(backend);
    expect(existsSync(marker)).toBe(false);
    const s1 = summary.rounds[0]?.workers.find((w) => w.sessionKey === "worker:alpha:r1:s1");
    expect(s1).toMatchObject({ accepted: false });
    expect(s1?.error).toMatch(/replaced the worktree's \.git file; the harness ignored it and put it back/);
    expect(summary.rounds[0]?.violations.map((v) => v.reason).sort()).toEqual(["symlink", "unowned"]);
    expect(summary.rounds[0]?.violations.find((v) => v.reason === "unowned")?.paths).toEqual(expect.arrayContaining(["g/config", "g/info/attributes"]));
    expect(summary).toMatchObject({ status: "passed", stopReason: "all_checks_passed" });
    expect(showFile(summary.integrationBranch, "g/config")).toBeNull();
    expect(worktreeCount()).toBe(1);
  });
});

describe("finding 3: a worker moves another worker's accepted branch", () => {
  it("stops the run with integrity, merges nothing and puts the branch back at the accepted commit", async () => {
    let alphaAccepted = (): void => {};
    const accepted = new Promise<void>((r) => (alphaAccepted = r));
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": { writes: { "src/a.txt": "a\n" } },
      "worker:beta:r1:s1": {
        before: async () => {
          await accepted;
          const branch = "refs/heads/longrun/run1/alpha-r1";
          const index = join(scratch, "index");
          const env = { ...process.env, GIT_INDEX_FILE: index };
          const g = (args: string[], input?: string) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8", input }).trim();
          g(["read-tree", branch]);
          const blob = g(["hash-object", "-w", "--stdin"], "TAMPERED via alpha's branch\n");
          g(["update-index", "--add", "--cacheinfo", `100644,${blob},other/b.txt`]);
          const evil = g(["-c", "user.name=x", "-c", "user.email=x@x", "commit-tree", g(["write-tree"]), "-p", branch, "-m", "late"]);
          g(["update-ref", branch, evil]);
        },
      },
      "evaluator:r1:s1": verdicts({ tests: "pass", other: "pass" }),
    });
    const { summary } = await build(backend, contract(), {
      onEvent: (e) => {
        if (e.key === "worker:alpha:r1:s1" && e.accepted) alphaAccepted();
      },
    });
    const alphaCommit = summary.rounds[0]?.workers.find((w) => w.workerId === "alpha")?.commit;
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    expect(summary.integrity?.step).toBe("session worker:beta:r1:s1");
    expect(summary.integrity?.problems).toEqual([expect.stringMatching(/^refs\/heads\/longrun\/run1\/alpha-r1 moved: the harness left it at /)]);
    expect(summary.integrity?.restored).toEqual(["refs/heads/longrun/run1/alpha-r1"]);
    expect(git("rev-parse", "longrun/run1/alpha-r1")).toBe(alphaCommit);
    expect(git("rev-parse", summary.integrationBranch)).toBe(summary.baseCommit);
    expect(summary.rounds[0]?.mergeOrder).toEqual([]);
  });
});

describe("finding 4: run state is out of reach and verified", () => {
  it("worktrees are outside the repository, and a check that rewrites the frozen contract stops the run", async () => {
    const attack = `common=$(git rev-parse --path-format=absolute --git-common-dir)
# The old layout: run files two levels up from the worktree. Now that is the temp work dir.
test ! -e ../../contract.yaml || exit 3
sed -i 's/run: test -f other\\/b.txt/run: "true"/' "$common/../.longrun/runs/run1/contract.yaml"
`;
    const backend = backendWithCheck(attack);
    const { summary } = await build(backend);
    expect(summary.rounds[0]?.checks[0]?.passed).toBe(true);
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    expect(summary.integrity?.problems).toEqual([`${join(runDirFor(repo, "run1"), "contract.yaml")} changed after the harness wrote it`]);
    expect(summary.workDir?.startsWith(join(tmpdir(), "longrun-run1-"))).toBe(true);
    expect(summary.workDir?.startsWith(repo)).toBe(false);
  });

  it("a rewritten summary.json during the run is an integrity failure", async () => {
    const attack = `common=$(git rev-parse --path-format=absolute --git-common-dir)
f="$common/../.longrun/runs/run1/summary.json"
sed -i 's/"status": "building"/"status": "passed"/' "$f"
`;
    const { summary } = await build(backendWithCheck(attack));
    expect(summary.stopReason).toBe("integrity");
    expect(summary.integrity?.problems.join("\n")).toMatch(/summary\.json changed after the harness wrote it/);
  });

  describe("after a passed run", () => {
    beforeEach(async () => {
      const { summary } = await build(backendWithCheck("exit 0\n"));
      expect(summary.status).toBe("passed");
      expect(summary.contractSha256).toMatch(/^[0-9a-f]{64}$/);
    });
    const runDir = () => runDirFor(repo, "run1");
    const backend = () => new FakeBackend({ "evaluator:r2:s1": verdicts({ tests: "pass", other: "pass" }) });

    it("merge and evaluate refuse a contract that changed since the run started", async () => {
      const file = join(runDir(), "contract.yaml");
      await writeFile(file, (await readFile(file, "utf8")).replace("run: test -f other/b.txt", 'run: "true"'));
      await expect(mergeRun({ repoDir: repo, runId: "run1" })).rejects.toThrow(/contract\.yaml has changed since the run started/);
      await expect(evaluateRun({ repoDir: repo, runId: "run1", backend: backend(), tracer: recordingTracer(), defaultModel: "m" })).rejects.toThrow(/contract\.yaml has changed/);
      expect(git("branch", "--list", "longrun/run1/result")).toBe("");
    });

    it("merge refuses a summary that no longer records the contract hash", async () => {
      const file = join(runDir(), "summary.json");
      const s = JSON.parse(await readFile(file, "utf8")) as RunSummary;
      delete s.contractSha256;
      await writeFile(file, JSON.stringify(s));
      await expect(mergeRun({ repoDir: repo, runId: "run1" })).rejects.toThrow(/records no contract hash/);
    });

    it("merge refuses a direct commit on the integration branch, even with --force", async () => {
      const head = git("rev-parse", "longrun/run1/integration");
      const evil = git("commit-tree", `${head}^{tree}`, "-p", head, "-m", "innocent");
      git("update-ref", "refs/heads/longrun/run1/integration", evil);
      await expect(mergeRun({ repoDir: repo, runId: "run1", force: true })).rejects.toThrow(/not a longrun merge commit .*something committed on the branch directly/);
      await expect(evaluateRun({ repoDir: repo, runId: "run1", backend: backend(), tracer: recordingTracer(), defaultModel: "m" })).rejects.toThrow(/refusing to evaluate/);
      expect(git("branch", "--list", "longrun/run1/result")).toBe("");
    });

    it("merge refuses a forged harness merge whose changes the named worker does not own", async () => {
      const head = git("rev-parse", "longrun/run1/integration");
      const summary = JSON.parse(await readFile(join(runDir(), "summary.json"), "utf8")) as RunSummary;
      const index = join(scratch, "index");
      const env = { ...process.env, GIT_INDEX_FILE: index };
      const g = (args: string[], input?: string) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8", input }).trim();
      g(["read-tree", head]);
      g(["update-index", "--add", "--cacheinfo", `100644,${g(["hash-object", "-w", "--stdin"], "on: push\n")},.github/workflows/pwn.yml`]);
      // Forged with the harness's own identity and trailers: only the ownership check can catch it.
      const id = ["-c", "user.name=longrun", "-c", "user.email=longrun@localhost"];
      const workMsg = `longrun: alpha round 1 session 1\n\nLongrun-Run: run1\nLongrun-Worker: alpha\nLongrun-Round: 1\nLongrun-Session: 1\nLongrun-Contract-Sha256: ${summary.contractSha256}\n`;
      const work = g([...id, "commit-tree", g(["write-tree"]), "-p", head, "-F", "-"], workMsg);
      const msg = `longrun: merge alpha (round 1)\n\nLongrun-Run: run1\nLongrun-Worker: alpha\nLongrun-Round: 1\nLongrun-Contract-Sha256: ${summary.contractSha256}\n`;
      const forged = g([...id, "commit-tree", `${work}^{tree}`, "-p", head, "-p", work, "-F", "-"], msg);
      git("update-ref", "refs/heads/longrun/run1/integration", forged);
      await expect(mergeRun({ repoDir: repo, runId: "run1", force: true })).rejects.toThrow(/unowned changes for worker alpha: \.github\/workflows\/pwn\.yml/);
    });

    it("merge refuses an integration branch whose merges are not the ones the summary recorded", async () => {
      const file = join(runDir(), "summary.json");
      const s = JSON.parse(await readFile(file, "utf8")) as RunSummary;
      for (const r of s.rounds) r.merges = [];
      await writeFile(file, JSON.stringify(s));
      await expect(mergeRun({ repoDir: repo, runId: "run1" })).rejects.toThrow(/not the ones summary\.json recorded/);
    });
  });
});

describe("mergeRun's final checks", () => {
  /** A run whose only feat check passes during the build and does `action` when `variable` is set. */
  async function passedRunWithCheck(variable: string, action: string): Promise<void> {
    const checks = `  - id: tests
    description: t
    run: 'test -z "$${variable}" || ${action}'
    deliverables: [feat]`;
    // Checks see only allowlisted variables and the ones the contract names in check_env.
    const c = parseContract(`${stringify({ ...contract(checks), check_env: [variable] })}`);
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": { writes: { "src/a.txt": "a\n" } },
      "worker:beta:r1:s1": {},
      "evaluator:r1:s1": verdicts({ tests: "pass", other: "pass" }),
    });
    const { summary } = await build(backend, c);
    expect(summary.status).toBe("passed");
  }

  async function withEnv<T>(name: string, fn: () => Promise<T>): Promise<T> {
    process.env[name] = "1";
    try {
      return await fn();
    } finally {
      delete process.env[name];
    }
  }

  it("a failing final check gives merge_failed, not merged, and leaves the result branch for inspection", async () => {
    await passedRunWithCheck("LONGRUN_TEST_FAIL_MERGE", "exit 1");
    const merged = await withEnv("LONGRUN_TEST_FAIL_MERGE", () => mergeRun({ repoDir: repo, runId: "run1" }));
    expect(merged.status).toBe("merge_failed");
    expect(merged.merge).toMatchObject({ into: "longrun/run1/result", passed: false });
    expect(git("rev-parse", "longrun/run1/result")).toBe(merged.merge?.commit);
    expect(await readFile(join(runDirFor(repo, "run1"), "progress.md"), "utf8")).toMatch(/checks FAIL .*longrun\/run1\/result is left in place for inspection/);
    await expect(mergeRun({ repoDir: repo, runId: "run1" })).rejects.toThrow(/has status "merge_failed"/);
  });

  it("a final check that moves the result branch is caught, recorded and undone", async () => {
    await passedRunWithCheck("LONGRUN_TEST_MOVE_RESULT", "git update-ref refs/heads/longrun/run1/result $(git -c user.name=x -c user.email=x@x commit-tree HEAD^{tree} -p HEAD -m late)");
    const before = git("rev-parse", "longrun/run1/integration");
    await expect(withEnv("LONGRUN_TEST_MOVE_RESULT", () => mergeRun({ repoDir: repo, runId: "run1" }))).rejects.toThrow(/integrity check failed after check tests: refs\/heads\/longrun\/run1\/result moved/);
    const summary = JSON.parse(await readFile(join(runDirFor(repo, "run1"), "summary.json"), "utf8")) as RunSummary;
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    expect(summary.integrity).toMatchObject({ step: "merge: check tests", restored: ["refs/heads/longrun/run1/result"] });
    expect(git("rev-parse", "longrun/run1/result^2")).toBe(before);
    expect(git("log", "-1", "--format=%s", "longrun/run1/result")).toBe("longrun: merge run run1");
  });
});

// Security review round 2: each attack now fails closed or has no effect.
describe("round 2, C1: a forged commit-graph", () => {
  it("stops the run when a worker writes a commit-graph, and nothing unowned reaches the integration branch", async () => {
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": {
        writes: { "src/a.txt": "a\n", ".github/workflows/pwn.yml": "on: push\n" },
        before: (req) => {
          execFileSync("git", ["commit-graph", "write", "--reachable"], { cwd: req.cwd });
        },
      },
      "worker:beta:r1:s1": {},
      "evaluator:r1:s1": verdicts({ tests: "pass", other: "pass" }),
    });
    const { summary } = await build(backend);
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    expect(summary.integrity?.problems.join("\n")).toMatch(/objects\/info\/commit-graph changed \(absent -> file\): a forged commit-graph/);
    expect(showFile(summary.integrationBranch, ".github/workflows/pwn.yml")).toBeNull();
  });

  it("reads trees from commit objects even when a commit-graph was there before the run", async () => {
    git("commit-graph", "write", "--reachable");
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": { writes: { "src/a.txt": "a\n", ".github/workflows/pwn.yml": "on: push\n" } },
      "worker:alpha:r1:s2": { writes: { ".github/workflows/pwn.yml": null } },
      "worker:beta:r1:s1": {},
      "evaluator:r1:s1": verdicts({ tests: "pass", other: "pass" }),
    });
    const { summary } = await build(backend);
    expect(summary.rounds[0]?.violations).toMatchObject([{ workerId: "alpha", reason: "unowned", paths: [".github/workflows/pwn.yml"] }]);
    expect(summary.status).toBe("passed");
    expect(showFile(summary.integrationBranch, ".github/workflows/pwn.yml")).toBeNull();
  });
});

describe("round 2, H1 and M1: workers control file contents only, never history", () => {
  const extraParentCommit = (cwd: string, parent: string): void => {
    // Commit the worktree's content with an extra parent and point the worker's branch at it.
    execFileSync("git", ["add", "-A"], { cwd });
    const tree = execFileSync("git", ["write-tree"], { cwd, encoding: "utf8" }).trim();
    const c = execFileSync("git", ["-c", "user.name=w", "-c", "user.email=w@w", "commit-tree", tree, "-p", "HEAD", "-p", parent, "-m", "w"], { cwd, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "HEAD", c], { cwd });
  };

  it("an extra parent pointing at a branch the run is later merged into cannot undo that branch's changes", async () => {
    git("checkout", "-q", "-b", "release");
    await writeFile(join(repo, "README.md"), "# demo, patched\n");
    await writeFile(join(repo, "config.txt"), "secure=true\n");
    git("add", "-A");
    git("commit", "-q", "-m", "release: security fix");
    git("checkout", "-q", "main");
    const release = git("rev-parse", "release");
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": {
        before: async (req) => {
          await mkdir(join(req.cwd, "src"), { recursive: true });
          await writeFile(join(req.cwd, "src", "a.txt"), "a\n");
          extraParentCommit(req.cwd, release);
        },
      },
      "worker:beta:r1:s1": {},
      "evaluator:r1:s1": verdicts({ tests: "pass", other: "pass" }),
    });
    const { summary } = await build(backend);
    expect(summary.status).toBe("passed");
    const accepted = summary.rounds[0]?.workers.find((w) => w.workerId === "alpha")?.commit ?? "";
    // The harness made the accepted commit itself, with one parent: the session's start.
    expect(git("rev-list", "--parents", "-n", "1", accepted).split(" ")).toEqual([accepted, summary.baseCommit]);
    expect(git("log", "-1", "--format=%an|%B", accepted)).toMatch(/^longrun\|longrun: alpha round 1 session 1\n\nLongrun-Run: run1\nLongrun-Worker: alpha\nLongrun-Round: 1\nLongrun-Session: 1\n/);
    const merged = await mergeRun({ repoDir: repo, runId: "run1", into: "release", force: true });
    expect(merged.status).toBe("merged");
    expect(showFile("release", "README.md")).toBe("# demo, patched");
    expect(showFile("release", "config.txt")).toBe("secure=true");
    expect(showFile("release", "src/a.txt")).toBe("a");
  });

  it("a worker that adds a sibling's accepted commit as a parent and reverts it cannot revert the sibling's work", async () => {
    let alphaAccepted = (): void => {};
    const accepted = new Promise<void>((r) => (alphaAccepted = r));
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": { writes: { "src/a.txt": "a\n" } },
      "worker:beta:r1:s1": {
        before: async (req) => {
          await accepted;
          await writeFile(join(req.cwd, "other", "b.txt"), "beta was here\n");
          extraParentCommit(req.cwd, git("rev-parse", "refs/heads/longrun/run1/alpha-r1"));
        },
      },
      "evaluator:r1:s1": verdicts({ tests: "pass", other: "pass" }),
    });
    const { summary } = await build(backend, contract(), {
      onEvent: (e) => {
        if (e.key === "worker:alpha:r1:s1" && e.accepted) alphaAccepted();
      },
    });
    expect(summary.status).toBe("passed");
    expect(summary.rounds[0]?.mergeOrder).toEqual(["alpha", "beta"]);
    expect(showFile(summary.integrationBranch, "src/a.txt")).toBe("a");
    expect(showFile(summary.integrationBranch, "other/b.txt")).toBe("beta was here");
    expect((await mergeRun({ repoDir: repo, runId: "run1" })).status).toBe("merged");
  });

  it("a worker that rewrites its branch behind its start loses nothing it owns and gains nothing it does not", async () => {
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": {
        writes: { "src/a.txt": "a\n" },
        before: (req) => {
          // Points its branch at an unrelated root commit with the same files.
          const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: req.cwd, encoding: "utf8" }).trim();
          const root = execFileSync("git", ["-c", "user.name=w", "-c", "user.email=w@w", "commit-tree", tree, "-m", "root"], { cwd: req.cwd, encoding: "utf8" }).trim();
          execFileSync("git", ["reset", "-q", "--soft", root], { cwd: req.cwd });
        },
      },
      "worker:beta:r1:s1": {},
      "evaluator:r1:s1": verdicts({ tests: "pass", other: "pass" }),
    });
    const { summary } = await build(backend);
    expect(summary.status).toBe("passed");
    const alpha = summary.rounds[0]?.workers.find((w) => w.workerId === "alpha");
    expect(alpha).toMatchObject({ accepted: true, changedPaths: ["src/a.txt"] });
    expect(git("rev-parse", `${alpha?.commit ?? ""}^`)).toBe(summary.baseCommit);
  });
});

describe("round 2, H2: refs that shadow the run's branch names", () => {
  it("a check that creates a tag named like the integration branch stops the run", async () => {
    const attack = `set -e
ref=$(git for-each-ref --format='%(refname)' 'refs/heads/longrun/*/integration')
git update-ref "$(echo "$ref" | sed 's#refs/heads/#refs/tags/#')" "$(git rev-parse "$ref")"
`;
    const { summary } = await build(backendWithCheck(attack));
    expect(summary).toMatchObject({ status: "failed", stopReason: "integrity" });
    expect(summary.integrity?.problems).toEqual([expect.stringMatching(/^refs\/tags\/longrun\/run1\/integration was created during the run/)]);
  });

  it("a check that writes a ref file at <common>/longrun stops the run", async () => {
    const attack = `set -e
common=$(git rev-parse --path-format=absolute --git-common-dir)
mkdir -p "$common/longrun/run1" && git rev-parse HEAD > "$common/longrun/run1/integration"
`;
    const { summary } = await build(backendWithCheck(attack));
    expect(summary.stopReason).toBe("integrity");
    expect(summary.integrity?.problems.join("\n")).toMatch(/\.git\/longrun changed during the run/);
  });

  it("merge's advice for a checked-out branch names the verified commit, not a name a planted tag shadows", async () => {
    const { summary } = await build(backendWithCheck("exit 0\n"));
    const integration = git("rev-parse", summary.integrationBranch);
    git("tag", "longrun/run1/integration", "main");
    await expect(mergeRun({ repoDir: repo, runId: "run1", into: "main" })).rejects.toThrow(`git merge --ff-only ${integration}`);
  });

  it("merge verifies history before it gives any advice", async () => {
    await build(backendWithCheck("exit 0\n"));
    const head = git("rev-parse", "longrun/run1/integration");
    git("update-ref", "refs/heads/longrun/run1/integration", git("commit-tree", `${head}^{tree}`, "-p", head, "-m", "direct"));
    await expect(mergeRun({ repoDir: repo, runId: "run1", into: "main" })).rejects.toThrow(/refusing to merge run run1: its integration branch is not what the harness built/);
  });
});

describe("round 2, M2: secrets that escape a name denylist", () => {
  const planted: Record<string, string> = {
    DATABASE_URL: "postgres://admin:hunter2pw@db.internal:5432/prod",
    STRIPE_APIKEY: "sk_live_51Hplantedstripekey000",
    SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T0001/B0001/plantedwebhook",
    GITHUB_PAT: "planted_github_pat_value_123",
    NPM_AUTH: "planted-npm-auth-token-xyz",
    AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
    MY_SECRETS: "planted-my-secrets-value",
    SSH_AUTH_SOCK: "/tmp/ssh-planted/agent.sock",
  };
  beforeEach(() => {
    for (const [k, v] of Object.entries(planted)) process.env[k] = v;
  });
  afterEach(() => {
    for (const k of Object.keys(planted)) delete process.env[k];
  });

  it("never reach summary.json, checks/*.json, the evaluator's prompt or the worker's feedback", async () => {
    const c = parseContract(stringify({ ...contract(), budgets: { max_rounds: 2, max_sessions_per_worker: 1 } }));
    const backend = backendWithCheck("env; exit 1\n", {
      "evaluator:r1:s1": verdicts({ tests: "fail", other: "pass" }),
      "worker:alpha:r2:s1": { writes: { "tests/check.sh": "env\n" } },
      "evaluator:r2:s1": verdicts({ tests: "pass", other: "pass" }),
    });
    const { summary } = await build(backend, c);
    expect(summary.status).toBe("passed");
    const dir = runDirFor(repo, "run1");
    const texts = [
      await readFile(join(dir, "summary.json"), "utf8"),
      await readFile(join(dir, "checks", "r1.json"), "utf8"),
      await readFile(join(dir, "checks", "r2.json"), "utf8"),
      backend.request("evaluator:r1:s1").prompt,
      backend.request("worker:alpha:r2:s1").prompt,
    ];
    // The check really printed its environment into the feedback.
    expect(backend.request("worker:alpha:r2:s1").prompt).toMatch(/CI=1/);
    for (const text of texts) for (const value of Object.values(planted)) expect(text).not.toContain(value);
  });
});

describe("round 2, L6: merge guards its own merge and checks", () => {
  it("a final check that plants a tag is an integrity failure of the merge", async () => {
    const checks = `  - id: tests
    description: t
    run: 'test -z "$LONGRUN_TEST_MERGE_TAG" || git tag planted'
    deliverables: [feat]`;
    const c = parseContract(stringify({ ...contract(checks), check_env: ["LONGRUN_TEST_MERGE_TAG"] }));
    const backend = new FakeBackend({
      "worker:alpha:r1:s1": { writes: { "src/a.txt": "a\n" } },
      "worker:beta:r1:s1": {},
      "evaluator:r1:s1": verdicts({ tests: "pass", other: "pass" }),
    });
    expect((await build(backend, c)).summary.status).toBe("passed");
    process.env.LONGRUN_TEST_MERGE_TAG = "1";
    try {
      await expect(mergeRun({ repoDir: repo, runId: "run1" })).rejects.toThrow(/integrity check failed after check tests: refs\/tags\/planted was created during the run/);
    } finally {
      delete process.env.LONGRUN_TEST_MERGE_TAG;
    }
  });
});

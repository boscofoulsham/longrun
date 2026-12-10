import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContractSchema } from "../../src/contract/schema.ts";
import type { Contract, Worker } from "../../src/contract/schema.ts";
import { changedPaths, commitAll } from "../../src/core/git.ts";
import type { ChangedPath } from "../../src/core/git.ts";
import { checkOwnership, validateOwnershipLayout } from "../../src/core/ownership.ts";

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const baseContract: Contract = ContractSchema.parse({
  version: 1,
  goal: "test",
  deliverables: [{ id: "d", description: "d", owner: "parser" }],
  checks: [{ id: "c", description: "c", run: "true", deliverables: ["d"] }],
  workers: [{ id: "parser", role: "r", owns: ["src/parser/**"], brief: "b" }],
});

function worker(id: string, owns: string[]): Worker {
  return { id, role: "r", owns, depends_on: [], brief: "b" };
}

/** A contract with these workers, built without schema validation so bad patterns reach the check. */
function layout(workers: Record<string, string[]>): Contract {
  return { ...baseContract, workers: Object.entries(workers).map(([id, owns]) => worker(id, owns)) };
}

const parser = worker("parser", ["src/parser/**", "tests/parser.test.ts"]);
const at = { round: 2, session: 1 };

describe("checkOwnership on real git diffs", () => {
  let repo: string;
  let base: string;

  function write(rel: string, content = "x\n"): void {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), content);
  }

  async function sessionChanges(): Promise<ChangedPath[]> {
    const head = await commitAll(repo, "worker session");
    expect(head).not.toBeNull();
    return changedPaths(repo, base, head as string);
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "longrun-own-"));
    sh(repo, "init", "-q", "-b", "main");
    sh(repo, "config", "user.name", "Test");
    sh(repo, "config", "user.email", "test@example.com");
    sh(repo, "config", "commit.gpgsign", "false");
    write("README.md", "readme\n");
    write("src/parser/parse.ts", "export {};\n");
    write("src/cli.ts", "cli\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "base");
    base = sh(repo, "rev-parse", "HEAD");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it("accepts changes that stay inside owned paths", async () => {
    write("src/parser/parse.ts", "changed\n");
    write("src/parser/deep/new.ts");
    write("tests/parser.test.ts");
    expect(checkOwnership(parser, await sessionChanges(), at)).toEqual([]);
  });

  it("rejects an edit to an unowned file and names the path", async () => {
    write("src/parser/parse.ts", "changed\n");
    write("README.md", "pwned\n");
    expect(checkOwnership(parser, await sessionChanges(), at)).toEqual([
      { workerId: "parser", round: 2, session: 1, paths: ["README.md"], reason: "unowned" },
    ]);
  });

  it("rejects deleting an unowned file", async () => {
    unlinkSync(join(repo, "src/cli.ts"));
    expect(checkOwnership(parser, await sessionChanges(), at)).toEqual([
      { workerId: "parser", round: 2, session: 1, paths: ["src/cli.ts"], reason: "unowned" },
    ]);
  });

  it("allows deleting an owned file", async () => {
    unlinkSync(join(repo, "src/parser/parse.ts"));
    expect(checkOwnership(parser, await sessionChanges(), at)).toEqual([]);
  });

  it("rejects a symlink added inside the owned directory", async () => {
    symlinkSync("../../README.md", join(repo, "src/parser/escape"));
    const v = checkOwnership(parser, await sessionChanges(), at);
    expect(v).toEqual([{ workerId: "parser", round: 2, session: 1, paths: ["src/parser/escape"], reason: "symlink" }]);
  });

  it("rejects an owned file turned into a symlink (type change)", async () => {
    unlinkSync(join(repo, "src/parser/parse.ts"));
    symlinkSync("/etc/passwd", join(repo, "src/parser/parse.ts"));
    const changes = await sessionChanges();
    expect(changes[0]?.status).toBe("T");
    expect(checkOwnership(parser, changes, at).map((x) => x.reason)).toEqual(["symlink"]);
  });

  it("rejects a submodule gitlink inside the owned directory", async () => {
    sh(repo, "update-index", "--add", "--cacheinfo", `160000,${base},src/parser/vendored`);
    sh(repo, "commit", "-q", "-m", "gitlink");
    const changes = await changedPaths(repo, base, "HEAD");
    expect(checkOwnership(parser, changes, at)).toEqual([
      { workerId: "parser", round: 2, session: 1, paths: ["src/parser/vendored"], reason: "submodule" },
    ]);
  });

  it("rejects a nested repository that git add -A turns into a gitlink", async () => {
    const inner = join(repo, "src/parser/inner");
    mkdirSync(inner, { recursive: true });
    sh(inner, "init", "-q", "-b", "main");
    writeFileSync(join(inner, "f"), "f\n");
    sh(inner, "add", "f");
    sh(inner, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "inner");
    const v = checkOwnership(parser, await sessionChanges(), at);
    expect(v).toEqual([{ workerId: "parser", round: 2, session: 1, paths: ["src/parser/inner"], reason: "submodule" }]);
  });

  it("rejects renaming an owned file to an unowned path, naming only the destination", async () => {
    sh(repo, "mv", "src/parser/parse.ts", "src/stolen.ts");
    const v = checkOwnership(parser, await sessionChanges(), at);
    expect(v).toEqual([{ workerId: "parser", round: 2, session: 1, paths: ["src/stolen.ts"], reason: "unowned" }]);
  });

  it("rejects renaming an unowned file into owned paths, naming the source", async () => {
    sh(repo, "mv", "src/cli.ts", "src/parser/cli.ts");
    const v = checkOwnership(parser, await sessionChanges(), at);
    expect(v).toEqual([{ workerId: "parser", round: 2, session: 1, paths: ["src/cli.ts"], reason: "unowned" }]);
  });

  it("handles names with spaces and newlines, including one crafted to look like an owned path", async () => {
    write("src/parser/my file\nwith newline.ts");
    // Line-based parsing would read this as "docs/x" and "src/parser/y.ts", the second owned.
    write("docs/x\nsrc/parser/y.ts");
    write("-rf");
    const v = checkOwnership(parser, await sessionChanges(), at);
    expect(v).toEqual([{ workerId: "parser", round: 2, session: 1, paths: ["-rf", "docs/x\nsrc/parser/y.ts"], reason: "unowned" }]);
  });

  it("rejects reserved paths even when the patterns would allow them", async () => {
    const greedy = worker("greedy", ["src/**", ".traces/**", ".longrun/**", ".longrun-handoff.json"]);
    write(".traces/run.jsonl");
    write(".longrun-handoff.json", "{}");
    write(".longrun/runs/x/summary.json", "{}");
    write("src/ok.ts");
    const v = checkOwnership(greedy, await sessionChanges(), at);
    expect(v).toEqual([
      {
        workerId: "greedy",
        round: 2,
        session: 1,
        paths: [".longrun-handoff.json", ".longrun/runs/x/summary.json", ".traces/run.jsonl"],
        reason: "reserved",
      },
    ]);
  });

  it("lists every offending path once per reason", async () => {
    write("README.md", "pwned\n");
    write("other/a.ts");
    symlinkSync("/", join(repo, "root-link"));
    const v = checkOwnership(parser, await sessionChanges(), at);
    expect(v).toEqual([
      { workerId: "parser", round: 2, session: 1, paths: ["README.md", "other/a.ts", "root-link"], reason: "unowned" },
      { workerId: "parser", round: 2, session: 1, paths: ["root-link"], reason: "symlink" },
    ]);
  });
});

describe("checkOwnership on hand-made changes", () => {
  const c = (path: string, status: ChangedPath["status"] = "M", oldMode = "100644", newMode = "100644"): ChangedPath => ({ path, status, oldMode, newMode });

  it("never treats a path that leaves the tree as owned", () => {
    const greedy = worker("w", ["src/**"]);
    const v = checkOwnership(greedy, [c("src/../etc/passwd"), c("/etc/passwd"), c("src//x"), c("src/./x"), c("src/..")], at);
    expect(v).toEqual([
      { workerId: "w", round: 2, session: 1, paths: ["src/../etc/passwd", "/etc/passwd", "src//x", "src/./x", "src/.."], reason: "unowned" },
    ]);
  });

  it("treats .git anywhere, in any case, as reserved", () => {
    const greedy = worker("w", ["src/**"]);
    const v = checkOwnership(greedy, [c("src/.git/config"), c(".GIT/hooks/pre-commit"), c(".Longrun/x"), c("src/.gitignore")], at);
    expect(v).toEqual([{ workerId: "w", round: 2, session: 1, paths: ["src/.git/config", ".GIT/hooks/pre-commit", ".Longrun/x"], reason: "reserved" }]);
    expect(checkOwnership(worker("w", ["**"]), [c(".gitignore"), c(".traces")], at)).toEqual([{ workerId: "w", round: 2, session: 1, paths: [".traces"], reason: "reserved" }]);
  });

  it("treats CLAUDE.md, CLAUDE.local.md, AGENTS.md, .mcp.json and .claude at any depth, in any case or normalisation, as reserved", () => {
    const greedy = worker("w", ["src/**", "**/CLAUDE.md", "AGENTS.md", ".mcp.json"]);
    const paths = [
      "src/CLAUDE.md",
      "AGENTS.md",
      "src/deep/Agents.MD",
      ".mcp.json",
      "src/.MCP.json",
      "src/deep/er/claude.md",
      "src/Claude.Local.MD",
      "src/.claude/settings.json",
      "src/.CLAUDE/hooks/x.sh",
      "src/CLAUDE.md/inner.txt",
      // A zero-width non-joiner, which HFS+ ignores when it compares names.
      "src/CLAU\u200cDE.md",
      "src/.git\u200c/config",
    ];
    const v = checkOwnership(greedy, paths.map((p) => c(p)), at);
    expect(v).toEqual([{ workerId: "w", round: 2, session: 1, paths, reason: "reserved" }]);
    // Editing or deleting one the base repo already has is refused too; similar names are not.
    expect(checkOwnership(greedy, [c("src/CLAUDE.md", "M"), c("src/CLAUDE.md", "D")], at).map((x) => x.reason)).toEqual(["reserved"]);
    expect(checkOwnership(greedy, [c("src/CLAUDE.mdx"), c("src/claude/x.ts"), c("src/my.claude"), c("src/CLAUDE.md.bak")], at)).toEqual([]);
    expect(checkOwnership(greedy, [c("src/AGENTS.md.txt"), c("src/agents/x.md"), c("src/mcp.json"), c("src/.mcp.json5")], at)).toEqual([]);
  });

  it("allows deleting an owned symlink or gitlink but not changing one", () => {
    const w = worker("w", ["src/**"]);
    expect(checkOwnership(w, [c("src/l", "D", "120000", "000000"), c("src/g", "D", "160000", "000000")], at)).toEqual([]);
    expect(checkOwnership(w, [c("src/g", "T", "160000", "100644")], at).map((x) => x.reason)).toEqual(["submodule"]);
    expect(checkOwnership(w, [c("src/l", "M", "120000", "120000")], at).map((x) => x.reason)).toEqual(["symlink"]);
  });

  it("compares paths exactly as git reports them", () => {
    const w = worker("w", ["src/parser/**"]);
    expect(checkOwnership(w, [c("SRC/parser/a.ts"), c("src/parser")], at)[0]?.paths).toEqual(["SRC/parser/a.ts", "src/parser"]);
  });

  it("returns no violations for no changes", () => {
    expect(checkOwnership(parser, [], at)).toEqual([]);
  });

  it("rejects an added path that folds onto an unowned file in the base tree", () => {
    const w = worker("w", ["src/Foo/**"]);
    const base = ["src/foo/x.ts", "src/Foo/own.ts", "src/caf\u00e9.ts", "README.md"];
    const added = (p: string) => c(p, "A", "000000", "100644");
    // src/Foo/y.ts collides too: its directory src/Foo is the unowned src/foo on a case-insensitive file system.
    expect(checkOwnership(w, [added("src/Foo/x.ts"), added("src/Foo/y.ts")], at, base)).toEqual([
      { workerId: "w", round: 2, session: 1, paths: ["src/Foo/x.ts", "src/Foo/y.ts"], reason: "case_collision" },
    ]);
    // NFC: a decomposed "e" + combining acute folds onto the composed one.
    const cafe = worker("w", ["src/**"]);
    expect(checkOwnership(cafe, [added("src/cafe\u0301.ts")], at, base)).toEqual([]);
    expect(checkOwnership(worker("w", ["src/Caf*"]), [added("src/Cafe\u0301.ts")], at, base)).toEqual([
      { workerId: "w", round: 2, session: 1, paths: ["src/Cafe\u0301.ts"], reason: "case_collision" },
    ]);
    // A collision with a path the worker owns is its own business; modifications are not additions.
    expect(checkOwnership(w, [added("src/Foo/OWN.ts"), c("src/Foo/own.ts")], at, ["src/Foo/own.ts", "README.md"])).toEqual([]);
    // With the unowned src/foo/ in the base, src/Foo/ is that directory on macOS and Windows.
    expect(checkOwnership(w, [added("src/Foo/OWN.ts")], at, base)[0]?.reason).toBe("case_collision");
    // Without the base paths nothing is compared.
    expect(checkOwnership(w, [added("src/Foo/x.ts")], at)).toEqual([]);
  });
});

describe("case collisions of directories", () => {
  const at = { round: 1, session: 1 };
  const added = (p: string) => ({ path: p, status: "A" as const, oldMode: "000000", newMode: "100644" });

  it("rejects an added file whose directory folds onto an unowned base directory", () => {
    // The reviewer's attack: .husky/post-checkout lands in the unowned .Husky/ on macOS and Windows.
    const w = worker("alpha", ["app/**", ".husky/**"]);
    const base = [".Husky/pre-commit", "app/main.js", "package.json"];
    expect(checkOwnership(w, [added(".husky/post-checkout"), added("app/new.js")], at, base)).toEqual([
      { workerId: "alpha", round: 1, session: 1, paths: [".husky/post-checkout"], reason: "case_collision" },
    ]);
  });

  it("checks every directory level, with NFC", () => {
    const w = worker("w", ["lib/**", "Lib/**"]);
    const base = ["LIB/Caf\u00e9/deep/x.js"];
    expect(checkOwnership(w, [added("lib/cafe\u0301/deep/y.js")], at, base)[0]?.paths).toEqual(["lib/cafe\u0301/deep/y.js"]);
    // A directory that folds onto an unowned base file collides too.
    expect(checkOwnership(worker("w", ["docs/**"]), [added("docs/readme/x.md")], at, ["DOCS/README"])[0]?.reason).toBe("case_collision");
  });

  it("allows a directory spelled exactly as in the base, and one whose base files the worker owns", () => {
    const w = worker("w", ["src/**"]);
    expect(checkOwnership(w, [added("src/new/a.ts")], at, ["src/old.ts", "README.md"])).toEqual([]);
    // Src/ holds only files the worker owns (src/** does not match Src/, so they are listed as owned by a second pattern).
    expect(checkOwnership(worker("w", ["src/**", "Src/**"]), [added("src/b.ts")], at, ["Src/a.ts"])).toEqual([]);
  });
});

describe("validateOwnershipLayout", () => {
  it("accepts a genuinely disjoint layout", () => {
    expect(
      validateOwnershipLayout(
        layout({
          parser: ["src/parser/**", "tests/parser/**", "src/parse.ts"],
          cli: ["src/cli.ts", "src/cli/**", "tests/cli/**", "bin/longrun"],
          docs: ["docs/**", "README.md", "src/*.md"],
          config: ["tsconfig.json", ".editorconfig"],
          assets: ["src/assets/*.png", "src/assets/icons/**"],
        }),
      ),
    ).toEqual([]);
  });

  it("accepts the parsed example contract", () => {
    expect(validateOwnershipLayout(baseContract)).toEqual([]);
  });

  it("catches identical patterns", () => {
    expect(validateOwnershipLayout(layout({ a: ["src/x.ts"], b: ["src/x.ts"] }))).toEqual(['workers "a" and "b" both own "src/x.ts"']);
  });

  it.each([
    ["a literal path matched by another worker's glob", ["src/**"], ["src/parse.ts"], "src/parse.ts"],
    ["a literal path matched by a single star", ["src/*.ts"], ["src/parse.ts"], "src/parse.ts"],
    ["nested double-star prefixes", ["src/**"], ["src/core/**"], "src/core/x"],
    ["a leading double star against a directory", ["**/index.ts"], ["src/**"], "src/index.ts"],
    ["a middle double star", ["src/**/test.ts"], ["src/core/*"], "src/core/test.ts"],
    ["question marks", ["src/a?.ts"], ["src/ab.ts"], "src/ab.ts"],
    ["paths that differ only in case", ["src/Parse.ts"], ["src/parse.ts"], "src/parse.ts"],
    ["a directory glob against a deeper wildcard", ["lib/*/x.ts"], ["lib/core/*"], "lib/core/x.ts"],
  ])("catches %s", (_label, a, b, example) => {
    const issues = validateOwnershipLayout(layout({ a, b }));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('workers "a" and "b" overlap');
    expect(issues[0]).toContain(`could both match ${JSON.stringify(example)}`);
  });

  it("reports every overlapping pair across many workers", () => {
    const issues = validateOwnershipLayout(layout({ a: ["src/**"], b: ["src/b.ts"], c: ["src/c/**"], d: ["docs/**"] }));
    expect(issues).toHaveLength(2);
    expect(issues.join("\n")).toContain('"a" and "b"');
    expect(issues.join("\n")).toContain('"a" and "c"');
  });

  it("does not flag overlaps within one worker", () => {
    expect(validateOwnershipLayout(layout({ a: ["src/**", "src/a.ts"] }))).toEqual([]);
  });

  it.each([
    ["**", "owns every path"],
    ["**/*.ts", 'a leading "**" must be followed by a specific file name'],
    ["**/src/*", 'a leading "**" must be followed by a specific file name'],
    ["*", "only wildcards"],
    ["*/**", "only wildcards"],
    ["?/x.ts", "only wildcards"],
    ["*.md", 'could match reserved path ".longrun-progress.md"'],
    [".longrun/**", "could match reserved path"],
    [".Git/config", "could match reserved path"],
    [".*/**", "could match reserved path"],
    [".trace?/x", "could match reserved path"],
    ["**/.longrun-handoff.json", "could match reserved path"],
    ["CLAUDE.md", "no worker may own at any depth"],
    ["docs/claude.local.md", "no worker may own at any depth"],
    ["AGENTS.md", "no worker may own at any depth"],
    ["src/agents.md", "no worker may own at any depth"],
    [".mcp.json", "no worker may own at any depth"],
    ["**/CLAUDE.md", "no worker may own at any depth"],
    ["src/.Claude/**", "no worker may own at any depth"],
    ["src/.git/**", "no worker may own at any depth"],
    ["/etc/passwd", "is absolute"],
    ["src\\x", "backslash"],
    ["src/../x", '"." or ".."'],
    ["./src/x", '"." or ".."'],
    ["src//x", "empty segment"],
    ["src/", 'use "src/**"'],
    ["", "is empty"],
  ])("rejects the pattern %j", (pattern, message) => {
    const issues = validateOwnershipLayout(layout({ a: [pattern] }));
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.join("\n")).toContain(message);
  });

  it("accepts a leading double star followed by a literal path", () => {
    expect(validateOwnershipLayout(layout({ a: ["**/package.json"], b: ["**/src/index.ts"] }))).toEqual([]);
  });
});

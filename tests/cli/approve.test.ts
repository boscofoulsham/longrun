import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseContract } from "../../src/contract/schema.ts";
import { main } from "../../src/cli/main.ts";
import { cleanupTempDirs, makeIo, tempDir, tempRepo, writeContract } from "./helpers.ts";

afterEach(cleanupTempDirs);

describe("longrun approve", () => {
  it("approves a draft contract and records approved_at", async () => {
    const dir = tempDir();
    const path = join(dir, "contract.yaml");
    writeContract(path);
    const c = makeIo({ cwd: dir, now: () => Date.parse("2026-12-09T12:00:00Z") });
    expect(await main(["approve", "contract.yaml", "--skip-baseline"], c.io)).toBe(0);
    const saved = parseContract(readFileSync(path, "utf8"));
    expect(saved.status).toBe("approved");
    expect(saved.approved_at).toBe("2026-12-09T12:00:00.000Z");
    expect(c.stdout()).toContain("Approved");
    expect(c.stdout()).toContain("file-exists");
  });

  it("defaults to <repo>/contract.yaml", async () => {
    const dir = tempDir();
    writeContract(join(dir, "contract.yaml"));
    const c = makeIo({ cwd: dir });
    expect(await main(["approve", "--repo", dir, "--skip-baseline"], c.io)).toBe(0);
    expect(parseContract(readFileSync(join(dir, "contract.yaml"), "utf8")).status).toBe("approved");
  });

  it("leaves an already approved contract alone", async () => {
    const dir = tempDir();
    const path = join(dir, "contract.yaml");
    writeContract(path, { status: "approved", approved_at: "2026-01-01T00:00:00Z" });
    const before = readFileSync(path, "utf8");
    const c = makeIo({ cwd: dir });
    expect(await main(["approve", path], c.io)).toBe(0);
    expect(c.stdout()).toContain("already approved");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("rejects an invalid contract, lists the issues and does not touch the file", async () => {
    const dir = tempDir();
    const path = join(dir, "contract.yaml");
    writeContract(path, { deliverables: [{ id: "hello", description: "x", owner: "ghost" }] });
    const before = readFileSync(path, "utf8");
    const c = makeIo({ cwd: dir });
    expect(await main(["approve", path], c.io)).toBe(1);
    expect(c.stderr()).toContain("error:");
    expect(c.stderr()).toContain('unknown worker "ghost"');
    expect(c.stderr()).toContain("hint:");
    expect(c.stderr()).not.toContain("    at ");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("rejects text that is not YAML at all", async () => {
    const dir = tempDir();
    const path = join(dir, "contract.yaml");
    writeFileSync(path, "goal: [unclosed\n");
    const c = makeIo({ cwd: dir });
    expect(await main(["approve", path], c.io)).toBe(1);
    expect(c.stderr()).toContain("not valid YAML");
  });

  it("reports a missing contract with a hint", async () => {
    const dir = tempDir();
    const c = makeIo({ cwd: dir });
    expect(await main(["approve", "nope.yaml"], c.io)).toBe(1);
    expect(c.stderr()).toContain("contract not found");
    expect(c.stderr()).toContain("hint:");
  });

  it("refuses workers whose owned paths overlap", async () => {
    const dir = tempDir();
    const path = join(dir, "contract.yaml");
    writeContract(path, {
      deliverables: [
        { id: "a", description: "a", owner: "one" },
        { id: "b", description: "b", owner: "two" },
      ],
      checks: [{ id: "both", description: "both", run: "true", deliverables: ["a", "b"] }],
      workers: [
        { id: "one", role: "one", owns: ["src/**"], brief: "one" },
        { id: "two", role: "two", owns: ["src/lib/**"], brief: "two" },
      ],
    });
    const c = makeIo({ cwd: dir });
    expect(await main(["approve", path], c.io)).toBe(1);
    expect(c.stderr()).toContain("overlap");
    expect(parseContract(readFileSync(path, "utf8")).status).toBe("draft");
  });

  it("exits 2 for a bad option", async () => {
    const c = makeIo();
    expect(await main(["approve", "--bogus"], c.io)).toBe(2);
  });

  describe("baseline review", () => {
    const passingCheck = { id: "always", description: "always passes", run: "true", deliverables: ["hello"] };
    const failingCheck = { id: "file-exists", description: "hello.txt exists", run: "test -f hello.txt", deliverables: ["hello"] };

    it("warns about a check that already passes, still approves, and removes the throwaway worktree", async () => {
      const repo = tempRepo();
      const path = join(repo, "contract.yaml");
      writeContract(path, { checks: [passingCheck, failingCheck] });
      const c = makeIo({ cwd: repo });
      expect(await main(["approve", path], c.io)).toBe(0);
      expect(c.stderr()).toContain("WARNING");
      expect(c.stderr()).toContain("always: passes before any work, so it cannot show this goal is done");
      expect(c.stderr()).not.toContain("file-exists:");
      expect(parseContract(readFileSync(path, "utf8")).status).toBe("approved");
      const list = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" });
      expect(list.match(/^worktree /gm)).toHaveLength(1);
    });

    it("says nothing alarming when every check fails on the base", async () => {
      const repo = tempRepo();
      const path = join(repo, "contract.yaml");
      writeContract(path);
      const c = makeIo({ cwd: repo });
      expect(await main(["approve", path], c.io)).toBe(0);
      expect(c.stderr()).toBe("");
      expect(c.stdout()).toContain("every check fails on the base commit");
    });

    it("--strict refuses approval and leaves the contract a draft", async () => {
      const repo = tempRepo();
      const path = join(repo, "contract.yaml");
      writeContract(path, { checks: [passingCheck] });
      const c = makeIo({ cwd: repo });
      expect(await main(["approve", path, "--strict"], c.io)).toBe(1);
      expect(c.stderr()).toContain("already pass on the base commit");
      expect(parseContract(readFileSync(path, "utf8")).status).toBe("draft");
    });

    it("--skip-baseline does not run the checks", async () => {
      const repo = tempRepo();
      const path = join(repo, "contract.yaml");
      writeContract(path, { checks: [{ ...passingCheck, run: "touch ran-on-base.txt" }] });
      const c = makeIo({ cwd: repo });
      expect(await main(["approve", path, "--strict", "--skip-baseline"], c.io)).toBe(0);
      expect(c.stderr()).toBe("");
      expect(parseContract(readFileSync(path, "utf8")).status).toBe("approved");
    });

    it("runs the checks on the base commit, not in the working tree", async () => {
      const repo = tempRepo();
      writeFileSync(join(repo, "hello.txt"), "uncommitted\n");
      const path = join(repo, "contract.yaml");
      writeContract(path);
      const c = makeIo({ cwd: repo });
      expect(await main(["approve", path, "--strict"], c.io)).toBe(0);
    });

    it("plan --yes runs the same review", async () => {
      const repo = tempRepo();
      const script = new URL("../fixtures/cli/script.yaml", import.meta.url).pathname;
      const strict = makeIo({ cwd: repo });
      // The fixture's check is "grep -q hello hello.txt", which fails on the base, so strict still approves.
      expect(await main(["plan", "--goal", "Create hello.txt", "--yes", "--strict", "--backend", "scripted", "--script", script], strict.io)).toBe(0);
      expect(strict.stdout()).toContain("every check fails on the base commit");
    });
  });
});

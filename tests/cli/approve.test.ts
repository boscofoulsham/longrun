import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseContract } from "../../src/contract/schema.ts";
import { main } from "../../src/cli/main.ts";
import { cleanupTempDirs, makeIo, tempDir, writeContract } from "./helpers.ts";

afterEach(cleanupTempDirs);

describe("longrun approve", () => {
  it("approves a draft contract and records approved_at", async () => {
    const dir = tempDir();
    const path = join(dir, "contract.yaml");
    writeContract(path);
    const c = makeIo({ cwd: dir, now: () => Date.parse("2026-12-09T12:00:00Z") });
    expect(await main(["approve", "contract.yaml"], c.io)).toBe(0);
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
    expect(await main(["approve", "--repo", dir], c.io)).toBe(0);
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
});

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.ts";
import { cleanupTempDirs, makeIo, tempDir, writeContract } from "./helpers.ts";

afterEach(cleanupTempDirs);

describe("longrun build argument handling", () => {
  it("refuses a draft contract with a clear message and exit code 1, without creating a run", async () => {
    const dir = tempDir();
    writeContract(join(dir, "contract.yaml"));
    const c = makeIo({ cwd: dir });
    expect(await main(["build", "--repo", dir, "--backend", "replay", "--recording", dir], c.io)).toBe(1);
    expect(c.stderr()).toContain("still a draft");
    expect(c.stderr()).toContain("longrun approve");
    expect(existsSync(join(dir, ".longrun"))).toBe(false);
    expect(readFileSync(join(dir, "contract.yaml"), "utf8")).toContain("status: draft");
  });

  it("refuses a draft even when the contract path is given explicitly", async () => {
    const dir = tempDir();
    writeContract(join(dir, "other.yaml"));
    const c = makeIo({ cwd: dir });
    expect(await main(["build", "other.yaml", "--backend", "scripted", "--script", "s.yaml"], c.io)).toBe(1);
    expect(c.stderr()).toContain("still a draft");
  });

  it("reports a missing contract", async () => {
    const dir = tempDir();
    const c = makeIo({ cwd: dir });
    expect(await main(["build", "--backend", "scripted", "--script", "s.yaml"], c.io)).toBe(1);
    expect(c.stderr()).toContain("contract not found");
  });

  it("checks numeric and backend options before doing any work", async () => {
    const dir = tempDir();
    writeContract(join(dir, "contract.yaml"), { status: "approved" });
    const c = makeIo({ cwd: dir });
    expect(await main(["build", "--parallel", "0"], c.io)).toBe(2);
    expect(await main(["build", "--backend", "replay"], c.io)).toBe(2);
    expect(c.stderr()).toContain("--parallel must be a whole number");
    expect(c.stderr()).toContain("--recording");
  });

  it("fails clearly when --repo is not a directory", async () => {
    const dir = tempDir();
    const c = makeIo({ cwd: dir });
    expect(await main(["build", "--repo", join(dir, "missing")], c.io)).toBe(1);
    expect(c.stderr()).toContain("repository directory not found");
  });
});

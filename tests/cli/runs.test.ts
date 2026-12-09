import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.ts";
import { cleanupTempDirs, makeIo, tempDir } from "./helpers.ts";

afterEach(cleanupTempDirs);

function writeRun(repo: string, id: string, summary: Record<string, unknown> | string): void {
  const dir = join(repo, ".longrun", "runs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "summary.json"), typeof summary === "string" ? summary : JSON.stringify(summary));
}

describe("longrun runs", () => {
  it("says so when there are no runs", async () => {
    const dir = tempDir();
    const c = makeIo({ cwd: dir });
    expect(await main(["runs"], c.io)).toBe(0);
    expect(c.stdout()).toContain("No runs yet");
  });

  it("lists runs oldest first with status, rounds and cost", async () => {
    const dir = tempDir();
    writeRun(dir, "20261209-120000-bbbb", {
      goal: "second goal",
      status: "failed",
      rounds: [{}, {}, {}],
      totals: { costUsd: 1.234 },
    });
    writeRun(dir, "20261209-110000-aaaa", { goal: "first goal", status: "merged", rounds: [{}], totals: { costUsd: 0.05 } });
    const c = makeIo({ cwd: dir });
    expect(await main(["runs"], c.io)).toBe(0);
    const lines = c.stdout().trimEnd().split("\n");
    expect(lines[0]).toMatch(/^RUN\s+STATUS\s+ROUNDS\s+COST\s+GOAL$/);
    expect(lines[1]).toMatch(/^20261209-110000-aaaa\s+merged\s+1\s+\$0\.05\s+first goal$/);
    expect(lines[2]).toMatch(/^20261209-120000-bbbb\s+failed\s+3\s+\$1\.23\s+second goal$/);
  });

  it("lists a run with a broken summary as incomplete instead of hiding it", async () => {
    const dir = tempDir();
    writeRun(dir, "20261209-110000-aaaa", "{ not json");
    mkdirSync(join(dir, ".longrun", "runs", "20261209-120000-bbbb"), { recursive: true });
    const c = makeIo({ cwd: dir });
    expect(await main(["runs"], c.io)).toBe(0);
    expect(c.stdout()).toMatch(/20261209-110000-aaaa\s+incomplete/);
    expect(c.stdout()).toMatch(/20261209-120000-bbbb\s+incomplete/);
  });

  it("strips control characters from goals", async () => {
    const dir = tempDir();
    writeRun(dir, "r1", { goal: "bad \u001b[2J goal", status: "passed", rounds: [], totals: { costUsd: 0 } });
    const c = makeIo({ cwd: dir });
    await main(["runs"], c.io);
    expect(c.stdout()).not.toContain("\u001b");
  });

  it("honours --repo", async () => {
    const dir = tempDir();
    writeRun(dir, "r1", { goal: "g", status: "passed", rounds: [], totals: { costUsd: 0 } });
    const c = makeIo({ cwd: tempDir() });
    expect(await main(["runs", "--repo", dir], c.io)).toBe(0);
    expect(c.stdout()).toContain("r1");
  });
});

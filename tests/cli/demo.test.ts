import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli/main.ts";
import { packageRoot } from "../../src/cli/demo.ts";
import { cleanupTempDirs, makeIo, tempDir } from "./helpers.ts";

afterEach(cleanupTempDirs);

const RECORDING = join(packageRoot(), "examples", "demo-goal", "recording");

describe("longrun demo", () => {
  it("resolves the package root from the module, not the working directory", () => {
    expect(packageRoot()).toBe(resolve(import.meta.dirname, "..", ".."));
    expect(existsSync(join(packageRoot(), "package.json"))).toBe(true);
  });

  it("refuses a --dir that already has files", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "x.txt"), "x");
    const c = makeIo({ cwd: dir });
    expect(await main(["demo", "--dir", dir], c.io)).toBe(1);
    expect(c.stderr()).toMatch(/is not empty|demo files are missing/);
  });

  it("runs plan, build and merge from the committed recording and says no model was called", { timeout: 120_000 }, async () => {
    // A missing recording must fail here, never skip.
    expect(existsSync(join(RECORDING, "manifest.json")), "examples/demo-goal/recording is missing").toBe(true);
    const dir = join(tempDir(), "demo");
    const c = makeIo({ cwd: tempDir(), env: { ANTHROPIC_API_KEY: "" } });
    const code = await main(["demo", "--dir", dir], c.io);
    expect(c.stderr()).toBe("");
    expect(code).toBe(0);
    expect(c.stdout()).toContain("No model is called");
    expect(c.stdout()).toContain("replayed a recording: no model was called");
    // Progress names the recording's model, never a default model that did not run.
    expect(c.stdout()).toMatch(/backend replay, model scripted/);
    expect(c.stdout()).not.toContain("claude-sonnet");
    expect(c.stdout().match(/^Result$/gm)).toHaveLength(1);
    expect(c.stdout()).toContain("After merge");
    expect(c.stdout().trimEnd().split("\n").pop()).toBe("node src/cli.ts plan --help");
    expect(c.stdout()).toContain(join(dir, "contract.yaml"));
    expect(existsSync(join(dir, "contract.yaml"))).toBe(true);
    expect(existsSync(join(dir, "contract.yaml.plan.json"))).toBe(true);
    // The planner's session is in the run's summary, passed straight from plan().
    const runsDir = join(dir, ".longrun", "runs");
    const [runId] = readdirSync(runsDir);
    const summary = JSON.parse(readFileSync(join(runsDir, runId ?? "", "summary.json"), "utf8"));
    expect(summary.costByRole.planner.sessions).toBe(1);
    expect(c.stdout()).toContain("report.html");
    const report = /report:\s+(\S+report\.html)/.exec(c.stdout());
    expect(report?.[1] && readFileSync(report[1], "utf8")).toContain("<html");
  });
});

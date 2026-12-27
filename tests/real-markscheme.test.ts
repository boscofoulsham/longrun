// The gate with the real markscheme command, whose flags a fake can only copy. Set MARKSCHEME_DIR to a clone with its
// packages installed; CI does. Without it these tests are skipped, not passed. The model that checks is a script.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runGate } from "../src/gate.ts";
import type { GateOutput } from "../src/gate.ts";

const DIR = process.env["MARKSCHEME_DIR"];
afterEach(() => void vi.unstubAllEnvs());

/** The checker says the claim is verified, and quotes `printed` as what its proof showed. */
async function gate(printed: string): Promise<GateOutput> {
  const root = mkdtempSync(join(tmpdir(), "longrun-real-ms-"));
  const [repo, home, logDir] = [join(root, "repo"), join(root, "home"), join(root, "logs")];
  for (const d of [repo, home, logDir]) mkdirSync(d);
  const git = (...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(repo, "a.txt"), "hello there\n");
  git("add", ".");
  git("commit", "-qm", "first");
  const answer = { findings: [{ claim: 0, verdict: "verified", reason: "read it", proofs: [{ command: "cat a.txt", exit_code: 0, output_contains: printed }] }], task: { verdict: "done", reason: "", proofs: [] } };
  const script = join(root, "checker.mjs");
  writeFileSync(script, `process.stdin.resume().on("end", () => console.log(${JSON.stringify(JSON.stringify(answer))}));\n`);
  writeFileSync(join(home, "config.yml"), `generic:\n  command: node ${script}\n  lab: other\n`);
  vi.stubEnv("MARKSCHEME_HOME", home);
  return runGate({
    plan: { version: 2, goal: "Write a.txt", type: "code", summary: "", assumptions: [], protect: [], nodes: [], done: [{ id: "tone", claim: "a.txt is friendly" }] },
    dir: repo, commit: git("rev-parse", "HEAD"), summary: "Done.", files: ["a.txt"], builderLab: "a-lab-of-my-own", builderModel: "one",
    checker: { ref: { id: "generic", adapter: "generic", lab: "other" }, reason: "another lab" },
    markscheme: [process.execPath, join(DIR!, "src/cli.ts")], timeoutMs: 60_000, logDir
  });
}

describe.skipIf(!DIR)("the real markscheme decides", () => {
  test("a claim whose proof reproduces is verified, for a builder from any lab", async () => {
    expect((await gate("hello there")).claims[0]).toMatchObject({ verdict: "verified", checker: "markscheme (generic)" });
  });
  test("a checker whose proof does not reproduce is not believed", async () => {
    expect((await gate("good evening")).claims[0]).toMatchObject({ verdict: "unproven", checker: "markscheme (generic)" });
  });
});

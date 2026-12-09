import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { parseContract } from "../../src/contract/schema.ts";
import { passingOnBase } from "../../src/cli/baseline.ts";
import { CliError } from "../../src/cli/args.ts";
import { cleanupTempDirs, contractObject, tempRepo } from "./helpers.ts";
import { stringify } from "yaml";

afterEach(cleanupTempDirs);

const contractWith = (overrides: Record<string, unknown>) => parseContract(stringify(contractObject(overrides)));
const worktrees = (repo: string) => (execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" }).match(/^worktree /gm) ?? []).length;

describe("passingOnBase", () => {
  it("runs each check in its own fresh checkout of the base, so one check cannot set up the next", async () => {
    const repo = tempRepo();
    const contract = contractWith({
      checks: [
        { id: "plant", description: "leaves a file behind", run: "touch planted && git add planted", deliverables: ["hello"] },
        { id: "clean", description: "sees no planted file", run: "test ! -e planted && git diff --cached --quiet", deliverables: ["hello"] },
        { id: "fails", description: "hello.txt exists", run: "test -f hello.txt", deliverables: ["hello"] },
      ],
    });
    expect(await passingOnBase(repo, contract)).toEqual(["plant", "clean"]);
    expect(worktrees(repo)).toBe(1);
  });

  it("gives checks the allowlisted environment plus the contract's check_env", async () => {
    const repo = tempRepo();
    process.env.LONGRUN_TEST_BASELINE_SECRET = "s3cret";
    process.env.LONGRUN_TEST_BASELINE_WANTED = "yes";
    try {
      const contract = contractWith({
        check_env: ["LONGRUN_TEST_BASELINE_WANTED"],
        checks: [
          { id: "hidden", description: "secret not passed", run: 'test -z "$LONGRUN_TEST_BASELINE_SECRET"', deliverables: ["hello"] },
          { id: "named", description: "named variable passed", run: 'test "$LONGRUN_TEST_BASELINE_WANTED" = yes', deliverables: ["hello"] },
        ],
      });
      expect(await passingOnBase(repo, contract)).toEqual(["hidden", "named"]);
    } finally {
      delete process.env.LONGRUN_TEST_BASELINE_SECRET;
      delete process.env.LONGRUN_TEST_BASELINE_WANTED;
    }
  });

  it("says how to skip the baseline when the base does not exist", async () => {
    const repo = tempRepo();
    const err = await passingOnBase(repo, contractWith({ base: "no-such-branch" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toMatch(/cannot resolve the contract's base "no-such-branch"/);
    expect(worktrees(repo)).toBe(1);
  });
});

// The docs quote the size of the eval suite in several places. This test reads the suite and fails when
// any of those numbers drifts, so a new case cannot leave a stale count behind.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Suite {
  cases: { id: string; assert: unknown[] }[];
}

const suite = parse(readFileSync("evals/markscheme.yml", "utf8")) as Suite;
const cases = suite.cases.length;
const assertions = suite.cases.reduce((n, c) => n + c.assert.length, 0);

const read = (path: string): string => readFileSync(path, "utf8");

describe("eval suite counts quoted in the docs", () => {
  it("README.md quotes the current number of cases and assertions", () => {
    const readme = read("README.md");
    expect(readme).toContain(`The suite then runs ${cases} cases`);
    expect(readme).toContain(`the ${cases} cases hold ${assertions} assertions between them`);
    expect(readme).toContain(`\`evals/markscheme.yml\` runs ${cases} cases`);
    expect(readme).toContain(`${assertions} pass, 0 fail, 0 error, 0 skipped`);
  });

  it("CONTRIBUTING.md quotes the current number of cases and assertions", () => {
    expect(read("CONTRIBUTING.md")).toContain(`The suite has ${cases} cases and ${assertions} assertions`);
  });

  it("evals/README.md's sample summary line has the current number of assertions", () => {
    expect(read("evals/README.md")).toContain(`judged n/a; ${assertions} pass, 0 fail, 0 error, 0 skipped`);
  });

  it("no doc still quotes an older count", () => {
    for (const path of ["README.md", "CONTRIBUTING.md", "evals/README.md", "docs/usage.md", "docs/DESIGN.md"]) {
      const text = read(path);
      for (const match of text.matchAll(/\b(\d+) cases\b/g)) expect(Number(match[1]), `${path}: "${match[0]}"`).toBe(cases);
      for (const match of text.matchAll(/\b(\d+) assertions\b/g)) expect(Number(match[1]), `${path}: "${match[0]}"`).toBe(assertions);
    }
  });
});

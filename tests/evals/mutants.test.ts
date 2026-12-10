// Fast check that every seeded bug still applies: its search text occurs exactly once in its file.
// It does not run the eval suite; `npm run eval:mutants` does.
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MUTANTS } from "../../evals/mutants.ts";
import { applyMutant } from "../../scripts/eval-mutants.ts";

const root = resolve(import.meta.dirname, "../..");

describe("seeded bugs", () => {
  it("has between 8 and 12 mutants with unique ids", () => {
    expect(MUTANTS.length).toBeGreaterThanOrEqual(8);
    expect(MUTANTS.length).toBeLessThanOrEqual(12);
    expect(new Set(MUTANTS.map((m) => m.id)).size).toBe(MUTANTS.length);
  });

  for (const m of MUTANTS) {
    it(`${m.id}: the search text occurs exactly once in ${m.file}`, () => {
      const text = readFileSync(resolve(root, m.file), "utf8");
      expect(text.split(m.search).length - 1).toBe(1);
      expect(applyMutant(m, text)).not.toBe(text);
    });
  }

  it("an excluded mutant has a written reason and names a vitest file that exists", () => {
    const excluded = MUTANTS.filter((m) => m.excluded !== undefined);
    expect(excluded.length).toBeGreaterThan(0);
    for (const m of excluded) {
      expect(m.excluded?.reason.length).toBeGreaterThan(80);
      const file = (m.excluded?.coveredBy ?? "").split(" ")[0] ?? "";
      expect(file).toMatch(/^tests\/.+\.test\.ts$/);
      expect(existsSync(resolve(root, file))).toBe(true);
    }
  });

  it("applyMutant refuses a missing or ambiguous search text", () => {
    const m = { id: "x", file: "f", description: "d", search: "a", replace: "b" };
    expect(() => applyMutant(m, "zzz")).toThrow(/0 times/);
    expect(() => applyMutant(m, "aa")).toThrow(/2 times/);
    expect(applyMutant(m, "xay")).toBe("xby");
  });
});

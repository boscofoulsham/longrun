// The paid proof-run workflow must never start a model session on a Claude Code that failed the
// isolation check. This reads the workflow and checks every step that can see a secret.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  name?: string;
  id?: string;
  if?: string;
  env?: Record<string, string>;
  run?: string;
  "continue-on-error"?: unknown;
}

interface Job {
  env?: Record<string, string>;
  steps: Step[];
}

const workflow = parse(readFileSync(".github/workflows/proof-run.yml", "utf8")) as { env?: Record<string, string>; jobs: Record<string, Job> };
const run = workflow.jobs["run"];

const seesSecret = (value: unknown): boolean => JSON.stringify(value ?? {}).includes("secrets.");
const name = (s: Step): string => s.name ?? s.id ?? "(unnamed step)";

describe("proof-run workflow", () => {
  it("keeps secrets off the workflow and the run job as a whole", () => {
    expect(run).toBeDefined();
    expect(seesSecret(workflow.env)).toBe(false);
    expect(seesSecret(run?.env)).toBe(false);
  });

  it("runs the isolation check with no secret, no condition and no way to carry on after it fails", () => {
    const verify = run?.steps.find((s) => s.id === "verify");
    expect(verify).toBeDefined();
    expect(verify?.run ?? "").toContain("scripts/verify-claude-isolation.ts");
    expect(verify?.if).toBeUndefined();
    expect(verify?.["continue-on-error"]).toBeUndefined();
    expect(verify?.env).toBeUndefined();
    expect(seesSecret(verify)).toBe(false);
  });

  it("puts every step that can see a secret after the check, and gates every one that can start a session on it", () => {
    const steps = run?.steps ?? [];
    const verifyAt = steps.findIndex((s) => s.id === "verify");
    const keyed = steps.map((s, i) => ({ s, i })).filter(({ s }) => seesSecret(s));
    // The harness and solo steps, plus the scrub step that only greps the results for the key.
    // A new step that sees a secret has to be added here on purpose.
    expect(keyed.map(({ s }) => s.id).sort()).toEqual(["harness", "scrub", "solo"]);
    for (const { s, i } of keyed) {
      expect(i, `${name(s)}: runs before the isolation check`).toBeGreaterThan(verifyAt);
      expect(s["continue-on-error"], name(s)).toBeUndefined();
      if (s.id === "scrub") {
        // The scrub runs after a failed check too, so it must not be able to start anything.
        expect(s.run ?? "", name(s)).not.toMatch(/\b(node|npx|npm|claude|bash|sh|python)\b/);
        continue;
      }
      // No `if` means it runs only when every earlier step, the check included, succeeded. Any `if`
      // must still require the check, with no `||` that could skip it.
      if (s.if !== undefined) expect(s.if, name(s)).toMatch(/^always\(\) && steps\.verify\.outcome == 'success'( && [^|]+)?$/);
    }
  });
});

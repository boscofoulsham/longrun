// The paid proof-run workflow must never start a model session on a Claude Code that failed the
// isolation check. This reads the workflow and checks every step that starts agent sessions with the
// API key (the scrub steps also get the key, only to search the results for it, and start no model).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  name?: string;
  id?: string;
  if?: string;
  env?: Record<string, string>;
  run?: string;
}

const startsSessions = (step: Step): boolean =>
  step.env?.["ANTHROPIC_API_KEY"] !== undefined && /scripts\/(proof|solo)-run\.ts/.test(step.run ?? "");

const workflow = parse(readFileSync(".github/workflows/proof-run.yml", "utf8")) as { jobs: Record<string, { steps: Step[] }> };

describe("proof-run workflow", () => {
  it("runs the isolation check before any step that starts agent sessions, and gates those steps on it", () => {
    let keyed = 0;
    for (const job of Object.values(workflow.jobs)) {
      const verifyAt = job.steps.findIndex((s) => s.id === "verify");
      job.steps.forEach((step, i) => {
        if (!startsSessions(step)) return;
        keyed += 1;
        expect(verifyAt, `${step.name}: no isolation check in its job`).toBeGreaterThanOrEqual(0);
        expect(i, `${step.name}: runs before the isolation check`).toBeGreaterThan(verifyAt);
        // With no `if`, a step runs only when every earlier step succeeded. An `if` that overrides that
        // (always(), failure()) must still require the isolation check to have succeeded.
        if (step.if !== undefined) expect(step.if, `${step.name}`).toContain("steps.verify.outcome == 'success'");
      });
    }
    expect(keyed).toBe(2);
  });
});

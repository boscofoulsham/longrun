// The paid proof-run workflow must never start a model session on a Claude Code that failed the
// isolation check. This reads every job of the workflow and checks every step that can see a secret.
// It guards against mistakes when the workflow is edited (a lost gate, an `||`, a new keyed step),
// not against someone set on defeating it: they could edit this test as easily as the workflow.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  name?: string;
  id?: string;
  if?: string;
  env?: Record<string, string>;
  run?: string;
  shell?: string;
  "continue-on-error"?: unknown;
}

interface Job {
  env?: Record<string, string>;
  steps: Step[];
}

const workflow = parse(readFileSync(".github/workflows/proof-run.yml", "utf8")) as { env?: Record<string, string>; jobs: Record<string, Job> };

// Any mention of the secrets context: `secrets.X`, `secrets['X']`, `toJSON(secrets)`, in any case
// (GitHub reads context names case-insensitively).
const seesSecret = (value: unknown): boolean => /\bsecrets\b/i.test(JSON.stringify(value ?? {}));
const name = (job: string, s: Step): string => `${job}/${s.id ?? s.name ?? "(unnamed step)"}`;
// The scrub steps get the key only to search the results for it; they must not be able to start anything.
const STARTS_NOTHING = /\b(node|npx|npm|claude|bash|sh|python|env|exec|eval)\b/;

describe("proof-run workflow", () => {
  it("keeps secrets off the workflow and every job as a whole", () => {
    expect(seesSecret(workflow.env)).toBe(false);
    // Everything about a job except its steps: env, container, services, defaults.
    for (const [id, job] of Object.entries(workflow.jobs)) expect(seesSecret({ ...job, steps: [] }), id).toBe(false);
  });

  it("runs the isolation check exactly as written, with no secret, no condition and no way to carry on after it fails", () => {
    const verify = workflow.jobs["run"]?.steps.find((s) => s.id === "verify");
    expect(verify).toBeDefined();
    expect(verify?.run).toBe('node scripts/verify-claude-isolation.ts "$(command -v claude)"');
    expect(verify?.if).toBeUndefined();
    expect(verify?.["continue-on-error"]).toBeUndefined();
    expect(verify?.env).toBeUndefined();
    expect(verify?.shell).toBeUndefined();
    expect(seesSecret(verify)).toBe(false);
  });

  it("lets only the known steps see a secret, and gates every one that can start a session on the check", () => {
    const keyed: { job: string; step: Step; at: number }[] = [];
    for (const [job, { steps }] of Object.entries(workflow.jobs)) {
      steps.forEach((step, at) => {
        if (seesSecret(step)) keyed.push({ job, step, at });
      });
    }
    // A new step, in any job, that sees a secret has to be added here on purpose.
    expect(keyed.map(({ job, step }) => name(job, step)).sort()).toEqual(["publish/scrub", "run/harness", "run/scrub", "run/solo"]);

    const runSteps = workflow.jobs["run"]?.steps ?? [];
    const verifyAt = runSteps.findIndex((s) => s.id === "verify");
    for (const { job, step, at } of keyed) {
      expect(step["continue-on-error"], name(job, step)).toBeUndefined();
      expect(step.shell, name(job, step)).toBeUndefined();
      expect(step.run ?? "", `${name(job, step)}: hands the key to later steps`).not.toMatch(/GITHUB_ENV|GITHUB_OUTPUT/);
      if (step.id === "scrub") {
        expect(step.run ?? "", name(job, step)).not.toMatch(STARTS_NOTHING);
        continue;
      }
      expect(job, `${name(job, step)}: a session step outside the run job`).toBe("run");
      expect(at, `${name(job, step)}: runs before the isolation check`).toBeGreaterThan(verifyAt);
      // No `if` means it runs only when every earlier step, the check included, succeeded. Any `if`
      // must still require the check, with no `||` that could skip it.
      if (step.if !== undefined) expect(step.if, name(job, step)).toMatch(/^always\(\) && steps\.verify\.outcome == 'success'( && [^|]+)?$/);
    }
  });
});

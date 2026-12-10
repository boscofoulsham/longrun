// The format of examples/scenarios/<name>/scenario.yaml, the input to evals/run-scenario.ts.
// A scenario is a base repo, an approved contract and a script of hand-written agent behaviour.
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { z } from "zod";
import { ContractSchema } from "../src/contract/schema.ts";
import { ScriptSchema } from "../src/recording/format.ts";

export const ScenarioSchema = z
  .strictObject({
    /** One paragraph in plain English saying what behaviour this proves. Must say the agents are scripted. */
    description: z.string().min(40).max(2000),
    /** The base repo, committed on `main` before the run: repo-relative path to file content. */
    files: z.record(z.string().min(1), z.string()),
    /** A full contract. It must be approved, because runBuild refuses a draft. */
    contract: ContractSchema,
    /** Scripted sessions by session key, for example "worker:parser:r1:s1" or "evaluator:r1:s1". */
    script: ScriptSchema,
    /** Paths that must not differ between the base commit and the final integration branch. */
    forbidden: z.array(z.string().min(1)).default([]),
    /**
     * Optional final merge. Before the build, a branch `into` is created from the base commit with one more
     * commit that writes `into_files`. After the build, mergeRun merges the run into it and the output records
     * the outcome.
     */
    merge: z
      .strictObject({
        into: z.string().min(1).regex(/^[a-z][a-z0-9-]*$/, "a plain lower-case branch name"),
        into_files: z.record(z.string().min(1), z.string()),
      })
      .optional(),
  })
  .superRefine((s, ctx) => {
    if (s.contract.status !== "approved") {
      ctx.addIssue({ code: "custom", path: ["contract", "status"], message: "a scenario contract must be approved" });
    }
    if (!/scripted/i.test(s.description)) {
      ctx.addIssue({ code: "custom", path: ["description"], message: "the description must say that agent behaviour is scripted" });
    }
    for (const p of [...Object.keys(s.files), ...Object.keys(s.merge?.into_files ?? {})]) {
      if (p.startsWith("/") || p.split("/").includes("..")) {
        ctx.addIssue({ code: "custom", path: ["files", p], message: "file paths are relative to the repo root and never contain .." });
      }
    }
  });

export type Scenario = z.infer<typeof ScenarioSchema>;

export function parseScenario(yamlText: string): Scenario {
  const result = ScenarioSchema.safeParse(parse(yamlText));
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new Error(`invalid scenario:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
  }
  return result.data;
}

export async function loadScenario(path: string): Promise<Scenario> {
  return parseScenario(await readFile(path, "utf8"));
}

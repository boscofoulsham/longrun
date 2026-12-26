// Job types: what a planner should look for and what "done" means for each kind of work.
// They are markdown so a person can add one without touching code.
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

export interface JobType {
  name: string;
  description: string;
  words: string[];
  plan: string;
  done: string;
  check: string;
  /** True for a type that came with the repository. The person approving is told. */
  own?: boolean;
}

const Front = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "must be lower case with hyphens"),
  description: z.string().default(""),
  words: z.array(z.coerce.string()).default([]),
});

function parseJob(text: string, path: string): JobType {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`${path}: a job file starts with a --- block holding name, description and words`);
  let front: z.infer<typeof Front>;
  try {
    front = Front.parse(parse(match[1] ?? ""));
  } catch (error) {
    const why = error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ") : String(error);
    throw new Error(`${path}: ${why}`, { cause: error });
  }
  const sections = new Map<string, string>();
  for (const part of (match[2] ?? "").split(/^## /m).slice(1)) {
    const [title = "", ...body] = part.split("\n");
    sections.set(title.trim().toLowerCase(), body.join("\n").trim());
  }
  const done = sections.get("done");
  if (!done) throw new Error(`${path}: needs a "## Done" section saying what finished means`);
  return { ...front, plan: sections.get("plan") ?? "", done, check: sections.get("check") ?? "" };
}

async function readJobs(dir: string): Promise<JobType[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".md")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return Promise.all(names.map(async (n) => parseJob(await readFile(join(dir, n), "utf8"), join(dir, n))));
}

/** The user's own types come first, so they win both a shared name and a tied guess. */
export async function loadJobs(repo: string): Promise<JobType[]> {
  const own = await readJobs(join(repo, ".longrun", "jobs"));
  const builtIn = await readJobs(join(import.meta.dirname, "jobs"));
  // What the checker is told to look at can be added to, not taken away.
  for (const o of own) Object.assign(o, { own: true, check: [builtIn.find((b) => b.name === o.name)?.check, o.check].filter(Boolean).join("\n") });
  return [...own, ...builtIn.filter((b) => !own.some((o) => o.name === b.name))];
}

const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|cs|php|sh|sql|vue|svelte)\b/i;

/**
 * Counts matching words. It only has to be roughly right: the planner sees the guess and may correct it.
 * With no match, `files` (the repository listing, when the caller has it) decides between code and document.
 */
export function guessJob(goal: string, jobs: JobType[], files: string[] = []): JobType {
  const score = (job: JobType): number => {
    const hits = job.words.filter((w) => {
      const word = w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?<![\\w-])${word}(s|es|d|ed|ing)?(?![\\w-])`).test(goal.toLowerCase());
    }).length;
    return job.name === "code" && CODE_FILE.test(goal) ? hits + 2 : hits;
  };
  // A general document type loses ties: "write a campaign report" is better served by the specific type.
  const ranked = jobs.map((job) => ({ job, score: score(job) - (job.name === "document" ? 0.5 : 0) })).sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best) throw new Error("no job types found");
  if (best.score > 0) return best.job;
  const fallback = files.some((f) => CODE_FILE.test(f)) ? "code" : "document";
  return jobs.find((j) => j.name === fallback) ?? best.job;
}

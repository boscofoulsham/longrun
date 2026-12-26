// Runs the graders in evals/tasks.
//   node evals/grade.ts <task-id> <finished-repo-dir>   grade one piece of work
//   node evals/grade.ts --self [task-id]                prove the graders: solution scores 1, repo fails, every mutant is caught
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

export interface Point {
  name: string;
  must: boolean;
  ok: boolean;
  detail: string;
}
export interface Grade {
  id: string;
  points: Point[];
  score: number;
  passed: boolean;
}
export interface Task {
  id: string;
  type: string;
  goal: string;
  difficulty: string;
}
interface Mutant {
  name: string;
  breaks: string; // the point that must catch it
  edit: (dir: string) => void;
}

const TASKS = join(import.meta.dirname, "tasks");

export function taskIds(): string[] {
  return readdirSync(TASKS)
    .filter((name) => existsSync(join(TASKS, name, "task.yaml")))
    .sort();
}

export function loadTask(id: string): Task {
  return parse(readFileSync(join(TASKS, id, "task.yaml"), "utf8")) as Task;
}

export function grade(id: string, dir: string): Promise<Grade> {
  return new Promise((done, reject) => {
    const child = spawn("node", [join(TASKS, id, "grade.mjs"), resolve(dir)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", () => {
      try {
        done(JSON.parse(out) as Grade);
      } catch {
        reject(new Error(`the grader for ${id} did not print JSON: ${(err || out).slice(0, 500)}`));
      }
    });
  });
}

/** Lays the solution over the starting files in a temporary folder, changes it, and grades the result. */
async function gradeCopy(id: string, solved: boolean, edit?: (dir: string) => void): Promise<Grade> {
  const dir = mkdtempSync(join(tmpdir(), `eval-${id}-`));
  try {
    cpSync(join(TASKS, id, "repo"), dir, { recursive: true });
    if (solved) cpSync(join(TASKS, id, "solution"), dir, { recursive: true });
    edit?.(dir);
    return await grade(id, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function selfTest(ids: string[]): Promise<boolean> {
  const jobs: { id: string; run: () => Promise<string | null> }[] = [];
  for (const id of ids) {
    const mutants = ((await import(pathToFileURL(join(TASKS, id, "mutants.mjs")).href)) as { default: Mutant[] }).default;
    if (mutants.length < 8) jobs.push({ id, run: async () => `only ${mutants.length} mutants` });
    jobs.push({
      id,
      run: async () => {
        const g = await gradeCopy(id, true);
        const missed = g.points.filter((p) => !p.ok).map((p) => `${p.name}: ${p.detail}`);
        return g.score === 1 && g.passed ? null : `solution scored ${g.score}\n    ${missed.join("\n    ")}`;
      }
    });
    jobs.push({
      id,
      run: async () => {
        const g = await gradeCopy(id, false);
        return g.passed || g.score > 0.5 ? `the untouched repo scored ${g.score}, passed ${g.passed}` : null;
      }
    });
    for (const m of mutants) {
      jobs.push({
        id,
        run: async () => {
          const point = (await gradeCopy(id, true, m.edit)).points.find((p) => p.name === m.breaks);
          if (!point) return `mutant "${m.name}" names a point that does not exist: ${m.breaks}`;
          return point.ok ? `mutant "${m.name}" was not caught by "${m.breaks}"` : null;
        }
      });
    }
  }
  const problems = new Map<string, string[]>(ids.map((id) => [id, []]));
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let job = jobs[next++]; job; job = jobs[next++]) {
      const problem = await job.run().catch((error: unknown) => String(error));
      if (problem) problems.get(job.id)?.push(problem);
    }
  };
  await Promise.all(Array.from({ length: Math.max(2, cpus().length) }, worker));
  for (const [id, found] of problems) {
    const count = jobs.filter((j) => j.id === id).length - 2;
    console.log(found.length === 0 ? `ok    ${id}: solution 1.0, untouched repo fails, ${count} of ${count} mutants caught` : `FAIL  ${id}\n  ${found.join("\n  ")}`);
  }
  return [...problems.values()].every((found) => found.length === 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [first, second] = process.argv.slice(2);
  if (first === "--self") process.exitCode = (await selfTest(second ? [second] : taskIds())) ? 0 : 1;
  else if (first && second && taskIds().includes(first)) console.log(JSON.stringify(await grade(first, second), null, 2));
  else {
    console.error(`Usage: node evals/grade.ts --self [task] | <task> <dir>\nTasks: ${taskIds().join(", ")}`);
    process.exitCode = 2;
  }
}

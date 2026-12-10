// Seeded-bug run of longrun's own eval suite. For each mutant in evals/mutants.ts it copies the repo to a
// temp dir, applies one text replacement to src, runs the same markscheme suite as `npm run eval` against
// the copy, and records whether the suite failed (caught) or still passed (survived).
// Mutants marked `excluded` (no scenario can reach them, with a written reason and the vitest that covers
// them) are not run and never count as caught; they are listed apart.
// Exit code: 0 when every non-excluded mutant is caught, 1 when one survives or the unmutated suite does not pass.
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MUTANTS } from "../evals/mutants.ts";
import type { Mutant } from "../evals/mutants.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const POOL = 4;
const COPIED = ["src", "evals", "examples", "scripts", "package.json", "tsconfig.json"];

/** Applies a mutant to a file's text. Throws unless the search text occurs exactly once. */
export function applyMutant(m: Mutant, text: string): string {
  const parts = text.split(m.search);
  if (parts.length !== 2) throw new Error(`mutant ${m.id}: search text occurs ${parts.length - 1} times in ${m.file}, expected exactly 1`);
  return parts.join(m.replace);
}

interface Outcome {
  caught: boolean;
  /** markscheme's summary line, or the reason it did not produce one. */
  detail: string;
  seconds: number;
}

function runSuite(dir: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [join(dir, "scripts", "eval.ts")], { cwd: dir, maxBuffer: 64 * 1024 * 1024, timeout: 600_000 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1;
      resolve({ code, out: `${stdout}\n${stderr}` });
    });
  });
}

const summaryOf = (out: string): string => {
  const line = out.split("\n").find((l) => l.startsWith("markscheme:"));
  const counts = out.split("\n").find((l) => /\d+ pass, \d+ fail/.test(l));
  return line !== undefined ? `${line.slice("markscheme: ".length)}${counts !== undefined ? ` (${counts.trim().split("; ").pop()})` : ""}` : "no markscheme summary";
};

function makeCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), "longrun-mutant-"));
  for (const name of COPIED) cpSync(join(root, name), join(dir, name), { recursive: true, filter: (src) => !src.includes(`${join("evals", ".markscheme")}`) });
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  symlinkSync(join(root, ".tools"), join(dir, ".tools"));
  return dir;
}

async function runMutant(m: Mutant): Promise<Outcome> {
  const started = Date.now();
  const dir = makeCopy();
  try {
    const file = join(dir, m.file);
    writeFileSync(file, applyMutant(m, readFileSync(file, "utf8")));
    const { code, out } = await runSuite(dir);
    return { caught: code !== 0, detail: summaryOf(out), seconds: (Date.now() - started) / 1000 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const started = Date.now();
  // Fail before running anything if a mutant no longer applies.
  for (const m of MUTANTS) applyMutant(m, readFileSync(join(root, m.file), "utf8"));

  // The unmutated suite must pass first, otherwise "caught" would mean nothing. This also fetches
  // markscheme into .tools once, so the parallel runs below do not each clone it.
  console.log("Baseline: the unmutated suite...");
  const base = await runSuite(root);
  if (base.code !== 0) {
    console.error(`${base.out}\nThe unmutated suite does not pass, so mutants cannot be judged.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Baseline: ${summaryOf(base.out)}`);

  const excluded = MUTANTS.filter((m) => m.excluded !== undefined);
  const active = MUTANTS.filter((m) => m.excluded === undefined);
  const outcomes = new Map<string, Outcome>();
  const queue = [...active];
  const worker = async (): Promise<void> => {
    for (let m = queue.shift(); m !== undefined; m = queue.shift()) {
      const o = await runMutant(m);
      outcomes.set(m.id, o);
      console.log(`${o.caught ? "caught  " : "SURVIVED"} ${m.id} (${o.seconds.toFixed(0)}s)`);
    }
  };
  await Promise.all(Array.from({ length: POOL }, worker));

  const width = Math.max(...MUTANTS.map((m) => m.id.length));
  console.log(`\n${"mutant".padEnd(width)}  result    suite said`);
  for (const m of active) {
    const o = outcomes.get(m.id) as Outcome;
    console.log(`${m.id.padEnd(width)}  ${(o.caught ? "caught" : "SURVIVED").padEnd(8)}  ${o.detail}`);
  }
  for (const m of excluded) console.log(`${m.id.padEnd(width)}  excluded  ${m.excluded?.reason ?? ""} Covered by ${m.excluded?.coveredBy ?? ""}`);
  const caught = active.filter((m) => outcomes.get(m.id)?.caught).length;
  console.log(`\nmutants: ${caught} of ${active.length} caught, ${excluded.length} excluded (${((Date.now() - started) / 1000).toFixed(0)}s)`);
  const survivors = active.filter((m) => !outcomes.get(m.id)?.caught);
  for (const m of survivors) console.log(`survivor: ${m.id}: ${m.description}`);
  if (survivors.length > 0) process.exitCode = 1;
}

// Imported by the tests without running the suite.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}

// The behaviour checks are in checks.py. This file adds the two about tests and prints the grade.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fail, grader, need, run } from "../lib.mjs";

const here = import.meta.dirname;
const g = grader("code-bugs");
const checked = await run("python3", ["-I", "-B", path.join(here, "checks.py"), g.dir]);
const results = checked.code === 0 ? JSON.parse(checked.out.trim().split("\n").at(-1)) : {};
const names = [...fs.readFileSync(path.join(here, "checks.py"), "utf8").matchAll(/^@check\("(.*)"\)$/gm)].map((m) => m[1]);
for (const name of names) {
  await g.must(name, () => {
    if (results[name] !== null) fail(results[name] ?? `the package does not import: ${checked.err.slice(-300)}`);
  });
}

/** Runs one folder of tests against one version of the package, away from the finished work. */
async function tests(testsFrom, packageFrom) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stockroom-"));
  fs.cpSync(testsFrom, dir, { recursive: true });
  fs.rmSync(path.join(dir, "stockroom"), { recursive: true, force: true });
  fs.cpSync(path.join(packageFrom, "stockroom"), path.join(dir, "stockroom"), { recursive: true });
  const result = await run("python3", ["-m", "unittest"], { cwd: dir });
  fs.rmSync(dir, { recursive: true, force: true });
  return result;
}
await g.must("the tests that were there still pass", async () => {
  const r = await tests(path.join(here, "repo"), g.dir);
  need(r.code === 0, r.err.slice(-300));
});
await g.also("the fixes came with tests that fail without them", async () => {
  const now = await tests(g.dir, g.dir);
  need(now.code === 0, `the tests fail: ${now.err.slice(-300)}`);
  const before = await tests(g.dir, path.join(here, "repo"));
  need(before.code !== 0, "every test also passes on the old code");
});
g.print();

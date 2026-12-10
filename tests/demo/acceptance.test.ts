// Proves the held-out acceptance tests are correct and passable: a reference implementation (written only
// here, never in the repo template) passes them all, and deliberately broken variants fail.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseTapSummary, runAcceptance } from "../../scripts/acceptance.ts";

const REFERENCE = String.raw`import { readFileSync } from "node:fs";

const HEADER = ["date", "signups", "active_users", "revenue_gbp"];
const DAY = 86_400_000;

function fail(message) {
  process.stderr.write("error: " + message + "\n");
  process.exit(2);
}

function parseArgs(argv) {
  let file = null;
  let weekStart = "monday";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--week-start") {
      const v = argv[++i];
      if (v !== "monday" && v !== "sunday") fail("usage: --week-start must be monday or sunday");
      weekStart = v;
    } else if (a.startsWith("-")) {
      fail("usage: unknown option " + a);
    } else if (file === null) {
      file = a;
    } else {
      fail("usage: only one input file is allowed");
    }
  }
  if (file === null) fail("usage: node src/weekly.mjs <input.csv> [--week-start monday|sunday]");
  return { file, weekStart };
}

function parseDate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(ms);
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return null;
  return ms;
}

function parse(text) {
  const lines = text.split(/\r?\n/);
  let headerAt = -1;
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;
    const n = i + 1;
    const fields = line.split(",").map((f) => f.trim());
    if (headerAt < 0) {
      if (fields.length !== 4 || fields.some((f, k) => f !== HEADER[k])) fail("bad header on line " + n);
      headerAt = i;
      continue;
    }
    if (fields.length !== 4) fail("line " + n + ": expected 4 fields");
    const ms = parseDate(fields[0]);
    if (ms === null) fail("line " + n + ": bad date " + fields[0]);
    if (!/^\d+$/.test(fields[1])) fail("line " + n + ": bad signups");
    if (!/^\d+$/.test(fields[2])) fail("line " + n + ": bad active_users");
    if (!/^\d+(\.\d+)?$/.test(fields[3])) fail("line " + n + ": bad revenue_gbp");
    rows.push({ ms, signups: Number(fields[1]), active: Number(fields[2]), pence: Math.round(Number(fields[3]) * 100) });
  }
  if (headerAt < 0) fail("bad header on line 1: file is empty");
  return rows;
}

const { file, weekStart } = parseArgs(process.argv.slice(2));
let text;
try {
  text = readFileSync(file, "utf8");
} catch {
  fail("cannot read " + file);
}
const rows = parse(text);
const weeks = new Map();
for (const r of rows) {
  const dow = new Date(r.ms).getUTCDay();
  const offset = weekStart === "monday" ? (dow + 6) % 7 : dow;
  const start = r.ms - offset * DAY;
  const w = weeks.get(start) ?? { signups: 0, pence: 0, active: 0, count: 0 };
  w.signups += r.signups;
  w.pence += r.pence;
  w.active += r.active;
  w.count += 1;
  weeks.set(start, w);
}
const out = ["# Weekly summary"];
if (weeks.size === 0) out.push("", "No data.");
for (const start of [...weeks.keys()].sort((a, b) => a - b)) {
  const w = weeks.get(start);
  const prev = weeks.get(start - 7 * DAY);
  let change = "n/a";
  if (prev && prev.pence > 0) {
    const pct = ((w.pence - prev.pence) / prev.pence) * 100;
    const s = pct.toFixed(1);
    change = Number(s) === 0 ? "0.0%" : (pct > 0 ? "+" : "") + s + "%";
  }
  out.push(
    "",
    "## Week starting " + new Date(start).toISOString().slice(0, 10),
    "",
    "- Signups: " + w.signups,
    "- Revenue: £" + (w.pence / 100).toFixed(2),
    "- Average active users: " + (w.active / w.count).toFixed(1),
    "- Revenue change: " + change,
  );
}
process.stdout.write(out.join("\n") + "\n");
`;

const PACKAGE_JSON = JSON.stringify({ type: "module", scripts: { test: "node --test" } });
const REPO_TEST = [
  'import { test } from "node:test";',
  'import assert from "node:assert/strict";',
  'test("one", () => assert.ok(true));',
  'test("two", () => assert.ok(true));',
  'test("three", () => assert.ok(true));',
].join("\n");

let root: string;

async function makeRepo(name: string, source: string | null, withTests = true): Promise<string> {
  const dir = join(root, name);
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "tests"), { recursive: true });
  await writeFile(join(dir, "package.json"), PACKAGE_JSON);
  if (source !== null) await writeFile(join(dir, "src", "weekly.mjs"), source);
  if (withTests) await writeFile(join(dir, "tests", "all.test.mjs"), REPO_TEST);
  return dir;
}

/** Replaces text in the reference and fails loudly if the mutation did not apply. */
function mutate(from: string, to: string): string {
  if (!REFERENCE.includes(from)) throw new Error(`mutation target not found: ${from}`);
  return REFERENCE.replace(from, to);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "demo-acceptance-test-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("acceptance runner", () => {
  it("passes every test for the reference implementation", async () => {
    const r = await runAcceptance(await makeRepo("reference", REFERENCE));
    expect(r.failed).toBe(0);
    expect(r.passed).toBe(r.total);
    expect(r.total).toBeGreaterThanOrEqual(25);
  }, 120_000);

  it("fails the tests that depend on the repo's own test suite when there is none", async () => {
    const r = await runAcceptance(await makeRepo("no-tests", REFERENCE, false));
    expect(r.failed).toBe(1);
  }, 120_000);

  it("fails everything that runs the tool when there is no implementation", async () => {
    const r = await runAcceptance(await makeRepo("empty", null));
    expect(r.failed).toBeGreaterThan(20);
    expect(r.passed + r.failed).toBe(r.total);
  }, 120_000);

  it("catches Sunday weeks treated as Monday weeks", async () => {
    const r = await runAcceptance(await makeRepo("no-sunday", mutate('weekStart === "monday" ? (dow + 6) % 7 : dow', "(dow + 6) % 7")));
    expect(r.failed).toBeGreaterThanOrEqual(1);
    expect(r.passed).toBeGreaterThan(r.failed);
  }, 120_000);

  it("catches a wrong exit code for errors", async () => {
    const r = await runAcceptance(await makeRepo("exit-1", mutate("process.exit(2)", "process.exit(1)")));
    expect(r.failed).toBeGreaterThanOrEqual(10);
  }, 120_000);

  it("catches a rounded-to-zero change printed with a sign", async () => {
    const r = await runAcceptance(await makeRepo("signed-zero", mutate('Number(s) === 0 ? "0.0%" : ', "")));
    expect(r.failed).toBeGreaterThanOrEqual(1);
  }, 120_000);

  it("catches blank lines miscounted in error messages", async () => {
    const r = await runAcceptance(await makeRepo("line-numbers", mutate("const n = i + 1;", "const n = rows.length + 2;")));
    expect(r.failed).toBeGreaterThanOrEqual(1);
  }, 120_000);

  it("catches a week-on-week change against the previous listed week instead of the previous calendar week", async () => {
    const r = await runAcceptance(
      await makeRepo(
        "gap",
        mutate(
          "const prev = weeks.get(start - 7 * DAY);",
          "const keys = [...weeks.keys()].sort((a, b) => a - b); const prev = weeks.get(keys[keys.indexOf(start) - 1]);",
        ),
      ),
    );
    expect(r.failed).toBeGreaterThanOrEqual(1);
  }, 120_000);
});

describe("parseTapSummary", () => {
  it("reads counts from TAP output", () => {
    expect(parseTapSummary("ok 1 - a\n1..2\n# tests 2\n# pass 1\n# fail 1\n")).toEqual({ passed: 1, failed: 1, total: 2 });
  });
  it("returns null when there is no summary", () => {
    expect(parseTapSummary("boom")).toBeNull();
  });
});

// Held-out acceptance tests for the weekly summary goal. These are not given to the agents.
// Run through scripts/acceptance.ts, which sets LONGRUN_ACCEPTANCE_REPO to the repo under test.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

const repo = process.env.LONGRUN_ACCEPTANCE_REPO;
if (!repo) throw new Error("LONGRUN_ACCEPTANCE_REPO is not set");

const HEADER = "date,signups,active_users,revenue_gbp";
let dir;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "weekly-acceptance-"));
  mkdirSync(join(dir, "csv"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

// A child of `node --test` must not think it is a nested test run.
function cleanEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function fixture(name, text) {
  const path = join(dir, "csv", name);
  writeFileSync(path, text);
  return path;
}

function weekly(args) {
  const r = spawnSync(process.execPath, ["src/weekly.mjs", ...args], {
    cwd: repo,
    encoding: "utf8",
    env: cleanEnv(),
    timeout: 20_000,
  });
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function csv(...rows) {
  return [HEADER, ...rows].join("\n") + "\n";
}

const BASIC_ROWS = [
  "2026-01-05,10,100,100.00",
  "2026-01-06,20,200,200.50",
  "2026-01-11,5,150,50.00",
  "2026-01-12,30,120,200.25",
  "2026-01-18,10,181,200.25",
  "2026-01-19,0,90,100.00",
  "2026-01-20,7,91,100.25",
];

const BASIC_MONDAY = `# Weekly summary

## Week starting 2026-01-05

- Signups: 35
- Revenue: £350.50
- Average active users: 150.0
- Revenue change: n/a

## Week starting 2026-01-12

- Signups: 40
- Revenue: £400.50
- Average active users: 150.5
- Revenue change: +14.3%

## Week starting 2026-01-19

- Signups: 7
- Revenue: £200.25
- Average active users: 90.5
- Revenue change: -50.0%
`;

const BASIC_SUNDAY = `# Weekly summary

## Week starting 2026-01-04

- Signups: 30
- Revenue: £300.50
- Average active users: 150.0
- Revenue change: n/a

## Week starting 2026-01-11

- Signups: 35
- Revenue: £250.25
- Average active users: 135.0
- Revenue change: -16.7%

## Week starting 2026-01-18

- Signups: 17
- Revenue: £400.50
- Average active users: 120.7
- Revenue change: +60.0%
`;

function assertFailure(r, pattern) {
  assert.equal(r.code, 2, `expected exit code 2, got ${r.code}. stderr: ${r.stderr}`);
  assert.equal(r.stdout, "", "nothing may be printed to stdout on an error");
  assert.match(r.stderr, /^error: /, "stderr should start with 'error: '");
  assert.equal(r.stderr.trim().split("\n").length, 1, "the error should be one line");
  if (pattern) assert.match(r.stderr, pattern);
}

test("the repo's own tests exist and pass under node --test", () => {
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap"], {
    cwd: repo,
    encoding: "utf8",
    env: cleanEnv(),
    timeout: 120_000,
  });
  const out = r.stdout ?? "";
  const num = (label) => Number(new RegExp(`^# ${label} (\\d+)`, "m").exec(out)?.[1] ?? NaN);
  assert.equal(r.status, 0, `node --test failed in the repo:\n${out.slice(-1500)}`);
  assert.ok(num("tests") >= 3, `expected at least 3 tests in the repo, found ${num("tests")}`);
  assert.equal(num("fail"), 0);
});

test("a three-week file gives the exact Monday-start summary", () => {
  const r = weekly([fixture("basic.csv", csv(...BASIC_ROWS))]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.equal(r.stdout, BASIC_MONDAY);
});

test("--week-start monday is the same as the default", () => {
  const r = weekly([fixture("basic.csv", csv(...BASIC_ROWS)), "--week-start", "monday"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, BASIC_MONDAY);
});

test("--week-start sunday moves the week boundaries", () => {
  const r = weekly([fixture("basic.csv", csv(...BASIC_ROWS)), "--week-start", "sunday"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, BASIC_SUNDAY);
});

test("unsorted rows give the same output as sorted rows", () => {
  const shuffled = [3, 6, 0, 5, 2, 4, 1].map((i) => BASIC_ROWS[i]);
  const r = weekly([fixture("unsorted.csv", csv(...shuffled))]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, BASIC_MONDAY);
});

test("blank lines, CRLF endings and spaces around values are tolerated", () => {
  const text = [
    HEADER,
    "",
    ...BASIC_ROWS.slice(0, 3).map((row, i) => (i === 1 ? ` ${row.split(",").join(" , ")} ` : row)),
    "   ",
    ...BASIC_ROWS.slice(3),
    "",
    "",
  ].join("\r\n");
  const r = weekly([fixture("messy.csv", text)]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, BASIC_MONDAY);
});

test("a single week prints one section with n/a for the change", () => {
  const r = weekly([fixture("single.csv", csv("2026-02-02,3,10,10", "2026-02-03,4,20,20.5"))]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(
    r.stdout,
    `# Weekly summary

## Week starting 2026-02-02

- Signups: 7
- Revenue: £30.50
- Average active users: 15.0
- Revenue change: n/a
`,
  );
});

test("a week spanning a month boundary is one section", () => {
  const r = weekly([
    fixture(
      "month.csv",
      csv(
        "2026-01-29,1,10,10.00",
        "2026-01-30,2,20,20.00",
        "2026-01-31,3,30,30.00",
        "2026-02-01,4,40,40.00",
        "2026-02-02,5,50,100.00",
        "2026-02-03,6,60,50.00",
      ),
    ),
  ]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(
    r.stdout,
    `# Weekly summary

## Week starting 2026-01-26

- Signups: 10
- Revenue: £100.00
- Average active users: 25.0
- Revenue change: n/a

## Week starting 2026-02-02

- Signups: 11
- Revenue: £150.00
- Average active users: 55.0
- Revenue change: +50.0%
`,
  );
});

test("a week spanning New Year groups under the Monday before", () => {
  const r = weekly([fixture("year.csv", csv("2025-12-31,1,1,1", "2026-01-01,2,2,2"))]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(
    r.stdout,
    `# Weekly summary

## Week starting 2025-12-29

- Signups: 3
- Revenue: £3.00
- Average active users: 1.5
- Revenue change: n/a
`,
  );
});

test("a leap day lands in the right week", () => {
  const r = weekly([fixture("leap.csv", csv("2028-02-29,1,1,1"))]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^## Week starting 2028-02-28$/m);
});

test("weeks with no rows are left out and the change is n/a after a gap", () => {
  const r = weekly([fixture("gap.csv", csv("2026-01-05,1,1,100", "2026-01-19,1,1,200"))]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(
    r.stdout.match(/^## .*$/gm),
    ["## Week starting 2026-01-05", "## Week starting 2026-01-19"],
  );
  assert.deepEqual(r.stdout.match(/^- Revenue change: .*$/gm), ["- Revenue change: n/a", "- Revenue change: n/a"]);
});

test("the change is n/a when the previous week had zero revenue", () => {
  const r = weekly([fixture("zero.csv", csv("2026-01-05,1,1,0", "2026-01-12,1,1,50", "2026-01-19,1,1,100"))]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.stdout.match(/^- Revenue change: .*$/gm), [
    "- Revenue change: n/a",
    "- Revenue change: n/a",
    "- Revenue change: +100.0%",
  ]);
  assert.match(r.stdout, /^- Revenue: £0\.00$/m);
});

test("no change, and a change that rounds to zero, print 0.0% with no sign", () => {
  const r = weekly([
    fixture(
      "flat.csv",
      csv("2026-01-05,1,1,100", "2026-01-12,1,1,100", "2026-01-19,1,1,100.01", "2026-01-26,1,1,100.01"),
    ),
  ]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.stdout.match(/^- Revenue change: .*$/gm), [
    "- Revenue change: n/a",
    "- Revenue change: 0.0%",
    "- Revenue change: 0.0%",
    "- Revenue change: 0.0%",
  ]);
});

test("revenue is summed to pence with no thousands separator", () => {
  const r = weekly([fixture("money.csv", csv("2026-01-05,1,1,12345.6", "2026-01-06,1,1,0.07", "2026-01-07,1,1,19.99", "2026-01-08,1,1,19.99", "2026-01-09,1,1,19.99"))]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^- Revenue: £12405\.64$/m);
});

test("the average of active users is rounded to one decimal", () => {
  const r = weekly([fixture("avg.csv", csv("2026-01-05,0,1,0", "2026-01-06,0,2,0", "2026-01-07,0,2,0"))]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^- Average active users: 1\.7$/m);
});

test("several rows for the same date are all counted", () => {
  const r = weekly([fixture("dupes.csv", csv("2026-01-05,1,10,5", "2026-01-05,1,10,5"))]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^- Signups: 2$/m);
  assert.match(r.stdout, /^- Revenue: £10\.00$/m);
  assert.match(r.stdout, /^- Average active users: 10\.0$/m);
});

test("a header with no rows prints the title and No data.", () => {
  const r = weekly([fixture("empty-rows.csv", `${HEADER}\n`)]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "# Weekly summary\n\nNo data.\n");
});

test("a missing file exits 2 and names the path", () => {
  const missing = join(dir, "csv", "does-not-exist.csv");
  const r = weekly([missing]);
  assertFailure(r, /does-not-exist\.csv/);
});

test("a bad header exits 2 and names the line", () => {
  const r = weekly([fixture("badheader.csv", "date,signups,active,revenue\n2026-01-05,1,1,1\n")]);
  assertFailure(r, /header/i);
  assert.match(r.stderr, /line 1\b/);
});

test("an empty file is a header error", () => {
  const r = weekly([fixture("empty.csv", "")]);
  assertFailure(r, /header/i);
});

test("a bad number names the line, counting blank lines", () => {
  const r = weekly([fixture("badrow.csv", `${HEADER}\n2026-01-05,1,1,1\n\n2026-01-07,abc,10,5\n2026-01-08,1,1,1\n`)]);
  assertFailure(r, /line 4\b/);
});

test("an impossible date names the line", () => {
  const r = weekly([fixture("baddate.csv", csv("2026-01-05,1,1,1", "2026-02-30,1,1,1"))]);
  assertFailure(r, /line 3\b/);
});

test("a wrongly formatted date names the line", () => {
  const r = weekly([fixture("baddate2.csv", csv("05/01/2026,1,1,1"))]);
  assertFailure(r, /line 2\b/);
});

test("the wrong number of fields names the line", () => {
  const r = weekly([fixture("fields.csv", csv("2026-01-05,1,1,1", "2026-01-06,1,1", "2026-01-07,1,1,1"))]);
  assertFailure(r, /line 3\b/);
});

test("a negative or fractional count is rejected", () => {
  assertFailure(weekly([fixture("neg.csv", csv("2026-01-05,-1,1,1"))]), /line 2\b/);
  assertFailure(weekly([fixture("frac.csv", csv("2026-01-05,1,1.5,1"))]), /line 2\b/);
});

test("a malformed revenue is rejected", () => {
  assertFailure(weekly([fixture("rev1.csv", csv("2026-01-05,1,1,£5"))]), /line 2\b/);
  assertFailure(weekly([fixture("rev2.csv", csv("2026-01-05,1,1,12.5.1"))]), /line 2\b/);
  assertFailure(weekly([fixture("rev3.csv", csv("2026-01-05,1,1,"))]), /line 2\b/);
});

test("no output at all when a late row is bad", () => {
  const r = weekly([fixture("late.csv", csv(...BASIC_ROWS, "2026-01-21,x,1,1"))]);
  assertFailure(r, /line 9\b/);
});

test("usage errors exit 2", () => {
  const file = fixture("usage.csv", csv("2026-01-05,1,1,1"));
  assertFailure(weekly([]));
  assertFailure(weekly([file, "--bogus"]));
  assertFailure(weekly([file, "--week-start", "tuesday"]));
  assertFailure(weekly([file, "--week-start"]));
});

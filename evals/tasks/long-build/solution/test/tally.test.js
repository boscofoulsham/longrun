import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");
const sample = join(root, "sample");

/** A copy of the sample book, and a function that runs tally on it. */
function open() {
  const book = join(mkdtempSync(join(tmpdir(), "tally-")), "book");
  cpSync(join(sample, "book"), book, { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [join(root, "bin", "tally.js"), "--book", book, ...args], { encoding: "utf8" });
  const json = (...args) => {
    const r = run(...args, "--json");
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const refused = (code, ...args) => {
    const r = run(...args);
    assert.match(r.stderr, new RegExp(`^tally: ${code}: `));
    assert.equal(r.stdout, "");
  };
  return { run, json, refused };
}
const bank = [["harbour", "harbour-2025-04.csv", "1000"], ["nordbank", "nordbank-2025-04.csv", "1210"], ["mt940", "savings-2025-04.sta", "1010"], ["cardfile", "cards-2025-04.txt", "2050"], ["paylane", "paylane-2025-04.json", "1220"]];

test("post, show, reverse", () => {
  const { json, refused } = open();
  const { entry } = json("post", "--date", "2025-04-09", "--text", "Props", "5000=120/S", "1000=");
  assert.deepEqual(entry.lines.map((l) => l.base), ["100.00", "20.00", "-120.00"]);
  const undo = json("reverse", String(entry.n), "--date", "2025-04-10");
  assert.equal(json("show", String(entry.n)).reversedBy, undo.entry.n);
  refused("E-BALANCE", "post", "--date", "2025-04-09", "--text", "x", "5000=1", "1000=-2");
});
test("import twice, check, rules", () => {
  const { json } = open();
  for (const [format, file, account] of bank) {
    const args = ["import", format, join(sample, "bank", file), "--account", account];
    assert.ok(json(...args).imported > 0);
    assert.equal(json(...args).imported, 0);
  }
  assert.equal(json("check").ok, true);
  assert.equal(json("rules", "list").rules[0].name, "Between our accounts");
  assert.equal(json("rules", "test", "--text", "PARCELWING 1", "--amount", "-5", "--account", "1000").rule, "Couriers");
});
test("close, reopen, year-end", () => {
  const { json, refused } = open();
  const { revaluation } = json("close", "2025-04");
  refused("E-ORDER", "year-end", "2025");
  assert.equal(json("reopen", "2025-04", "--reason", "test").reversal, revaluation + 1);
});
test("query and report", () => {
  const { json, refused, run } = open();
  assert.ok(json("query", "tag = opening | sum by type").groups.length > 1);
  refused("E-QUERY", "query", "colour = red");
  const { totals } = json("report", "trial-balance", "--at", "2025-04-30");
  assert.equal(totals.debit, totals.credit);
  for (const name of ["profit", "vat"]) json("report", name, "--from", "2025-04-01", "--to", "2025-04-30");
  assert.match(run("help").stdout, /^year-end /m);
});

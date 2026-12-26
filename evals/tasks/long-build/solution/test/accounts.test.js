import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

const bin = join(import.meta.dirname, "..", "bin", "tally.js");

test("accounts lists the chart in code order", () => {
  const book = mkdtempSync(join(tmpdir(), "tally-"));
  writeFileSync(join(book, "book.json"), JSON.stringify({ name: "Test", base: "GBP", yearStart: "04", firstMonth: "2025-04", closedTo: null, yearsClosed: [], reopened: [], accounts: { suspense: "9999", rounding: "7900", fx: "7910", retained: "3100", vatInput: "1500", vatOutput: "2200" } }));
  writeFileSync(join(book, "accounts.csv"), "code,name,type,currency,status\n1000,Harbour current account,asset,GBP,open\n4000,Kiln sales,income,GBP,open\n");
  const r = spawnSync(process.execPath, [bin, "--book", book, "accounts"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "1000  Harbour current account  asset  GBP  open\n4000  Kiln sales  income  GBP  open\n");
});

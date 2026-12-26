import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../src/cli.js";

function invoice(...argv) {
  const out = [];
  const err = [];
  const code = main(["invoice", ...argv], { out: (t) => out.push(t), err: (t) => err.push(t), now: new Date("2026-04-01T09:00:00Z") });
  return { code, out: out.join("\n"), err };
}

test("one member's invoice on screen", () => {
  assert.equal(
    invoice("--month", "2026-03", "--member", "m-012").out,
    [
      "INV-202603-012  Ana Ibbotson  issued 1 Apr 2026  due 15 Apr 2026",
      "  3 Mar 2026  F-0101  Glaze, 4 shelves  £16.00",
      "  9 Mar 2026  F-0117  Bisque, 1 shelf  £3.08",
      "  Net £19.08  VAT £3.82  Total £22.90"
    ].join("\n")
  );
});

test("everybody, as JSON, with a warning for the unfinished firing", () => {
  const { out, err } = invoice("--month", "2026-03", "--json");
  assert.deepEqual(JSON.parse(out).map((i) => [i.member, i.net]), [["M-031", 1200], ["M-007", 2325], ["M-012", 1908], ["M-044", 517]]);
  assert.deepEqual(err, ["kiln invoice: warning: F-0140 is not finished and was left out"]);
});

test("nothing to bill, and a month that does not exist", () => {
  assert.equal(invoice("--month", "2025-11").out, "No invoices for 2025-11.");
  assert.equal(invoice("--month", "2025-11", "--json").out, "[]");
  assert.equal(invoice("--month", "2026-13").code, 2);
});

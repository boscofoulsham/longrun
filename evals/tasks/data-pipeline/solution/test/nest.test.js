import assert from "node:assert/strict";
import { test } from "node:test";
import { germanPence, nest } from "../src/sellers/nest.js";
import { shows } from "./shows.js";

test("German amounts", () => {
  assert.equal(germanPence("1.234,50"), 123450);
  assert.equal(germanPence("12.20"), null);
});

test("notes with line breaks, Berlin time, fees and line numbers", () => {
  const text = '\uFEFFa\nb\nBuchung;Zeit;Titel;Karten;Betrag;Status;Notiz\n1;03.11.2026 00:30; hamlet  2026;1;12,20;ok;"a\nb"\n2;31.11.2026 12:00;Hamlet;1;1,00;ok;\nSumme;;;;;;\n';
  const { sales, rejects } = nest.read([{ name: "nest-1.csv", text }], shows);
  assert.deepEqual(sales, [{ ref: "1", kind: "sale", sold_at: "2026-11-02 23:30", show: "HAML", tickets: 1, net_pence: 1128 }]);
  assert.deepEqual(rejects, [{ file: "nest-1.csv", line: 6, reason: "bad-date" }]);
});

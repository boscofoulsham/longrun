import assert from "node:assert/strict";
import { test } from "node:test";
import { boxoffice } from "../src/sellers/boxoffice.js";
import { shows } from "./shows.js";

const file = (run, total) => ({
  name: `BOX_${run}.txt`,
  text: `H0000010${run}20261108\nS00000001202611032430HAML00200002500 x\nR00000002202611041200HAML00100001250-\nT000002${total} \n`
});

test("late hours, refunds, and the highest run that adds up", () => {
  const { sales, rejects } = boxoffice.read([file(1, "0000001250"), file(2, "0000009999")], shows);
  assert.deepEqual(sales.map((s) => [s.sold_at, s.tickets, s.net_pence]), [["2026-11-04 00:30", 2, 2500], ["2026-11-04 12:00", -1, -1250]]);
  assert.deepEqual(rejects, [{ file: "BOX_2.txt", line: 4, reason: "bad-total" }]);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { report } from "../src/report.js";
import { shows } from "./shows.js";

test("weeks start on Monday, the best show comes first, then the total", () => {
  const sale = (sold_at, show, net_pence) => ({ seller: "nest", sold_at, show, tickets: 1, net_pence });
  const rows = report([sale("2026-11-08 23:59", "HAML", 100), sale("2026-11-02 00:00", "MICE", 200), sale("2026-11-09 00:00", "HAML", 5)], shows);
  assert.deepEqual(rows.map((r) => [r.week, r.show, r.total_pence]), [
    ["2026-11-02", "MICE", 200], ["2026-11-02", "HAML", 100], ["2026-11-02", "TOTAL", 300], ["2026-11-09", "HAML", 5], ["2026-11-09", "TOTAL", 5]
  ]);
});

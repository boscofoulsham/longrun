import assert from "node:assert/strict";
import { test } from "node:test";
import { sidecurtain } from "../src/sellers/sidecurtain.js";
import { shows } from "./shows.js";

test("events in any order, twice, and for an unknown order", () => {
  const event = (n, type, at, order, more) => JSON.stringify({ event: `e${n}`, type: `order.${type}`, at, order, ...more });
  const text = [
    event(3, "cancelled", "2026-07-02T10:00:00Z", "A"),
    event(2, "changed", "2026-07-01T23:40:00Z", "A", { tickets: 3 }),
    event(1, "created", "2026-07-01T23:30:00Z", "A", { show: "Hamlet", tickets: 1, price: "10.00" }),
    event(1, "created", "2026-07-01T23:30:00Z", "A", { show: "Hamlet", tickets: 1, price: "10.00" }),
    event(4, "cancelled", "2026-07-01T23:30:00Z", "B")
  ].join("\n");
  const { sales, rejects } = sidecurtain.read([{ name: "sidecurtain-1.jsonl", text }], shows);
  assert.deepEqual(sales.map((s) => [s.kind, s.sold_at, s.tickets, s.net_pence]), [["sale", "2026-07-02 00:30", 3, 2865], ["refund", "2026-07-02 11:00", -3, -3000]]);
  assert.deepEqual(rejects, [{ file: "sidecurtain-1.jsonl", line: 5, reason: "unknown-order" }]);
});

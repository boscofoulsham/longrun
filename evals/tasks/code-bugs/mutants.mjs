// Each one leaves or adds one difference from the spec. `breaks` is the point that must catch it.
import { remove, swap } from "../lib.mjs";

const room = "stockroom/room.py";
const dates = "stockroom/dates.py";
const saving = "stockroom/saving.py";
export default [
  { name: "merges batches by code", breaks: "same batch code with another date is a separate batch", edit: swap(room, "known.code == batch and known.best_before == best_before", "known.code == batch") },
  { name: "more than two days", breaks: "two days before best-before can still be promised", edit: swap(dates, ">= timedelta", "> timedelta") },
  { name: "ties by batch code", breaks: "equal dates go in the order first received", edit: swap(dates, "batch.seq", "batch.code") },
  { name: "forgets emptied batches", breaks: "an emptied batch keeps its place in the queue", edit: swap(room, 'reservation.status = "shipped"', 'reservation.status = "shipped"\n        self._state.batches = [b for b in self._state.batches if b.qty > 0]') },
  { name: "one moment too long", breaks: "a reservation is over at the exact minute", edit: swap(dates, "now >= res", "now > res") },
  { name: "checks lines one by one", breaks: "lines for one SKU count together, and failure changes nothing", edit: swap(room, "for sku, wanted in totals.items():", "for sku, wanted in [(line.sku, line.qty) for line in lines]:") },
  { name: "compares lines as typed", breaks: "the same request in another arrangement is the same request", edit: swap(room, "_totals(known.lines) != totals", "known.lines != lines") },
  { name: "no sweep in reserve", breaks: "an order that ran out can be reserved afresh", edit: swap(room, "        self._sweep()\n        totals", "        totals") },
  { name: "no sweep in ship", breaks: "an order that ran out cannot be shipped", edit: swap(room, /(def ship[^\n]*\n) {8}self\._sweep\(\)\n/, "$1") },
  { name: "no sweep in report", breaks: "the report does not count reservations that ran out", edit: swap(room, /(def report[^\n]*\n) {8}self\._sweep\(\)\n/, "$1") },
  { name: "saves without seconds", breaks: "saving keeps the queue order and exact expiry", edit: swap(saving, "expires_at.isoformat()", 'expires_at.isoformat(timespec="minutes")') },
  { name: "forgets shipped orders when saving", breaks: "saving keeps shipped orders and pick dates", edit: swap(saving, "for r in state.orders.values()", 'for r in state.orders.values() if r.status != "shipped"') },
  { name: "hands out its own list", breaks: "what is returned or passed in belongs to the caller", edit: swap(room, "return list(reservation.picks)", "return reservation.picks") },
  { name: "old files do not load", breaks: "files saved by the old version still load", edit: swap(saving, "    if rest:\n", "    if True:\n") },
  { name: "drops short-dated stock from orders", breaks: "held stock can ship after it becomes short-dated", edit: swap(room, "            batch = self._batch(pick)\n", "            batch = self._batch(pick)\n            if not can_promise(batch.best_before, self._clock()):\n                raise NotReserved(order_id)\n") },
  { name: "changes an exception", breaks: "the tests that were there still pass", edit: swap("stockroom/errors.py", "self.wanted = wanted", "self.requested = wanted") },
  { name: "no new tests", breaks: "the fixes came with tests that fail without them", edit: remove("tests/test_spec.py") }
];

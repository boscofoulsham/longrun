"""Behaviour checks for the finished package. Prints {name: null or what went wrong}. Each check stands alone."""

import json
import sys
from datetime import date, datetime, timedelta, timezone

sys.path.insert(0, sys.argv[1])
from stockroom import Conflict, Line, NotReserved, OutOfStock, Pick, Stockroom  # noqa: E402

START = datetime(2026, 5, 4, 9, 0, 40, tzinfo=timezone.utc)
CHECKS = {}


def check(name):
    def keep(function):
        CHECKS[name] = function
        return function

    return keep


class World:
    def __init__(self, *stock):
        self.now = START
        self.room = Stockroom(self.clock)
        for item in stock:
            self.room.receive(*item)

    def clock(self):
        return self.now

    def forward(self, **kwargs):
        self.now += timedelta(**kwargs)

    def reload(self):
        self.room = Stockroom.from_json(self.room.to_json(), self.clock)

    def row(self, sku):
        return next((r for r in self.room.report() if r["sku"] == sku), None)


def same(actual, expected, label):
    assert actual == expected, f"{label}: expected {expected!r}, got {actual!r}"


def raises(kind, function, *args):
    try:
        got = function(*args)
    except kind as error:
        return error
    raise AssertionError(f"expected {kind.__name__}, got {got!r}")


def taken(picks):
    return [(p.batch, p.best_before, p.qty) for p in picks]


@check("same batch code with another date is a separate batch")
def _():
    may, june = date(2026, 5, 30), date(2026, 6, 30)
    w = World(("OAT", 4, "A1", june), ("OAT", 4, "A1", may), ("OAT", 1, "A1", june))
    same(taken(w.room.reserve("o1", [Line("OAT", 6)]).picks), [("A1", may, 4), ("A1", june, 2)], "picks")
    w.room.ship("o1")
    same(w.row("OAT"), {"sku": "OAT", "on_hand": 3, "held": 0, "available": 3}, "report after shipping")
    same(taken(w.room.reserve("o2", [Line("OAT", 3)]).picks), [("A1", june, 3)], "what is left")


@check("two days before best-before can still be promised")
def _():
    w = World(("OAT", 1, "A", date(2026, 5, 5)), ("OAT", 2, "B", date(2026, 5, 6)), ("OAT", 4, "C", date(2026, 5, 7)))
    same(w.room.available("OAT"), 6, "available")
    same(w.row("OAT"), {"sku": "OAT", "on_hand": 7, "held": 0, "available": 6}, "report")
    same(taken(w.room.reserve("o1", [Line("OAT", 3)]).picks), [("B", date(2026, 5, 6), 2), ("C", date(2026, 5, 7), 1)], "picks")


@check("equal dates go in the order first received")
def _():
    day = date(2026, 6, 1)
    w = World(("OAT", 1, "Z", None), ("OAT", 1, "M", None), ("OAT", 2, "Y", day), ("OAT", 2, "B", day), ("OAT", 1, "Y", day))
    same([p.batch for p in w.room.reserve("o1", [Line("OAT", 7)]).picks], ["Y", "B", "Z", "M"], "batches")


@check("an emptied batch keeps its place in the queue")
def _():
    w = World(("OAT", 1, "Z1", None), ("OAT", 5, "A1", None))
    w.room.reserve("o1", [Line("OAT", 1)])
    w.room.ship("o1")
    w.room.receive("OAT", 1, "Z1", None)
    same([p.batch for p in w.room.reserve("o2", [Line("OAT", 2)]).picks], ["Z1", "A1"], "batches")


@check("a reservation is over at the exact minute")
def _():
    w = World(("OAT", 5, "A", None))
    w.room.reserve("o1", [Line("OAT", 5)], 10)
    w.forward(minutes=10, seconds=-1)
    same(w.room.available("OAT"), 0, "a second early")
    w.forward(seconds=1)
    same(w.room.available("OAT"), 5, "at the moment")


@check("lines for one SKU count together, and failure changes nothing")
def _():
    w = World(("OAT", 5, "A", None), ("SALT", 5, "S", None))
    before = w.room.report()
    error = raises(OutOfStock, w.room.reserve, "o1", [Line("SALT", 1), Line("OAT", 3), Line("OAT", 3)])
    same((error.sku, error.available), ("OAT", 5), "the error")
    same(w.room.report(), before, "report after the failure")
    raises(NotReserved, w.room.ship, "o1")
    same(sum(p.qty for p in w.room.reserve("o1", [Line("OAT", 3), Line("OAT", 2)]).picks), 5, "exactly enough")


@check("the same request in another arrangement is the same request")
def _():
    w = World(("OAT", 9, "A", None), ("SALT", 9, "S", None))
    first = w.room.reserve("o1", [Line("OAT", 3), Line("SALT", 1)])
    expires = first.expires_at
    w.forward(minutes=5)
    again = w.room.reserve("o1", [Line("SALT", 1), Line("OAT", 1), Line("OAT", 2)])
    same((again.expires_at, w.room.available("OAT")), (expires, 6), "expiry and stock")
    raises(Conflict, w.room.reserve, "o1", [Line("OAT", 3)])
    raises(Conflict, w.room.reserve, "o1", [Line("OAT", 3), Line("SALT", 2)])


@check("an order that ran out can be reserved afresh")
def _():
    w = World(("OAT", 5, "A", None))
    w.room.reserve("o1", [Line("OAT", 5)], 10)
    w.forward(minutes=20)
    fresh = w.room.reserve("o1", [Line("OAT", 5)], 10)
    same(fresh.expires_at, w.now + timedelta(minutes=10), "new expiry")
    w.forward(minutes=20)
    w.room.reserve("o1", [Line("OAT", 2)], 10)
    same(w.row("OAT"), {"sku": "OAT", "on_hand": 5, "held": 2, "available": 3}, "report")


@check("an order that ran out cannot be shipped")
def _():
    w = World(("OAT", 5, "A", None))
    w.room.reserve("o1", [Line("OAT", 5)], 10)
    w.forward(minutes=20)
    raises(NotReserved, w.room.ship, "o1")
    w.room.release("o1")
    same(w.row("OAT"), {"sku": "OAT", "on_hand": 5, "held": 0, "available": 5}, "report")


@check("the report does not count reservations that ran out")
def _():
    w = World(("OAT", 5, "A", None))
    w.room.reserve("o1", [Line("OAT", 4)], 10)
    w.forward(minutes=20)
    same(w.room.report(), [{"sku": "OAT", "on_hand": 5, "held": 0, "available": 5}], "report")


@check("the report keeps SKUs that have sold out")
def _():
    w = World(("OAT", 5, "A", None), ("BEAN", 1, "B", None))
    w.room.reserve("o1", [Line("OAT", 5)])
    w.room.ship("o1")
    expected = [{"sku": "BEAN", "on_hand": 1, "held": 0, "available": 1}, {"sku": "OAT", "on_hand": 0, "held": 0, "available": 0}]
    same(w.room.report(), expected, "report")
    w.reload()
    same(w.room.report(), expected, "report after saving")


@check("a shipped order cannot be released or reserved again")
def _():
    w = World(("OAT", 5, "A", None))
    w.room.reserve("o1", [Line("OAT", 2)])
    w.room.ship("o1")
    raises(Conflict, w.room.release, "o1")
    raises(Conflict, w.room.reserve, "o1", [Line("OAT", 2)])
    same(w.row("OAT"), {"sku": "OAT", "on_hand": 3, "held": 0, "available": 3}, "report")


@check("saving keeps the queue order and exact expiry")
def _():
    w = World(("OAT", 1, "Z", None), ("OAT", 1, "A", None))
    w.room.reserve("o0", [Line("OAT", 1)], 10)
    w.room.release("o0")
    w.reload()
    held = w.room.reserve("o1", [Line("OAT", 1)], 10)
    same(held.picks[0].batch, "Z", "first batch")
    w.reload()
    w.forward(minutes=10, seconds=-1)
    same(w.room.available("OAT"), 1, "a second before it runs out")
    same(w.room.reserve("o1", [Line("OAT", 1)]).expires_at, held.expires_at, "expiry")


@check("saving keeps shipped orders and pick dates")
def _():
    day = date(2026, 6, 1)
    w = World(("OAT", 5, "A", day))
    w.room.reserve("o1", [Line("OAT", 2)])
    w.room.reserve("o2", [Line("OAT", 1)])
    first = list(w.room.ship("o1"))
    w.reload()
    same(w.room.ship("o1"), first, "picks of the shipped order")
    raises(Conflict, w.room.release, "o1")
    same(w.room.ship("o2"), [Pick("OAT", "A", 1, day)], "picks of the held order")
    same(w.row("OAT")["on_hand"], 2, "on hand")


@check("what is returned or passed in belongs to the caller")
def _():
    w = World(("OAT", 5, "A", None))
    lines = [Line("OAT", 2)]
    held = w.room.reserve("o1", lines)
    lines.append(Line("OAT", 1))
    held.picks.clear()
    held.lines.clear()
    w.room.reserve("o1", [Line("OAT", 2)]).picks.clear()
    first = w.room.ship("o1")
    same([p.qty for p in first], [2], "picks")
    first.clear()
    same([p.qty for p in w.room.ship("o1")], [2], "picks the second time")
    w.room.report()[0]["on_hand"] = 99
    same(w.row("OAT")["on_hand"], 3, "on hand")


@check("held stock can ship after it becomes short-dated")
def _():
    w = World(("OAT", 5, "A", date(2026, 5, 7)))
    w.room.reserve("o1", [Line("OAT", 2)], 60 * 24 * 7)
    w.forward(days=2)
    same(w.row("OAT"), {"sku": "OAT", "on_hand": 5, "held": 2, "available": 0}, "report")
    same(taken(w.room.ship("o1")), [("A", date(2026, 5, 7), 2)], "picks")


@check("files saved by the old version still load")
def _():
    text = json.dumps({
        "version": 2,
        "batches": [
            {"sku": "OAT", "code": "A1", "best_before": "2026-06-01", "qty": 10, "held": 3},
            {"sku": "SALT", "code": "S1", "best_before": None, "qty": 5, "held": 0},
        ],
        "orders": [{"order_id": "o1", "lines": [["OAT", 3]], "picks": [["OAT", "A1", 3]], "expires_at": "2026-05-04T09:30+00:00", "status": "held"}],
    })
    w = World()
    w.room = Stockroom.from_json(text, w.clock)
    same(w.row("OAT"), {"sku": "OAT", "on_hand": 10, "held": 3, "available": 7}, "report")
    w.room.ship("o1")
    same(w.row("OAT"), {"sku": "OAT", "on_hand": 7, "held": 0, "available": 7}, "report after shipping")


result = {}
for name, function in CHECKS.items():
    try:
        function()
        result[name] = None
    except Exception as error:  # noqa: BLE001
        result[name] = f"{type(error).__name__}: {error}"[:300]
print(json.dumps(result))

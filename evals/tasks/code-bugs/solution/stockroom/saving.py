import json
from datetime import date, datetime

from .models import Batch, Line, Pick, Reservation, State


def _day(value):
    return None if value is None else date.fromisoformat(value)


def dump(state: State) -> str:
    return json.dumps(
        {
            "version": 3,
            "batches": [
                {"sku": b.sku, "code": b.code, "best_before": b.best_before and b.best_before.isoformat(), "qty": b.qty, "held": b.held}
                for b in sorted(state.batches, key=lambda b: b.seq)
            ],
            "orders": [
                {
                    "order_id": r.order_id,
                    "lines": [[line.sku, line.qty] for line in r.lines],
                    "picks": [[p.sku, p.batch, p.qty, p.best_before and p.best_before.isoformat()] for p in r.picks],
                    "expires_at": r.expires_at.isoformat(),
                    "status": r.status,
                }
                for r in state.orders.values()
            ],
        },
        indent=2,
    )


def _pick(state: State, sku, batch, qty, *rest) -> Pick:
    """Version 2 files leave out the date. In those a batch code was unique within a SKU, so the batch knows it."""
    if rest:
        return Pick(sku, batch, qty, _day(rest[0]))
    return Pick(sku, batch, qty, next((b.best_before for b in state.batches if b.sku == sku and b.code == batch), None))


def load(text: str) -> State:
    data = json.loads(text)
    state = State()
    for b in data["batches"]:
        state.seq += 1
        state.batches.append(Batch(b["sku"], b["code"], _day(b["best_before"]), state.seq, b["qty"], b["held"]))
    for r in data["orders"]:
        state.orders[r["order_id"]] = Reservation(
            r["order_id"],
            [Line(sku, qty) for sku, qty in r["lines"]],
            [_pick(state, *p) for p in r["picks"]],
            datetime.fromisoformat(r["expires_at"]),
            r["status"],
        )
    return state

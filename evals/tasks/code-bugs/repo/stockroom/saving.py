import json
from datetime import date, datetime

from .models import Batch, Line, Pick, Reservation, State


def _day(value):
    return None if value is None else date.fromisoformat(value)


def dump(state: State) -> str:
    return json.dumps(
        {
            "version": 2,
            "batches": [
                {"sku": b.sku, "code": b.code, "best_before": b.best_before and b.best_before.isoformat(), "qty": b.qty, "held": b.held}
                for b in sorted(state.batches, key=lambda b: (b.sku, b.code))
            ],
            "orders": [
                {
                    "order_id": r.order_id,
                    "lines": [[line.sku, line.qty] for line in r.lines],
                    "picks": [[p.sku, p.batch, p.qty] for p in r.picks],
                    "expires_at": r.expires_at.isoformat(timespec="minutes"),
                    "status": r.status,
                }
                for r in state.orders.values()
                if r.status == "held"
            ],
        },
        indent=2,
    )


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
            [Pick(sku, batch, qty) for sku, batch, qty in r["picks"]],
            datetime.fromisoformat(r["expires_at"]),
            r["status"],
        )
    return state

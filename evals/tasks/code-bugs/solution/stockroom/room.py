from collections import Counter
from collections.abc import Callable
from dataclasses import replace
from datetime import date, datetime, timedelta, timezone

from . import saving
from .dates import can_promise, has_run_out, queue_key
from .errors import Conflict, NotReserved, OutOfStock
from .models import Batch, Line, Pick, Reservation, State


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _whole(qty) -> int:
    if not isinstance(qty, int) or isinstance(qty, bool) or qty < 1:
        raise ValueError(f"quantity must be a whole number above zero, got {qty!r}")
    return qty


def _totals(lines: list[Line]) -> Counter:
    totals: Counter = Counter()
    for line in lines:
        totals[line.sku] += line.qty
    return totals


def _copy(reservation: Reservation) -> Reservation:
    return replace(reservation, lines=list(reservation.lines), picks=list(reservation.picks))


class Stockroom:
    def __init__(self, clock: Callable[[], datetime] = _utc_now):
        self._clock = clock
        self._state = State()

    # Stock

    def receive(self, sku: str, qty: int, batch: str, best_before: date | None = None) -> None:
        _whole(qty)
        for known in self._state.batches:
            if known.sku == sku and known.code == batch and known.best_before == best_before:
                known.qty += qty
                return
        self._state.seq += 1
        self._state.batches.append(Batch(sku, batch, best_before, self._state.seq, qty))

    def available(self, sku: str) -> int:
        self._sweep()
        now = self._clock()
        return sum(b.qty - b.held for b in self._state.batches if b.sku == sku and can_promise(b.best_before, now))

    # Orders

    def reserve(self, order_id: str, lines: list[Line], ttl_minutes: int = 30) -> Reservation:
        """Hold stock for an order. Asking again for the same thing returns the first reservation."""
        for line in lines:
            _whole(line.qty)
        self._sweep()
        totals = _totals(lines)
        known = self._state.orders.get(order_id)
        if known is not None and known.status != "released":
            if known.status == "shipped" or _totals(known.lines) != totals:
                raise Conflict(f"{order_id} already exists with other lines")
            return _copy(known)
        for sku, wanted in totals.items():
            available = self.available(sku)
            if available < wanted:
                raise OutOfStock(sku, wanted, available)
        picks: list[Pick] = []
        for line in lines:
            picks.extend(self._take(line))
        expires_at = self._clock() + timedelta(minutes=ttl_minutes)
        reservation = Reservation(order_id, list(lines), picks, expires_at)
        self._state.orders[order_id] = reservation
        return _copy(reservation)

    def release(self, order_id: str) -> None:
        self._sweep()
        reservation = self._state.orders.get(order_id)
        if reservation is None or reservation.status == "released":
            return
        if reservation.status == "shipped":
            raise Conflict(f"{order_id} has already shipped")
        self._give_back(reservation)

    def ship(self, order_id: str) -> list[Pick]:
        self._sweep()
        reservation = self._state.orders.get(order_id)
        if reservation is None or reservation.status == "released":
            raise NotReserved(order_id)
        if reservation.status == "shipped":
            return list(reservation.picks)
        for pick in reservation.picks:
            batch = self._batch(pick)
            batch.qty -= pick.qty
            batch.held -= pick.qty
        reservation.status = "shipped"
        return list(reservation.picks)

    # Reporting and saving

    def report(self) -> list[dict]:
        self._sweep()
        now = self._clock()
        rows: dict[str, dict] = {}
        for b in self._state.batches:
            row = rows.setdefault(b.sku, {"sku": b.sku, "on_hand": 0, "held": 0, "available": 0})
            row["on_hand"] += b.qty
            row["held"] += b.held
            if can_promise(b.best_before, now):
                row["available"] += b.qty - b.held
        return [rows[sku] for sku in sorted(rows)]

    def to_json(self) -> str:
        return saving.dump(self._state)

    @classmethod
    def from_json(cls, text: str, clock: Callable[[], datetime] = _utc_now) -> "Stockroom":
        room = cls(clock)
        room._state = saving.load(text)
        return room

    # Inside

    def _batch(self, pick: Pick) -> Batch:
        return next(b for b in self._state.batches if b.sku == pick.sku and b.code == pick.batch and b.best_before == pick.best_before)

    def _take(self, line: Line) -> list[Pick]:
        """Holds stock for one line, taking the batches in queue order."""
        now = self._clock()
        picks = []
        left = line.qty
        for b in sorted(self._state.batches, key=queue_key):
            if b.sku != line.sku or not can_promise(b.best_before, now):
                continue
            count = min(left, b.qty - b.held)
            if count > 0:
                b.held += count
                left -= count
                picks.append(Pick(b.sku, b.code, count, b.best_before))
        return picks

    def _give_back(self, reservation: Reservation) -> None:
        for pick in reservation.picks:
            self._batch(pick).held -= pick.qty
        reservation.status = "released"

    def _sweep(self) -> None:
        """Gives back the stock of reservations that have run out."""
        now = self._clock()
        for reservation in self._state.orders.values():
            if has_run_out(reservation, now):
                self._give_back(reservation)

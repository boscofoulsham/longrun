from datetime import date, datetime, timedelta

MIN_LIFE_DAYS = 2


def can_promise(best_before: date | None, now: datetime) -> bool:
    """A batch needs at least two days left on it."""
    return best_before is None or best_before - now.date() >= timedelta(days=MIN_LIFE_DAYS)


def queue_key(batch) -> tuple:
    """Earliest best-before date first, no date last, then the order of first receipt."""
    return (batch.best_before or date.max, batch.seq)


def has_run_out(reservation, now: datetime) -> bool:
    return reservation.status == "held" and now >= reservation.expires_at

from dataclasses import dataclass, field
from datetime import date, datetime


@dataclass(frozen=True)
class Line:
    sku: str
    qty: int


@dataclass(frozen=True)
class Pick:
    """Take this many of this SKU from this batch."""

    sku: str
    batch: str
    qty: int
    best_before: date | None = None


@dataclass
class Reservation:
    order_id: str
    lines: list[Line]
    picks: list[Pick]
    expires_at: datetime
    status: str = "held"  # held, released or shipped


@dataclass
class Batch:
    sku: str
    code: str
    best_before: date | None
    seq: int  # the order in which batches were first received
    qty: int = 0  # physically here
    held: int = 0  # promised to orders


@dataclass
class State:
    batches: list[Batch] = field(default_factory=list)
    orders: dict[str, Reservation] = field(default_factory=dict)
    seq: int = 0

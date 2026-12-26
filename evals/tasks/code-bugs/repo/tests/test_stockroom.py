import unittest
from datetime import date, datetime, timedelta, timezone

from stockroom import Conflict, Line, NotReserved, OutOfStock, Pick, Stockroom


class Clock:
    def __init__(self):
        self.now = datetime(2026, 5, 4, 9, 0, tzinfo=timezone.utc)

    def __call__(self):
        return self.now

    def forward(self, **kwargs):
        self.now += timedelta(**kwargs)


class StockroomTest(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.room = Stockroom(self.clock)
        self.room.receive("OAT", 10, "A1", date(2026, 6, 1))
        self.room.receive("OAT", 10, "A2", date(2026, 5, 20))
        self.room.receive("SALT", 5, "S1")

    def test_earliest_date_goes_first(self):
        held = self.room.reserve("o1", [Line("OAT", 12)])
        self.assertEqual(held.picks, [Pick("OAT", "A2", 10, date(2026, 5, 20)), Pick("OAT", "A1", 2, date(2026, 6, 1))])
        self.assertEqual(self.room.available("OAT"), 8)

    def test_out_of_stock(self):
        with self.assertRaises(OutOfStock) as caught:
            self.room.reserve("o1", [Line("SALT", 6)])
        self.assertEqual((caught.exception.sku, caught.exception.wanted, caught.exception.available), ("SALT", 6, 5))
        self.assertEqual(self.room.available("SALT"), 5)

    def test_same_request_twice(self):
        first = self.room.reserve("o1", [Line("SALT", 2)])
        self.clock.forward(minutes=5)
        self.assertEqual(self.room.reserve("o1", [Line("SALT", 2)]).expires_at, first.expires_at)
        self.assertEqual(self.room.available("SALT"), 3)
        with self.assertRaises(Conflict):
            self.room.reserve("o1", [Line("SALT", 3)])

    def test_runs_out(self):
        self.room.reserve("o1", [Line("SALT", 5)], ttl_minutes=10)
        self.clock.forward(minutes=11)
        self.assertEqual(self.room.available("SALT"), 5)

    def test_release_and_ship(self):
        self.room.reserve("o1", [Line("SALT", 2)])
        self.room.release("o1")
        self.room.release("o1")
        self.assertEqual(self.room.available("SALT"), 5)
        self.room.reserve("o2", [Line("SALT", 4)])
        self.assertEqual(self.room.ship("o2"), [Pick("SALT", "S1", 4)])
        self.assertEqual(self.room.available("SALT"), 1)
        with self.assertRaises(NotReserved):
            self.room.ship("o3")

    def test_report(self):
        self.room.reserve("o1", [Line("OAT", 3)])
        self.assertEqual(
            self.room.report(),
            [
                {"sku": "OAT", "on_hand": 20, "held": 3, "available": 17},
                {"sku": "SALT", "on_hand": 5, "held": 0, "available": 5},
            ],
        )

    def test_save_and_load(self):
        self.room.reserve("o1", [Line("OAT", 3)])
        again = Stockroom.from_json(self.room.to_json(), self.clock)
        self.assertEqual(again.report(), self.room.report())


if __name__ == "__main__":
    unittest.main()

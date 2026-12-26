"""One test for each place where the code used to differ from SPEC.md. The number is the section."""

import unittest
from datetime import date, datetime, timedelta, timezone

from stockroom import Conflict, Line, NotReserved, OutOfStock, Stockroom

START = datetime(2026, 5, 4, 9, 0, 30, tzinfo=timezone.utc)


class SpecTest(unittest.TestCase):
    def setUp(self):
        self.now = START
        self.room = Stockroom(lambda: self.now)

    def test_1_same_code_other_date_is_another_batch(self):
        self.room.receive("OAT", 4, "A1", date(2026, 6, 1))
        self.room.receive("OAT", 4, "A1", date(2026, 5, 5))
        self.assertEqual(self.room.available("OAT"), 4)

    def test_2_1_two_days_is_enough(self):
        self.room.receive("OAT", 4, "A1", date(2026, 5, 6))
        self.assertEqual(self.room.available("OAT"), 4)

    def test_3_2_lines_for_one_sku_count_together(self):
        self.room.receive("OAT", 5, "A1")
        with self.assertRaises(OutOfStock):
            self.room.reserve("o1", [Line("OAT", 3), Line("OAT", 3)])
        self.assertEqual(self.room.available("OAT"), 5)

    def test_3_3_first_received_goes_first(self):
        self.room.receive("OAT", 5, "Z9")
        self.room.receive("OAT", 5, "A1")
        self.room = Stockroom.from_json(self.room.to_json(), lambda: self.now)
        self.assertEqual(self.room.reserve("o1", [Line("OAT", 1)]).picks[0].batch, "Z9")

    def test_3_4_and_3_6_run_out(self):
        self.room.receive("OAT", 5, "A1")
        self.room.reserve("o1", [Line("OAT", 5)])
        self.now += timedelta(minutes=30)
        self.assertEqual(self.room.report()[0]["held"], 0)
        with self.assertRaises(NotReserved):
            self.room.ship("o1")
        self.assertEqual(self.room.reserve("o1", [Line("OAT", 5)]).expires_at, self.now + timedelta(minutes=30))

    def test_3_5_same_thing_in_another_order(self):
        self.room.receive("OAT", 5, "A1")
        self.room.receive("SALT", 5, "S1")
        first = self.room.reserve("o1", [Line("OAT", 2), Line("SALT", 1)])
        self.assertEqual(self.room.reserve("o1", [Line("SALT", 1), Line("OAT", 1), Line("OAT", 1)]), first)

    def test_4_1_shipped_stock_does_not_come_back(self):
        self.room.receive("OAT", 5, "A1")
        self.room.reserve("o1", [Line("OAT", 5)])
        picks = self.room.ship("o1")
        with self.assertRaises(Conflict):
            self.room.release("o1")
        self.assertEqual(self.room.report(), [{"sku": "OAT", "on_hand": 0, "held": 0, "available": 0}])
        self.room = Stockroom.from_json(self.room.to_json(), lambda: self.now)
        self.assertEqual(self.room.ship("o1"), picks)

    def test_7_lists_belong_to_the_caller(self):
        self.room.receive("OAT", 5, "A1")
        lines = [Line("OAT", 2)]
        self.room.reserve("o1", lines).picks.clear()
        lines.append(Line("OAT", 1))
        self.assertEqual(self.room.ship("o1")[0].qty, 2)


if __name__ == "__main__":
    unittest.main()

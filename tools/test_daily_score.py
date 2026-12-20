"""Regression tests for the daily-challenge server score verifier."""
import hashlib
import os
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "server"))
from daily_score import DailyScoreVerifier, RECORD, ScoreError  # noqa: E402

TS = 1_700_000_000_000
MIN = 60_000


def raw_bars(rows):
    return b"".join(RECORD.pack(ts, int(o * 1000), int(h * 1000), int(l * 1000), int(c * 1000), 0)
                    for ts, o, h, l, c in rows)


class DailyScoreTests(unittest.TestCase):
    def verify(self, rows, trades):
        raw = raw_bars(rows)
        with tempfile.TemporaryDirectory() as d:
            folder = os.path.join(d, "ES-1m")
            os.makedirs(folder)
            with open(os.path.join(folder, "ES-1m-2023.bin"), "wb") as f:
                f.write(raw)
            question = {"symbol": "ES", "year": 2023, "dataSha": hashlib.sha256(raw).hexdigest(),
                        "startTs": TS, "endTs": TS + len(rows) * MIN}
            return DailyScoreVerifier(d).verify(question, trades)

    def test_rejects_same_minute_round_trip_tp(self):
        rows = [(TS, 100, 101, 99, 100), (TS + MIN, 100, 110, 99, 105)]
        trade = {"side": "long", "qty": 4, "openTs": TS + MIN, "closeTs": TS + MIN, "entry": 99,
                 "exit": 105, "initialStop": 98, "tp": 105, "sl": 98, "why": "TP",
                 "entryOrder": {"kind": "limit", "price": 99, "ts": TS}, "stopHistory": []}
        with self.assertRaises(ScoreError):
            self.verify(rows, [trade])

    def test_verifies_market_entry_matches_bar_close(self):
        rows = [(TS, 100, 101, 99, 100), (TS + MIN, 100, 102, 99, 101)]
        bad = {"side": "long", "qty": 4, "openTs": TS, "closeTs": TS + MIN, "entry": 99,
               "exit": 101, "initialStop": 90, "sl": 90, "tp": None, "why": "manual",
               "entryOrder": {"kind": "market"}, "stopHistory": []}
        with self.assertRaises(ScoreError):
            self.verify(rows, [bad])

    def test_verifies_limit_fill_price_and_rejects_fabricated_low(self):
        rows = [(TS, 100, 101, 99, 100), (TS + MIN, 100, 102, 98, 101), (TS + 2 * MIN, 101, 103, 100, 102)]
        valid = {"side": "long", "qty": 4, "openTs": TS + MIN, "closeTs": TS + 2 * MIN, "entry": 99,
                 "exit": 102, "initialStop": 90, "sl": 90, "tp": None, "why": "manual",
                 "entryOrder": {"kind": "limit", "price": 99, "ts": TS}, "stopHistory": []}
        self.assertEqual(self.verify(rows, [valid])[2], 1)
        bad = {**valid, "entry": 98}
        with self.assertRaises(ScoreError):
            self.verify(rows, [bad])

    def test_requires_stop_limit_trigger_before_fill(self):
        rows = [(TS, 100, 101, 99, 100), (TS + MIN, 100, 102, 98, 101)]
        trade = {"side": "long", "qty": 4, "openTs": TS + MIN, "closeTs": TS + MIN, "entry": 99,
                 "exit": 101, "initialStop": 90, "sl": 90, "tp": None, "why": "manual",
                 "entryOrder": {"kind": "stopLimit", "price": 105, "limit": 99, "ts": TS}, "stopHistory": []}
        with self.assertRaises(ScoreError):
            self.verify(rows, [trade])

    def test_rejects_tp_after_initial_stop_was_hit(self):
        rows = [(TS, 100, 101, 99, 100), (TS + MIN, 100, 101, 97, 100), (TS + 2 * MIN, 100, 106, 99, 105)]
        trade = {"side": "long", "qty": 4, "openTs": TS, "closeTs": TS + 2 * MIN, "entry": 100, "exit": 105,
                 "initialStop": 98, "sl": 98, "tp": 105, "why": "TP",
                 "entryOrder": {"kind": "market"}, "stopHistory": []}
        with self.assertRaises(ScoreError):
            self.verify(rows, [trade])

    def test_rejects_tp_after_trailing_stop_was_hit_and_requires_stop_history(self):
        rows = [(TS, 100, 101, 99, 100), (TS + MIN, 100, 101, 96, 100), (TS + 2 * MIN, 100, 106, 99, 105)]
        base = {"side": "long", "qty": 4, "openTs": TS, "closeTs": TS + 2 * MIN, "entry": 100, "exit": 105,
                "initialStop": 90, "sl": 98, "tp": 105, "why": "TP",
                "entryOrder": {"kind": "market"}, "stopHistory": [{"ts": TS, "price": 98}]}
        with self.assertRaises(ScoreError):
            self.verify(rows, [base])
        missing = {**base, "stopHistory": []}
        with self.assertRaises(ScoreError):
            self.verify(rows, [missing])

    def test_accepts_valid_stop_loss_with_active_stop(self):
        rows = [(TS, 100, 101, 99, 100), (TS + MIN, 100, 101, 97, 100)]
        trade = {"side": "long", "qty": 4, "openTs": TS, "closeTs": TS + MIN, "entry": 100, "exit": 98,
                 "initialStop": 98, "sl": 98, "tp": None, "why": "SL",
                 "entryOrder": {"kind": "market"}, "stopHistory": []}
        self.assertEqual(self.verify(rows, [trade])[2], 1)

    def test_accepts_valid_multi_bar_tp(self):
        rows = [(TS, 100, 101, 99, 100), (TS + MIN, 100, 102, 99, 101), (TS + 2 * MIN, 101, 106, 100, 105)]
        trade = {"side": "long", "qty": 4, "openTs": TS, "closeTs": TS + 2 * MIN, "entry": 100, "exit": 105,
                 "initialStop": 98, "sl": 98, "tp": 105, "why": "TP",
                 "entryOrder": {"kind": "market"}, "stopHistory": []}
        net, risk_sum, count, r, rankable = self.verify(rows, [trade])
        self.assertGreater(net, 0)
        self.assertEqual(count, 1)
        self.assertGreater(risk_sum, 0)
        self.assertTrue(rankable)


if __name__ == "__main__":
    unittest.main()

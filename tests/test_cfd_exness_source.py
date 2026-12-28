import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from exness_market_provider import ExnessMarketDataProvider, INTERVAL_MS, market_scope
from exness_replay_data import ExnessReplayData


class _FakeExnessProvider:
    def __init__(self, instruments, bars_by_symbol):
        self._instruments = frozenset(instruments)
        self._bars_by_symbol = bars_by_symbol
        self.fetch_calls = []

    def fetch_instruments(self, credentials, force_refresh=False):
        return self._instruments

    def fetch(self, credentials, symbol, interval, start, end):
        self.fetch_calls.append((symbol, interval, start, end))
        return [
            dict(row)
            for row in self._bars_by_symbol.get((symbol, interval), [])
            if start <= row["timestamp"] < end
        ]


class CfdExnessSourceTests(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self._tmpdir.name, "cfd-exness.sqlite")
        self.db_lock = threading.Lock()
        self.creds = {"accountId": "fixture", "gatewayHost": "https://example.invalid"}
        with self._database() as conn:
            conn.executescript(
                """
                CREATE TABLE cfd_candles (
                    symbol TEXT NOT NULL,
                    interval TEXT NOT NULL,
                    timestamp INTEGER NOT NULL,
                    open REAL NOT NULL,
                    high REAL NOT NULL,
                    low REAL NOT NULL,
                    close REAL NOT NULL,
                    PRIMARY KEY (symbol, interval, timestamp)
                );
                CREATE TABLE cfd_cache_ranges (
                    symbol TEXT NOT NULL,
                    interval TEXT NOT NULL,
                    start_timestamp INTEGER NOT NULL,
                    end_timestamp INTEGER NOT NULL,
                    fetched_at REAL NOT NULL,
                    cache_version INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE exness_market_candles (
                    scope TEXT NOT NULL,
                    symbol TEXT NOT NULL,
                    interval TEXT NOT NULL,
                    timestamp INTEGER NOT NULL,
                    open REAL NOT NULL,
                    high REAL NOT NULL,
                    low REAL NOT NULL,
                    close REAL NOT NULL,
                    PRIMARY KEY (scope, symbol, interval, timestamp)
                );
                CREATE TABLE exness_market_cache_ranges (
                    scope TEXT NOT NULL,
                    symbol TEXT NOT NULL,
                    interval TEXT NOT NULL,
                    start_timestamp INTEGER NOT NULL,
                    end_timestamp INTEGER NOT NULL,
                    fetched_at REAL NOT NULL
                );
                """
            )

    def tearDown(self):
        self._tmpdir.cleanup()

    @contextmanager
    def _database(self):
        conn = sqlite3.connect(self.db_path, timeout=10)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    @contextmanager
    def _read_database(self):
        conn = sqlite3.connect(self.db_path, timeout=10)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA query_only=ON")
            conn.execute("BEGIN")
            yield conn
        finally:
            conn.close()

    def test_fetch_instruments_caches_per_scope(self):
        provider = ExnessMarketDataProvider()
        calls = []

        def fake_get(base_url, path, credentials):
            calls.append(path)
            return {"instruments": ["EURUSD", "XAUUSD", "GBPUSD"]}

        provider._access_point = lambda creds: "https://ap.exness.com"
        provider._get = fake_get

        first = provider.fetch_instruments(self.creds)
        second = provider.fetch_instruments(self.creds)
        self.assertEqual(first, frozenset({"EURUSD", "XAUUSD", "GBPUSD"}))
        self.assertEqual(second, first)
        self.assertEqual(len(calls), 1)

        third = provider.fetch_instruments(self.creds, force_refresh=True)
        self.assertEqual(third, first)
        self.assertEqual(len(calls), 2)

    def test_load_and_verify_gap_isolate_cache_and_exclude_unclosed_bars(self):
        step = INTERVAL_MS["60"]
        now_ms = int(time.time() * 1000)
        latest_closed = (now_ms // step) * step - step
        bars = []
        # Create 10 closed bars with a weekend-style gap between idx 3 and idx 6
        for idx in range(10):
            if idx in (4, 5):
                continue
            ts = latest_closed - (9 - idx) * step
            bars.append(
                {
                    "timestamp": ts,
                    "open": 1.067 + idx * 0.0001,
                    "high": 1.068 + idx * 0.0001,
                    "low": 1.066 + idx * 0.0001,
                    "close": 1.0675 + idx * 0.0001,
                }
            )
        # Append an unclosed live bar at latest_closed + step (must NOT be returned by load)
        unclosed_ts = latest_closed + step
        bars.append(
            {
                "timestamp": unclosed_ts,
                "open": 1.069,
                "high": 1.07,
                "low": 1.068,
                "close": 1.0695,
            }
        )

        fake_provider = _FakeExnessProvider(["EURUSD", "XAUUSD"], {("EURUSD", "60"): bars})
        replay = ExnessReplayData(
            self._database,
            self.db_lock,
            fake_provider,
            lambda: self.creds,
            read_database=self._read_database,
        )

        payload = replay.load("EURUSD", "60", anchor=now_ms, limit=50)
        self.assertEqual(payload["source"], "exness")
        self.assertEqual(payload["priceType"], "bid")
        self.assertFalse(payload["volumeAvailable"])
        returned_ts = [row["timestamp"] for row in payload["candles"]]
        self.assertNotIn(unclosed_ts, returned_ts)
        self.assertEqual(len(returned_ts), 8)

        # Verify cfd_candles / cfd_cache_ranges remain completely untouched
        with self._read_database() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM cfd_candles").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM cfd_cache_ranges").fetchone()[0], 0)
            ex_count = conn.execute(
                "SELECT COUNT(*) FROM exness_market_candles WHERE scope=? AND symbol='EURUSD'",
                (market_scope(self.creds),),
            ).fetchone()[0]
            self.assertEqual(ex_count, 8)

        # Verify gap check across the intentional break (idx 3 -> idx 6)
        left_ts = bars[3]["timestamp"]
        right_ts = bars[4]["timestamp"]  # idx 6
        recovered = replay.verify_gap("EURUSD", "60", left_ts, right_ts)
        self.assertEqual(recovered, [])

        # Pagination: before & after
        before_payload = replay.load("EURUSD", "60", before=right_ts, limit=4)
        self.assertTrue(all(row["timestamp"] < right_ts for row in before_payload["candles"]))
        after_payload = replay.load("EURUSD", "60", after=left_ts, limit=4)
        self.assertTrue(all(row["timestamp"] > left_ts for row in after_payload["candles"]))


if __name__ == "__main__":
    unittest.main()

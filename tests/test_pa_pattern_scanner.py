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

from market_cache import (
    INTERVAL_MILLISECONDS,
    latest_closed_candle_timestamp,
    market_cache_coverage_ranges,
    missing_from_cached_rows,
)
from pa_pattern_scanner import (
    PATTERN_KEY_LEVEL_REVERSAL,
    PATTERN_POST_REACTION_PULLBACK,
    PATTERN_TREND_CONTINUATION,
    STAGE_CONFIRMED,
    STAGE_PRE_ALERT,
    scan_symbol_candles,
)
from pa_scanner_service import (
    PaScannerService,
    ScanAlreadyRunningError,
    ensure_scanner_tables,
    scheduled_timeframes_for_utc_slot,
)


HOUR_MS = 3_600_000
START_MS = 1_760_000_000_000


def make_bar(
    idx: int,
    o: float,
    h: float,
    l: float,
    c: float,
    v: float = 1000.0,
    step_ms: int = HOUR_MS,
) -> dict:
    return {
        "timestamp": START_MS + idx * step_ms,
        "open": float(o),
        "high": float(h),
        "low": float(l),
        "close": float(c),
        "volume": float(v),
    }


def make_series_from_closes(
    closes: list[float], spread: float = 0.8, step_ms: int = HOUR_MS
) -> list[dict]:
    bars = []
    for i, c in enumerate(closes):
        o = closes[i - 1] if i > 0 else c
        hi = max(o, c) + spread * 0.4
        lo = min(o, c) - spread * 0.4
        bars.append(make_bar(i, o, hi, lo, c, step_ms=step_ms))
    return bars


def build_short_trend_continuation_closes() -> list[float]:
    # 20 bars flat -> clean 8-bar bearish impulse (100 -> 80) -> bounce to AR high ~88 -> consolidation
    return (
        [100.0] * 20
        + [98.0, 95.5, 93.0, 90.5, 88.0, 85.5, 83.0, 80.5]
        + [82.0, 84.5, 87.2, 88.5, 86.2, 84.5, 84.0, 85.0, 86.0, 85.5, 85.0, 85.6, 86.5]
    )


class PaPatternScannerTests(unittest.TestCase):
    def test_trend_continuation_short_detects_ar_sweep_and_signal_bar(self):
        closes = build_short_trend_continuation_closes()
        bars = make_series_from_closes(closes, spread=0.8)
        # Anchor AR high cleanly at index 31 (high 89.2)
        bars[31] = make_bar(31, 87.0, 89.2, 86.8, 88.4)
        bars[32] = make_bar(32, 88.4, 88.6, 85.8, 86.2)
        bars[33] = make_bar(33, 86.2, 86.6, 84.2, 84.6)
        # Signal bar sweeps above 89.2 to 90.6 and closes decisively below at 85.8
        bars.append(make_bar(len(bars), 87.6, 90.6, 85.5, 85.8))

        signals = scan_symbol_candles("BTCUSDT", "240", bars, quote_volume=6e8)
        self.assertEqual(len(signals), 1)
        sig = signals[0]
        self.assertEqual(sig["patternType"], PATTERN_TREND_CONTINUATION)
        self.assertEqual(sig["stage"], STAGE_CONFIRMED)
        self.assertEqual(sig["direction"], "short")
        self.assertAlmostEqual(sig["keyLevel"], 89.2, places=2)
        self.assertEqual(sig["details"]["barsAgo"], 0)
        self.assertGreaterEqual(sig["score"], 65.0)

    def test_trend_continuation_long_detects_ar_sweep_and_signal_bar(self):
        # 20 bars flat -> clean 8-bar bullish impulse (60 -> 80) -> pullback AR low ~71 -> consolidation
        closes = (
            [60.0] * 20
            + [62.0, 64.5, 67.0, 69.5, 72.0, 74.5, 77.0, 79.5]
            + [78.0, 75.5, 73.0, 71.5, 73.5, 75.2, 75.8, 74.6, 73.8, 74.2, 74.5, 73.8, 73.2]
        )
        bars = make_series_from_closes(closes, spread=0.8)
        bars[31] = make_bar(31, 73.0, 73.4, 70.8, 71.6)
        bars[32] = make_bar(32, 71.6, 74.2, 71.4, 73.6)
        bars[33] = make_bar(33, 73.6, 75.8, 73.2, 75.2)
        bars.append(make_bar(len(bars), 72.4, 75.2, 69.4, 74.8))

        signals = scan_symbol_candles("ETHUSDT", "240", bars, quote_volume=4e8)
        self.assertEqual(len(signals), 1)
        sig = signals[0]
        self.assertEqual(sig["patternType"], PATTERN_TREND_CONTINUATION)
        self.assertEqual(sig["stage"], STAGE_CONFIRMED)
        self.assertEqual(sig["direction"], "long")
        self.assertAlmostEqual(sig["keyLevel"], 70.8, places=2)

    def test_key_level_reversal_detects_major_sweep_and_rejects_micro_touch(self):
        # Build >= 40 bars with a major swing high at index 8 (114.0) and deep range trough (94.0)
        closes = (
            [100.0, 101.0, 102.5, 104.5, 107.0, 109.5, 111.5, 113.0, 112.0, 110.0]
            + [107.5, 105.0, 102.5, 100.0, 97.5, 95.5, 94.5, 96.0, 98.0, 100.5]
            + [103.0, 105.0, 106.5, 105.0, 103.5, 102.0, 103.0, 104.5, 106.0, 107.5]
            + [108.5, 109.5, 110.5, 111.0, 110.5, 111.2, 112.0, 112.6]
        )
        bars = make_series_from_closes(closes, spread=0.8)
        bars[7] = make_bar(7, 111.5, 114.0, 111.0, 112.5)
        bars[16] = make_bar(16, 95.5, 96.0, 94.0, 94.8)

        # Case A: Clear sweep above 114.0 to 116.2 and decisive bearish reclaim closing at 111.8
        clear_bars = list(bars) + [make_bar(len(bars), 113.0, 116.2, 111.5, 111.8)]
        signals_clear = scan_symbol_candles("SOLUSDT", "D", clear_bars, quote_volume=5e8)
        self.assertTrue(
            any(
                s["patternType"] == PATTERN_KEY_LEVEL_REVERSAL
                and s["stage"] == STAGE_CONFIRMED
                and s["direction"] == "short"
                for s in signals_clear
            ),
            f"Expected key_level_reversal short, got {signals_clear}",
        )

        # Case B (Image 4 filter): Micro-touch to 114.1 without meaningful sweep
        weak_bars = list(bars) + [make_bar(len(bars), 112.8, 114.1, 112.4, 112.6)]
        signals_weak = scan_symbol_candles("SOLUSDT", "D", weak_bars, quote_volume=5e8)
        self.assertEqual(
            [s for s in signals_weak if s["patternType"] == PATTERN_KEY_LEVEL_REVERSAL],
            [],
            f"Micro-touch double top should be filtered out, got {signals_weak}",
        )

    def test_post_reaction_pullback_requires_prior_key_level_and_detects_retest(self):
        # Prior swing high at index 10 (118.0) -> dip -> revisit/sweep at index 25 (119.8) ->
        # sharp 2-bar reaction down to 105.0 -> gentle bounce into 50-78.6% zone (~114.5) -> bearish signal K
        closes = (
            [110.0] * 4
            + [110.0, 111.0, 112.5, 114.0, 115.5, 116.5, 117.2, 116.0, 114.5, 113.0]
            + [111.5, 110.5, 110.0, 110.5, 111.5, 112.5, 113.5, 114.5, 115.5, 117.0]
            + [118.5, 119.2, 113.0, 106.0, 107.5, 109.5, 112.0, 114.5]
        )
        bars = make_series_from_closes(closes, spread=0.8)
        bars[10] = make_bar(10, 116.5, 118.0, 116.2, 117.2)
        bars[25] = make_bar(25, 118.2, 119.8, 117.8, 118.6)
        bars[27] = make_bar(27, 112.8, 113.0, 105.0, 105.5)
        bars.append(make_bar(len(bars), 114.5, 115.6, 111.8, 112.0))

        signals = scan_symbol_candles("XRPUSDT", "60", bars, quote_volume=5e8)
        self.assertTrue(
            any(
                s["patternType"] == PATTERN_POST_REACTION_PULLBACK
                and s["stage"] == STAGE_CONFIRMED
                and s["direction"] == "short"
                for s in signals
            ),
            f"Expected post_reaction_pullback short, got {signals}",
        )

    def test_invalidated_signal_is_filtered_out(self):
        closes = build_short_trend_continuation_closes()
        bars = make_series_from_closes(closes, spread=0.8)
        bars[31] = make_bar(31, 87.0, 89.2, 86.8, 88.4)
        bars[32] = make_bar(32, 88.4, 88.6, 85.8, 86.2)
        bars[33] = make_bar(33, 86.2, 86.6, 84.2, 84.6)
        # Bar n-2 printed signal bar sweeping to 90.6
        bars.append(make_bar(len(bars), 87.6, 90.6, 85.5, 85.8))
        # Next closed bar (n-1) immediately broke above 90.6 to 92.0 -> stop hit, must be invalidated!
        bars.append(make_bar(len(bars), 85.8, 92.0, 85.6, 91.5))

        signals = scan_symbol_candles("BTCUSDT", "240", bars, quote_volume=6e8)
        self.assertEqual(
            [s for s in signals if s["patternType"] == PATTERN_TREND_CONTINUATION],
            [],
        )

    def test_live_pre_alert_detects_fresh_sweep_and_conflict_resolution(self):
        closes = build_short_trend_continuation_closes()
        bars = make_series_from_closes(closes, spread=0.8)
        bars[31] = make_bar(31, 87.0, 89.2, 86.8, 88.4)
        bars[32] = make_bar(32, 88.4, 88.6, 85.8, 86.2)
        bars[33] = make_bar(33, 86.2, 86.6, 84.2, 84.6)
        # Live unclosed candle sweeping above AR 89.2
        live = make_bar(len(bars), 87.2, 90.0, 87.0, 89.5)

        signals = scan_symbol_candles("AVAXUSDT", "240", bars, live_candle=live, quote_volume=3e8)
        self.assertEqual(len(signals), 1)
        self.assertEqual(signals[0]["stage"], STAGE_PRE_ALERT)
        self.assertEqual(signals[0]["patternType"], PATTERN_TREND_CONTINUATION)
        self.assertEqual(signals[0]["details"]["barsAgo"], -1)


class _FakeMarketProvider:
    def __init__(self, universe, candles_by_key):
        self._universe = universe
        self._candles_by_key = candles_by_key

    def fetch_top_usdt_perpetual_symbols(self, limit=100, force_refresh=False):
        return self._universe[:limit]

    def fetch_recent_candles(self, symbol, interval, limit=200):
        rows = self._candles_by_key[(symbol, interval)]
        return rows[-limit:]


class PaScannerServiceTests(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self._tmpdir.name, "scanner-test.sqlite")
        self.db_lock = threading.Lock()
        with self._database() as conn:
            conn.executescript(
                """
                CREATE TABLE app_settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE market_candles (
                    symbol TEXT NOT NULL,
                    interval TEXT NOT NULL,
                    timestamp INTEGER NOT NULL,
                    open REAL NOT NULL,
                    high REAL NOT NULL,
                    low REAL NOT NULL,
                    close REAL NOT NULL,
                    volume REAL NOT NULL,
                    PRIMARY KEY (symbol, interval, timestamp)
                );
                CREATE TABLE market_cache_ranges (
                    symbol TEXT NOT NULL,
                    interval TEXT NOT NULL,
                    start_timestamp INTEGER NOT NULL,
                    end_timestamp INTEGER NOT NULL,
                    fetched_at TEXT NOT NULL
                );
                """
            )
            ensure_scanner_tables(conn)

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

    def _make_service(self, provider, offline=False):
        def historical_missing(symbol, interval, start_ts, end_ts):
            with self._read_database() as conn:
                rows = conn.execute(
                    """SELECT start_timestamp, end_timestamp FROM market_cache_ranges
                       WHERE symbol = ? AND interval = ?
                         AND end_timestamp >= ? AND start_timestamp <= ?
                       ORDER BY start_timestamp ASC""",
                    (symbol, interval, start_ts, end_ts),
                ).fetchall()
            return missing_from_cached_rows(rows, start_ts, end_ts)

        def list_candles(symbol, interval, start_ts, end_ts):
            with self._read_database() as conn:
                rows = conn.execute(
                    """SELECT timestamp, open, high, low, close, volume
                       FROM market_candles
                       WHERE symbol = ? AND interval = ? AND timestamp BETWEEN ? AND ?
                       ORDER BY timestamp ASC""",
                    (symbol, interval, start_ts, end_ts),
                ).fetchall()
            return [
                {
                    "timestamp": r[0],
                    "open": r[1],
                    "high": r[2],
                    "low": r[3],
                    "close": r[4],
                    "volume": r[5],
                }
                for r in rows
            ]

        def save_candles(symbol, interval, start_ts, end_ts, candles):
            with self.db_lock, self._database() as conn:
                conn.executemany(
                    """INSERT INTO market_candles
                       (symbol, interval, timestamp, open, high, low, close, volume)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT(symbol, interval, timestamp) DO UPDATE SET
                         open=excluded.open, high=excluded.high, low=excluded.low,
                         close=excluded.close, volume=excluded.volume""",
                    candles,
                )
                for r_start, r_end in market_cache_coverage_ranges(interval, start_ts, end_ts, candles):
                    conn.execute(
                        """INSERT INTO market_cache_ranges
                           (symbol, interval, start_timestamp, end_timestamp, fetched_at)
                           VALUES (?, ?, ?, ?, '2026-01-01T00:00:00+00:00')""",
                        (symbol, interval, r_start, r_end),
                    )

        return PaScannerService(
            database=self._database,
            read_database=self._read_database,
            database_lock=self.db_lock,
            market_data_provider=provider,
            get_offline_mode=lambda: offline,
            interval_milliseconds=INTERVAL_MILLISECONDS,
            latest_closed_candle_timestamp=latest_closed_candle_timestamp,
            historical_missing_cached_ranges=historical_missing,
            list_candles=list_candles,
            save_candles=save_candles,
            universe_limit=10,
        )

    def test_scan_persists_closed_candles_only_and_keeps_per_tf_results(self):
        now_ms = int(time.time() * 1000)
        last_4h = latest_closed_candle_timestamp("240", now_ms)
        step_4h = INTERVAL_MILLISECONDS["240"]

        closes = build_short_trend_continuation_closes()
        n = len(closes)
        tuples_4h = []
        for i, c in enumerate(closes):
            ts = last_4h - (n - i) * step_4h
            o = closes[i - 1] if i > 0 else c
            tuples_4h.append(("BTCUSDT", "240", ts, o, max(o, c) + 0.32, min(o, c) - 0.32, c, 1000.0))
        ar_ts = last_4h - (n - 31) * step_4h
        tuples_4h[31] = ("BTCUSDT", "240", ar_ts, 87.0, 89.2, 86.8, 88.4, 1000.0)
        tuples_4h[32] = ("BTCUSDT", "240", ar_ts + step_4h, 88.4, 88.6, 85.8, 86.2, 1000.0)
        tuples_4h[33] = ("BTCUSDT", "240", ar_ts + 2 * step_4h, 86.2, 86.6, 84.2, 84.6, 1000.0)
        tuples_4h.append(("BTCUSDT", "240", last_4h, 87.6, 90.6, 85.5, 85.8, 1500.0))
        live_ts = last_4h + step_4h
        tuples_4h.append(("BTCUSDT", "240", live_ts, 85.8, 86.2, 85.1, 85.5, 300.0))

        last_1h = latest_closed_candle_timestamp("60", now_ms)
        step_1h = INTERVAL_MILLISECONDS["60"]
        tuples_1h = [
            ("BTCUSDT", "60", last_1h - (39 - i) * step_1h, 100.0, 100.5, 99.5, 100.0, 500.0)
            for i in range(40)
        ]

        provider = _FakeMarketProvider(
            [{"symbol": "BTCUSDT", "base": "BTC", "quote": "USDT", "quoteVolume": 1e9}],
            {("BTCUSDT", "240"): tuples_4h, ("BTCUSDT", "60"): tuples_1h},
        )
        service = self._make_service(provider)

        state_4h = service.run_sync_scan(timeframes=["240"])
        self.assertTrue(any(s["timeframe"] == "240" for s in state_4h["signals"]))

        with self._read_database() as conn:
            live_row = conn.execute(
                "SELECT 1 FROM market_candles WHERE symbol='BTCUSDT' AND interval='240' AND timestamp=?",
                (live_ts,),
            ).fetchone()
        self.assertIsNone(live_row)

        state_after_1h = service.run_sync_scan(timeframes=["60"])
        self.assertTrue(any(s["timeframe"] == "240" for s in state_after_1h["signals"]))
        self.assertIsNotNone(state_after_1h["lastScanByTimeframe"]["60"])
        self.assertIsNotNone(state_after_1h["lastScanByTimeframe"]["240"])

    def test_auto_config_and_concurrent_lock_and_scheduler_slots(self):
        provider = _FakeMarketProvider([], {})
        service = self._make_service(provider)
        self.assertTrue(service.get_auto_enabled())
        state = service.set_auto_enabled(False)
        self.assertFalse(state["autoEnabled"])

        with service._run_lock:
            service._running = True
        with self.assertRaises(ScanAlreadyRunningError):
            service.start_async_scan(timeframes=["60"])
        with service._run_lock:
            service._running = False

        self.assertEqual(scheduled_timeframes_for_utc_slot(0), ["60", "240", "D"])
        self.assertEqual(scheduled_timeframes_for_utc_slot(4), ["60", "240"])
        self.assertEqual(scheduled_timeframes_for_utc_slot(5), ["60"])


if __name__ == "__main__":
    unittest.main()

import sqlite3
import unittest

from market_cache import (
    INTERVAL_MILLISECONDS,
    MAX_CANDLES_PER_RESPONSE,
    closed_candle_time_gaps,
    closed_range_defects,
    current_open_candle_timestamp,
    latest_closed_candle_timestamp,
    live_trailing_window,
    market_cache_coverage_ranges,
    market_range_chunks,
    trade_candle_window,
)
from range_cache import (
    merge_touching_ranges,
    missing_ranges_from_coverage,
    page_ranges,
)
from workspace_schema import (
    WORKSPACE_SCHEMA_VERSION,
    migrate_workspace_schema,
)


def candle(timestamp, *, open_price=100.0, close_price=100.0):
    return {
        "timestamp": timestamp,
        "open": open_price,
        "high": max(open_price, close_price) + 1,
        "low": min(open_price, close_price) - 1,
        "close": close_price,
    }


class RangeCacheTests(unittest.TestCase):
    def test_missing_ranges_from_coverage_handles_gaps_overlaps_and_clamping(self):
        self.assertEqual(missing_ranges_from_coverage([], 10, 20), [(10, 20)])
        self.assertEqual(missing_ranges_from_coverage([(0, 30)], 10, 20), [])
        self.assertEqual(
            missing_ranges_from_coverage([(10, 12), (15, 17), (20, 25)], 10, 20),
            [(13, 14), (18, 19)],
        )
        # Unsorted, overlapping and out-of-window ranges are tolerated.
        self.assertEqual(
            missing_ranges_from_coverage([(20, 25), (1, 3), (10, 15), (13, 17)], 10, 20),
            [(18, 19)],
        )
        self.assertEqual(
            missing_ranges_from_coverage([(30, 40)], 10, 20),
            [(10, 20)],
        )

    def test_merge_touching_ranges_and_pages(self):
        self.assertEqual(merge_touching_ranges([]), [])
        self.assertEqual(
            merge_touching_ranges([(5, 6), (1, 2), (3, 3), (10, 12), (11, 15)]),
            [(1, 3), (5, 6), (10, 15)],
        )
        self.assertEqual(list(page_ranges(0, 10, 4)), [(0, 3), (4, 7), (8, 10)])
        self.assertEqual(list(page_ranges(5, 4, 4)), [])
        with self.assertRaises(ValueError):
            list(page_ranges(0, 10, 0))

    def test_market_range_chunks_respect_interval(self):
        hour = INTERVAL_MILLISECONDS["60"]
        chunks = list(market_range_chunks("60", 0, hour * 3 - 1, limit=2))
        self.assertEqual(chunks, [(0, hour * 2 - 1), (hour * 2, hour * 3 - 1)])


class MarketCacheTests(unittest.TestCase):
    def test_week_alignment_and_closed_timestamps(self):
        now = 1_700_000_000_000
        week = INTERVAL_MILLISECONDS["W"]
        open_ts = current_open_candle_timestamp("W", now)
        self.assertEqual((open_ts - 4 * 86_400_000) % week, 0)
        self.assertLessEqual(open_ts, now)
        self.assertGreater(open_ts + week, now)
        self.assertEqual(latest_closed_candle_timestamp("60", now), open_ts_60(now) - INTERVAL_MILLISECONDS["60"])

    def test_coverage_excludes_open_bar_and_internal_holes(self):
        interval = "60"
        step = INTERVAL_MILLISECONDS[interval]
        now = 1_700_000_000_000
        open_ts = current_open_candle_timestamp(interval, now)
        last_closed = open_ts - step
        first = last_closed - 3 * step
        candles = [
            candle(first, close_price=100),
            candle(first + step, open_price=100, close_price=100),
            # Hole at first + 2 * step.
            candle(last_closed, open_price=100, close_price=100),
            candle(open_ts, open_price=100, close_price=100),
        ]
        coverage = market_cache_coverage_ranges(
            interval, first, open_ts + step - 1, candles, now_timestamp=now
        )
        self.assertEqual(
            coverage,
            [(first, first + 2 * step - 1), (last_closed, last_closed + step - 1)],
        )

    def test_no_candles_marks_whole_closed_window_covered(self):
        interval = "15"
        step = INTERVAL_MILLISECONDS[interval]
        now = 1_700_000_000_000
        last_closed = latest_closed_candle_timestamp(interval, now)
        start = last_closed - 3 * step
        end = last_closed + step // 2
        self.assertEqual(
            market_cache_coverage_ranges(interval, start, end, [], now_timestamp=now),
            [(start, end)],
        )

    def test_closed_range_defects_find_gaps_and_discontinuities(self):
        interval = "60"
        step = INTERVAL_MILLISECONDS[interval]
        now = 1_700_000_000_000
        last_closed = latest_closed_candle_timestamp(interval, now)
        base = last_closed - 10 * step
        gap_candles = [
            candle(base, close_price=100),
            candle(base + step, open_price=100, close_price=100),
            candle(base + 3 * step, open_price=100, close_price=100),
        ]
        self.assertEqual(
            closed_range_defects(interval, base, last_closed, gap_candles, now_timestamp=now),
            [(base + 2 * step, base + 3 * step - 1)],
        )
        jump_candles = [
            candle(base, close_price=100),
            candle(base + step, open_price=101, close_price=101),
        ]
        self.assertEqual(
            closed_range_defects(interval, base, last_closed, jump_candles, now_timestamp=now),
            [(base, base + 2 * step - 1)],
        )
        smooth_candles = [
            candle(base, close_price=100),
            candle(base + step, open_price=100.01, close_price=100.01),
        ]
        self.assertEqual(
            closed_range_defects(interval, base, last_closed, smooth_candles, now_timestamp=now),
            [],
        )

    def test_closed_time_gaps_and_trade_window_truncation(self):
        interval = "60"
        step = INTERVAL_MILLISECONDS[interval]
        now = 1_700_000_000_000
        last_closed = latest_closed_candle_timestamp(interval, now)
        base = last_closed - 5 * step
        rows = [
            candle(base),
            candle(base + step),
            candle(base + 3 * step),
            candle(base + 4 * step),
        ]
        self.assertEqual(
            closed_candle_time_gaps(interval, base, last_closed, rows, now_timestamp=now),
            [(base + 2 * step, base + 3 * step - 1)],
        )

        minute = INTERVAL_MILLISECONDS["1"]
        entry = now - 3000 * minute
        start, end, truncated = trade_candle_window(entry, now, "1", now)
        self.assertTrue(truncated)
        self.assertEqual((end - start) // minute + 1, MAX_CANDLES_PER_RESPONSE)
        short_start, short_end, short_truncated = trade_candle_window(
            now - 10 * minute, now, "1", now
        )
        self.assertFalse(short_truncated)
        self.assertLess(short_start, short_end)

    def test_trailing_window_is_inside_current_bar_window(self):
        window = live_trailing_window("60", 1_700_000_000_000)
        self.assertIsNotNone(window)
        start, end = window
        self.assertLess(start, end)


class SchemaMigrationTests(unittest.TestCase):
    LEGACY_SCHEMA = """
    CREATE TABLE cfd_cache_ranges (
        symbol TEXT, interval TEXT, start_timestamp INTEGER, end_timestamp INTEGER,
        fetched_at REAL, PRIMARY KEY (symbol, interval, start_timestamp, end_timestamp)
    );
    CREATE TABLE position_fills (
        venue TEXT, exec_id TEXT, position_id TEXT
    );
    CREATE TABLE exchange_positions (
        venue TEXT, position_id TEXT
    );
    CREATE TABLE chart_drawings (
        id TEXT, video_id TEXT, symbol TEXT, interval TEXT,
        tool_type TEXT, tool_json TEXT, created_at TEXT, updated_at TEXT
    );
    """

    def test_migration_is_idempotent_and_repairs_missing_columns(self):
        connection = sqlite3.connect(":memory:")
        self.addCleanup(connection.close)
        connection.executescript(self.LEGACY_SCHEMA)
        connection.execute(
            "INSERT INTO chart_drawings VALUES ('d1', 'video-1', 'BTCUSDT', '60',"
            " 'TrendLine', '{}', 't', 't')"
        )
        migrate_workspace_schema(connection, "__global__")
        self.assertEqual(migrate_workspace_schema(connection, "__global__"), WORKSPACE_SCHEMA_VERSION)
        self.assertEqual(
            connection.execute("PRAGMA user_version").fetchone()[0],
            WORKSPACE_SCHEMA_VERSION,
        )
        self.assertEqual(
            connection.execute("SELECT video_id FROM chart_drawings").fetchone()[0],
            "__global__",
        )
        for table, column in (
            ("cfd_cache_ranges", "cache_version"),
            ("position_fills", "order_id"),
            ("exchange_positions", "contract_size"),
        ):
            columns = {row[1] for row in connection.execute(f"PRAGMA table_info({table})")}
            self.assertIn(column, columns)

    def test_newer_database_version_is_rejected(self):
        connection = sqlite3.connect(":memory:")
        self.addCleanup(connection.close)
        connection.executescript(self.LEGACY_SCHEMA)
        connection.execute(f"PRAGMA user_version = {WORKSPACE_SCHEMA_VERSION + 1}")
        with self.assertRaises(RuntimeError):
            migrate_workspace_schema(connection, "__global__")


def open_ts_60(now):
    step = INTERVAL_MILLISECONDS["60"]
    return now // step * step


if __name__ == "__main__":
    unittest.main()

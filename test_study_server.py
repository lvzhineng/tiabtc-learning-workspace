import os
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest import mock

import study_server


def sample_drawing(**overrides):
    drawing = {
        "videoId": "video-1",
        "symbol": "BTCUSDT",
        "interval": "60",
        "id": "drawing-1",
        "toolType": "TrendLine",
        "points": [
            {"timestamp": 1_704_067_200, "price": 42_000},
            {"timestamp": 1_704_070_800, "price": 43_000},
        ],
        "options": {"visible": True, "editable": True, "line": {"color": "#2563eb"}},
    }
    drawing.update(overrides)
    return drawing


class TemporaryWorkspaceDatabase(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary_directory.cleanup)
        self.addCleanup(setattr, study_server, "DATABASE_FILE", study_server.DATABASE_FILE)
        self.addCleanup(setattr, study_server, "STATE_FILE", study_server.STATE_FILE)
        study_server.DATABASE_FILE = Path(self.temporary_directory.name) / "review.sqlite"
        study_server.STATE_FILE = Path(self.temporary_directory.name) / "learning-state.json"
        study_server.initialize_database()


class DrawingStorageTests(TemporaryWorkspaceDatabase):

    def test_save_list_update_and_delete_drawing(self):
        saved = study_server.save_drawing(sample_drawing())
        self.assertEqual(saved["toolType"], "TrendLine")
        self.assertEqual(study_server.list_drawings("video-1", "BTCUSDT", "60"), [saved])

        updated = sample_drawing(options={"visible": True, "line": {"color": "#ef4444"}})
        study_server.save_drawing(updated)
        self.assertEqual(
            study_server.list_drawings("video-1", "BTCUSDT", "60")[0]["options"]["line"]["color"],
            "#ef4444",
        )

        study_server.delete_drawings(
            {"id": ["drawing-1"], "videoId": ["video-1"], "symbol": ["BTCUSDT"], "interval": ["60"]}
        )
        self.assertEqual(study_server.list_drawings("video-1", "BTCUSDT", "60"), [])

    def test_scope_prevents_cross_video_delete(self):
        study_server.save_drawing(sample_drawing())
        # Drawings are shared globally across videos under GLOBAL_DRAWING_SCOPE
        study_server.delete_drawings(
            {"id": ["drawing-1"], "videoId": ["video-2"], "symbol": ["BTCUSDT"], "interval": ["60"]}
        )
        self.assertEqual(len(study_server.list_drawings("video-1", "BTCUSDT", "60")), 0)

    def test_drawings_are_shared_across_intervals(self):
        study_server.save_drawing(sample_drawing(interval="240"))

        drawings_on_hourly = study_server.list_drawings("video-1", "BTCUSDT", "60")
        self.assertEqual([drawing["id"] for drawing in drawings_on_hourly], ["drawing-1"])

        study_server.delete_drawings(
            {"videoId": ["video-1"], "symbol": ["BTCUSDT"], "interval": ["60"]}
        )
        self.assertEqual(study_server.list_drawings("video-1", "BTCUSDT", "240"), [])

    def test_replace_drawings_is_atomic_and_can_clear_scope(self):
        study_server.save_drawing(sample_drawing())
        replacement = sample_drawing(
            id="drawing-2",
            toolType="HorizontalLine",
            points=[{"timestamp": 1_704_067_200, "price": 42_500}],
        )
        result = study_server.replace_drawings({
            "videoId": "video-1", "symbol": "BTCUSDT", "interval": "240",
            "drawings": [replacement],
        })
        self.assertEqual([drawing["id"] for drawing in result], ["drawing-2"])
        self.assertEqual(
            [drawing["id"] for drawing in study_server.list_drawings("video-1", "BTCUSDT", "60")],
            ["drawing-2"],
        )
        study_server.replace_drawings({
            "videoId": "video-1", "symbol": "BTCUSDT", "interval": "60", "drawings": [],
        })
        self.assertEqual(study_server.list_drawings("video-1", "BTCUSDT", "240"), [])


class ChartCacheTests(TemporaryWorkspaceDatabase):
    def test_bybit_review_accepts_listed_perpetual_without_adding_a_custom_symbol(self):
        cursor = 1_700_000_000_000
        with (
            mock.patch.object(study_server, "get_offline_mode", return_value=False),
            mock.patch.object(study_server.MARKET_DATA_PROVIDER, "usdt_perpetual_presence", return_value="present") as presence,
            mock.patch.object(study_server, "load_candle_range", return_value=([], "sqlite", None)) as load,
        ):
            study_server.load_replay_candles("LTCUSDT", "5", cursor, 500)
            presence.assert_called_once_with("LTCUSDT")
            self.assertEqual(load.call_args.args[:2], ("LTCUSDT", "5"))
            self.assertNotIn("LTCUSDT", [item["symbol"] for item in study_server.get_all_symbols()])
            with self.assertRaisesRegex(ValueError, "尚未添加"):
                study_server.get_paper_trades("LTCUSDT")
            presence.return_value = "absent"
            with self.assertRaisesRegex(ValueError, "目录中没有 UNKNOWNUSDT"):
                study_server.load_replay_candles("UNKNOWNUSDT", "5", cursor, 500)
            load.assert_called_once()

    def test_retired_flow_tables_are_preserved_but_not_created(self):
        legacy_tables = (
            "market_oi_1h", "market_oi_1h_cache_ranges", "market_oi_15m",
            "market_oi_15m_cache_ranges", "market_oi_5m", "market_oi_cache_ranges",
            "market_cvd_5m", "market_cvd_days",
        )
        with study_server.database() as connection:
            current = {
                row["name"] for row in connection.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            }
            self.assertTrue(set(legacy_tables).isdisjoint(current))
            connection.execute("CREATE TABLE market_oi_15m (value INTEGER)")
            connection.execute("INSERT INTO market_oi_15m VALUES (42)")

        study_server.initialize_database()
        with study_server.database() as connection:
            self.assertEqual(
                connection.execute("SELECT value FROM market_oi_15m").fetchone()["value"],
                42,
            )

    def test_contiguous_cache_fragments_cover_a_requested_range(self):
        with study_server.database() as connection:
            connection.executemany(
                "INSERT INTO market_cache_ranges VALUES (?, ?, ?, ?, ?)",
                [
                    ("BTCUSDT", "60", 1000, 1999, "now"),
                    ("BTCUSDT", "60", 2000, 2999, "now"),
                    ("BTCUSDT", "60", 3000, 3999, "now"),
                ],
            )
        self.assertTrue(study_server.cached_range_contains("BTCUSDT", "60", 1200, 3800))
        self.assertFalse(study_server.cached_range_contains("BTCUSDT", "60", 900, 3800))
        self.assertFalse(study_server.cached_range_contains("BTCUSDT", "60", 1200, 4100))

    def test_position_review_candles_use_bybit_only_for_btc_eth(self):
        with mock.patch.object(
            study_server.MARKET_DATA_PROVIDER,
            "usdt_perpetual_presence",
            return_value="present",
        ):
            self.assertEqual(
                study_server.resolve_position_candle_venue("BTCUSDT", "gate"),
                "bybit",
            )
            self.assertEqual(
                study_server.resolve_position_candle_venue("ETHUSDT", "bitget"),
                "bybit",
            )
            self.assertEqual(
                study_server.resolve_position_candle_venue("ETHFIUSDT", "gate"),
                "gate",
            )
            self.assertEqual(
                study_server.resolve_position_candle_venue("INTCUSDT", "bitget"),
                "bitget",
            )
            self.assertEqual(
                study_server.resolve_position_candle_venue("ARBUSDT"),
                "bybit",
            )
        with mock.patch.object(
            study_server.MARKET_DATA_PROVIDER,
            "usdt_perpetual_presence",
            return_value="absent",
        ):
            self.assertEqual(
                study_server.resolve_position_candle_venue("SHIBUSDT"),
                "bitget",
            )
            self.assertEqual(study_server.resolve_position_candle_venue("SHIBUSDT", "bybit"), "bybit")

    def test_position_review_falls_back_to_bybit_when_venue_fetch_fails(self):
        bybit_row = {
            "timestamp": 1_700_000_000_000,
            "open": 1,
            "high": 1,
            "low": 1,
            "close": 1,
            "volume": 1,
        }
        with mock.patch.object(
            study_server,
            "load_venue_candle_range",
            return_value=([], "sqlite", "Gate K 线请求失败"),
        ), mock.patch.object(
            study_server.MARKET_DATA_PROVIDER,
            "usdt_perpetual_presence",
            return_value="present",
        ), mock.patch.object(
            study_server,
            "load_candle_range",
            return_value=([bybit_row], "bybit", ""),
        ):
            payload = study_server.load_position_review_candles(
                "ARBUSDT",
                "15",
                1_700_000_000_000,
                1_700_000_900_000,
                "gate",
            )
        self.assertEqual(payload["candleVenue"], "bybit")
        self.assertEqual(payload["candles"], [bybit_row])
        self.assertIn("已回退 Bybit", payload["warning"])

    def test_bybit_presence_is_unknown_before_catalog_loads(self):
        from market_data_provider import CcxtBybitMarketDataProvider

        provider = CcxtBybitMarketDataProvider()
        provider.exchange.markets = {}
        with mock.patch.object(provider, "_schedule_catalog_refresh"):
            self.assertEqual(provider.usdt_perpetual_presence("BTCUSDT"), "unknown")
        provider._perpetual_catalog = [
            {
                "symbol": "BTCUSDT",
                "base": "BTC",
                "quote": "USDT",
                "name": "BTC/USDT 永续",
            }
        ]
        provider._perpetual_catalog_loaded_at = 1.0
        self.assertEqual(provider.usdt_perpetual_presence("BTCUSDT"), "present")
        self.assertEqual(provider.usdt_perpetual_presence("SHIBUSDT"), "absent")
        self.assertTrue(provider.has_usdt_perpetual_symbol("BTCUSDT"))
        self.assertFalse(provider.has_usdt_perpetual_symbol("SHIBUSDT"))

    def test_save_candles_does_not_cover_open_bar_or_internal_holes(self):
        now = 1_787_809_200_000
        interval = "15"
        interval_ms = study_server.INTERVAL_MILLISECONDS[interval]
        with mock.patch.object(study_server.time, "time", return_value=now / 1000):
            open_ts = study_server.current_open_candle_timestamp(interval, now)
            last_closed = open_ts - interval_ms
            older = last_closed - interval_ms * 2
            skipped = last_closed - interval_ms
            candles = [
                ("BTCUSDT", interval, older, 100, 101, 99, 100.5, 10),
                ("BTCUSDT", interval, last_closed, 100.5, 102, 100, 101, 12),
                ("BTCUSDT", interval, open_ts, 101, 101.2, 100.8, 101.1, 0.4),
            ]
            study_server.save_candles(
                "BTCUSDT",
                interval,
                older,
                open_ts + interval_ms - 1,
                candles,
            )
            self.assertTrue(
                study_server.cached_range_contains("BTCUSDT", interval, older, older)
            )
            self.assertFalse(
                study_server.cached_range_contains("BTCUSDT", interval, skipped, skipped)
            )
            self.assertTrue(
                study_server.cached_range_contains(
                    "BTCUSDT", interval, last_closed, last_closed
                )
            )
            self.assertFalse(
                study_server.cached_range_contains("BTCUSDT", interval, open_ts, open_ts)
            )

    def test_load_candle_range_repairs_claimed_hole_and_stale_partial(self):
        now = 1_787_809_200_000
        interval = "15"
        interval_ms = study_server.INTERVAL_MILLISECONDS[interval]
        study_server.MARKET_RANGE_REPAIR_AT.clear()
        study_server.MARKET_FETCH_FAILURES.pop(("BTCUSDT", interval), None)
        with mock.patch.object(study_server.time, "time", return_value=now / 1000):
            last_closed = study_server.latest_closed_candle_timestamp(interval, now)
            first_ts = last_closed - interval_ms * 2
            hole_ts = last_closed - interval_ms
            with study_server.database() as connection:
                connection.executemany(
                    "INSERT INTO market_candles VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        ("BTCUSDT", interval, first_ts, 100, 101, 99, 100.5, 20),
                        ("BTCUSDT", interval, last_closed, 90, 91, 89, 90.5, 25),
                    ],
                )
                connection.execute(
                    "INSERT INTO market_cache_ranges VALUES (?, ?, ?, ?, ?)",
                    (
                        "BTCUSDT",
                        interval,
                        first_ts,
                        last_closed + interval_ms - 1,
                        "now",
                    ),
                )

            def fetch_missing(symbol, interval_name, start_timestamp, end_timestamp):
                self.assertEqual(symbol, "BTCUSDT")
                self.assertEqual(interval_name, interval)
                return [
                    ("BTCUSDT", interval, hole_ts, 100.5, 101, 100, 100.8, 18),
                    ("BTCUSDT", interval, last_closed, 100.8, 101.2, 100.4, 101, 22),
                ]

            with mock.patch.object(
                study_server,
                "fetch_market_candles",
                side_effect=fetch_missing,
            ), mock.patch.object(
                study_server,
                "request_needs_trailing_refresh",
                return_value=False,
            ):
                candles, source, warning = study_server.load_candle_range(
                    "BTCUSDT",
                    interval,
                    first_ts,
                    last_closed,
                    offline=False,
                    wait_for_refresh=True,
                )

        timestamps = [candle["timestamp"] for candle in candles]
        self.assertEqual(timestamps, [first_ts, hole_ts, last_closed])
        self.assertEqual(source, "bybit")
        self.assertEqual(warning, "")
        repaired = next(candle for candle in candles if candle["timestamp"] == last_closed)
        self.assertEqual(repaired["open"], 100.8)
        self.assertEqual(repaired["close"], 101)

    def test_claimed_long_gap_is_repaired_from_bybit_and_venue(self):
        interval = "15"
        interval_ms = study_server.INTERVAL_MILLISECONDS[interval]
        now = 1_787_809_200_000
        last = study_server.latest_closed_candle_timestamp(interval, now)
        first = last - interval_ms * 8
        study_server.MARKET_RANGE_REPAIR_AT.clear()
        with study_server.database() as connection:
            for table, prefix in (
                ("market_candles", ("BTCUSDT", interval)),
                ("venue_market_candles", ("gate", "SOLUSDT", interval)),
            ):
                connection.executemany(
                    f"INSERT INTO {table} VALUES ({','.join('?' for _ in range(len(prefix) + 6))})",
                    [(*prefix, stamp, 100, 101, 99, 100, 10) for stamp in (first, last)],
                )
            connection.execute(
                "INSERT INTO market_cache_ranges VALUES (?, ?, ?, ?, ?)",
                ("BTCUSDT", interval, first, last + interval_ms - 1, "now"),
            )
            connection.execute(
                "INSERT INTO venue_market_cache_ranges VALUES (?, ?, ?, ?, ?, ?)",
                ("gate", "SOLUSDT", interval, first, last + interval_ms - 1, "now"),
            )

        def fetched(symbol, interval_name, interval_length, start, end):
            return [
                (symbol, interval_name, stamp, 100, 101, 99, 100, 10)
                for stamp in range(start, end + 1, interval_length)
            ]

        with mock.patch.object(study_server.time, "time", return_value=now / 1000), \
            mock.patch.object(study_server, "request_needs_trailing_refresh", return_value=False), \
            mock.patch.object(study_server, "fetch_market_candles", side_effect=lambda s, i, a, b: fetched(s, i, interval_ms, a, b)) as bybit_fetch, \
            mock.patch.object(study_server, "_fallback_candle_provider") as venue_provider:
            venue_provider.return_value.fetch_candles.side_effect = fetched
            bybit, _, bybit_warning = study_server.load_candle_range(
                "BTCUSDT", interval, first, last, offline=False
            )
            venue, _, venue_warning = study_server.load_venue_candle_range(
                "gate", "SOLUSDT", interval, first, last
            )

        self.assertEqual(len(bybit), 9)
        self.assertEqual(len(venue), 9)
        self.assertEqual(bybit_warning, "")
        self.assertEqual(venue_warning, "")
        bybit_fetch.assert_called_once()
        venue_provider.return_value.fetch_candles.assert_called_once()

    def test_offline_mode_never_fetches_missing_ranges(self):
        original_fetch = study_server.fetch_market_candles
        study_server.fetch_market_candles = lambda *args: self.fail("offline mode used network")
        try:
            with self.assertRaisesRegex(RuntimeError, "仅本地模式"):
                study_server.load_candle_range("BTCUSDT", "60", 1000, 2000, offline=True)
        finally:
            study_server.fetch_market_candles = original_fetch

    def test_complete_range_raises_when_online_refresh_fails_with_stale_candles(self):
        with study_server.database() as connection:
            connection.execute(
                "INSERT INTO market_candles VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ("BTCUSDT", "60", 1000, 100, 101, 99, 100.5, 12),
            )
        study_server.MARKET_FETCH_FAILURES.pop(("BTCUSDT", "60"), None)

        with mock.patch.object(
            study_server,
            "fetch_market_candles",
            side_effect=RuntimeError("Bybit 暂时不可用"),
        ):
            with self.assertRaisesRegex(RuntimeError, "Bybit 暂时不可用"):
                study_server.load_candle_range(
                    "BTCUSDT",
                    "60",
                    1000,
                    3_601_000,
                    offline=False,
                    require_complete=True,
                )

        study_server.MARKET_FETCH_FAILURES.pop(("BTCUSDT", "60"), None)

    def test_complete_live_tail_surfaces_refresh_failure(self):
        with study_server.database() as connection:
            connection.execute(
                "INSERT INTO market_candles VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ("BTCUSDT", "60", 1000, 100, 101, 99, 100.5, 12),
            )
            connection.execute(
                "INSERT INTO market_cache_ranges VALUES (?, ?, ?, ?, ?)",
                ("BTCUSDT", "60", 1000, 2000, "now"),
            )

        with (
            mock.patch.object(
                study_server,
                "request_needs_trailing_refresh",
                return_value=True,
            ),
            mock.patch.object(
                study_server,
                "refresh_trailing_candles",
                side_effect=RuntimeError("尾部刷新失败"),
            ) as refresh_tail,
        ):
            with self.assertRaisesRegex(RuntimeError, "尾部刷新失败"):
                study_server.load_candle_range(
                    "BTCUSDT",
                    "60",
                    1000,
                    2000,
                    offline=False,
                    require_complete=True,
                )

        self.assertTrue(refresh_tail.call_args.kwargs["wait_for_lock"])
        self.assertTrue(refresh_tail.call_args.kwargs["raise_on_error"])

    def test_market_catalog_only_contains_active_linear_usdt_perpetuals(self):
        markets = {
            "btc-swap": {
                "id": "BTCUSDT", "base": "BTC", "quote": "USDT", "settle": "USDT",
                "swap": True, "linear": True, "active": True,
            },
            "eth-spot": {
                "id": "ETHUSDT", "base": "ETH", "quote": "USDT", "settle": None,
                "swap": False, "linear": None, "active": True,
            },
            "btc-future": {
                "id": "BTCUSDT-260925", "base": "BTC", "quote": "USDT", "settle": "USDT",
                "swap": False, "linear": True, "active": True,
            },
            "btc-usdc": {
                "id": "BTCPERP", "base": "BTC", "quote": "USDC", "settle": "USDC",
                "swap": True, "linear": True, "active": True,
            },
            "old-swap": {
                "id": "OLDUSDT", "base": "OLD", "quote": "USDT", "settle": "USDT",
                "swap": True, "linear": True, "active": False,
            },
        }
        catalog = study_server.MARKET_DATA_PROVIDER._build_perpetual_catalog(markets)
        self.assertEqual([item["symbol"] for item in catalog], ["BTCUSDT"])

    def test_market_provider_uses_system_proxy_when_environment_has_none(self):
        provider_class = type(study_server.MARKET_DATA_PROVIDER)
        with (
            mock.patch.dict(os.environ, {}, clear=True),
            mock.patch(
                "market_data_provider.getproxies",
                return_value={"https": "http://127.0.0.1:7890"},
            ),
        ):
            provider = provider_class()

        self.assertEqual(provider.exchange.httpsProxy, "http://127.0.0.1:7890")

    def test_trailing_refresh_expires_when_a_new_candle_closes(self):
        fetch_key = ("BTCUSDT", "60")
        interval_ms = study_server.INTERVAL_MILLISECONDS["60"]
        now = 1_786_268_536_566
        boundary = study_server.latest_closed_candle_timestamp("60", now)
        study_server.MARKET_TRAILING_REFRESH_AT[fetch_key] = 100
        study_server.MARKET_TRAILING_REFRESH_BOUNDARY[fetch_key] = boundary
        try:
            self.assertTrue(
                study_server.trailing_refresh_is_fresh(
                    fetch_key,
                    "60",
                    now_monotonic=101,
                    now_timestamp=now,
                )
            )
            self.assertFalse(
                study_server.trailing_refresh_is_fresh(
                    fetch_key,
                    "60",
                    now_monotonic=101,
                    now_timestamp=now + interval_ms,
                )
            )
            for interval in study_server.VALID_INTERVALS:
                self.assertGreater(
                    study_server.trailing_refresh_bar_count(interval),
                    0,
                )
        finally:
            study_server.MARKET_TRAILING_REFRESH_AT.pop(fetch_key, None)
            study_server.MARKET_TRAILING_REFRESH_BOUNDARY.pop(fetch_key, None)

    def test_symbol_search_merges_saved_and_recommended_perpetuals(self):
        recommendation = {
            "symbol": "1000PEPEUSDT",
            "base": "1000PEPE",
            "quote": "USDT",
            "name": "1000PEPE/USDT 永续",
        }
        with (
            mock.patch.object(study_server, "get_offline_mode", return_value=False),
            mock.patch.object(
                study_server.MARKET_DATA_PROVIDER,
                "search_usdt_perpetual_markets",
                return_value=[recommendation],
            ),
        ):
            payload = study_server.search_perpetual_symbols("pepe", 20)

        self.assertEqual([item["symbol"] for item in payload["symbols"]], ["1000PEPEUSDT"])
        self.assertFalse(payload["symbols"][0]["added"])

    def test_video_chart_stops_exactly_at_publish_time(self):
        anchor = 1_704_067_200_000
        now = 1_800_000_000_000
        with (
            mock.patch.object(study_server.time, "time", return_value=now / 1000),
            mock.patch.object(study_server, "load_candle_range", return_value=([], "sqlite", "")) as load_range,
        ):
            payload = study_server.load_chart_candles("BTCUSDT", "60", anchor)

        self.assertEqual(payload["effectiveCutoff"], anchor)
        self.assertEqual(payload["requestedCutoff"], anchor)
        self.assertEqual(payload["loadedCutoff"], anchor)
        self.assertFalse(payload["hasMoreLater"])
        self.assertNotIn("futureDays", payload)
        self.assertEqual(load_range.call_args_list[0].args[3], anchor)
        self.assertTrue(load_range.call_args_list[0].kwargs["wait_for_refresh"])
        self.assertEqual(load_range.call_count, 2)

    def test_empty_historical_chart_retries_around_now(self):
        anchor = 1_620_518_400_000
        now = 1_787_209_200_000
        latest = {
            "timestamp": now - 86_400_000,
            "open": 1,
            "high": 2,
            "low": 0.5,
            "close": 1.5,
            "volume": 10,
        }

        def load_range(symbol, interval, start_timestamp, end_timestamp, **kwargs):
            if end_timestamp >= now - 1:
                return ([latest], "bybit", "")
            return ([], "sqlite", "")

        with (
            mock.patch.object(study_server.time, "time", return_value=now / 1000),
            mock.patch.object(
                study_server, "load_candle_range", side_effect=load_range
            ) as mocked_range,
        ):
            payload = study_server.load_chart_candles("BTCUSDT", "D", anchor)

        self.assertEqual(payload["candles"], [latest])
        self.assertEqual(payload["requestedCutoff"], anchor)
        self.assertEqual(payload["effectiveCutoff"], now)
        self.assertEqual(payload["source"], "bybit")
        self.assertEqual(mocked_range.call_count, 2)

    def test_replay_requires_complete_range_and_excludes_open_candle(self):
        now = 1_786_268_536_566
        interval_ms = study_server.INTERVAL_MILLISECONDS["60"]
        latest_closed = study_server.latest_closed_candle_timestamp("60", now)
        current_open = latest_closed + interval_ms
        candles = [
            {
                "timestamp": latest_closed,
                "open": 100,
                "high": 101,
                "low": 99,
                "close": 100.5,
                "volume": 10,
            },
            {
                "timestamp": current_open,
                "open": 100.5,
                "high": 102,
                "low": 100,
                "close": 101,
                "volume": 5,
            },
        ]
        with (
            mock.patch.object(study_server.time, "time", return_value=now / 1000),
            mock.patch.object(
                study_server,
                "load_candle_range",
                return_value=(candles, "bybit", ""),
            ) as load_range,
        ):
            payload = study_server.load_replay_candles(
                "BTCUSDT",
                "60",
                latest_closed,
                500,
            )

        self.assertTrue(load_range.call_args.kwargs["require_complete"])
        self.assertEqual(payload["effectiveCutoff"], latest_closed)
        self.assertEqual(
            [candle["timestamp"] for candle in payload["candles"]],
            [latest_closed],
        )

        with (
            mock.patch.object(study_server.time, "time", return_value=now / 1000),
            mock.patch.object(study_server, "load_candle_range", side_effect=RuntimeError("缺口待补齐")),
            mock.patch.object(study_server, "list_candles", return_value=candles),
        ):
            fallback = study_server.load_replay_candles("BTCUSDT", "60", latest_closed, 500)
        self.assertEqual(fallback["source"], "sqlite")
        self.assertIn("缺口待补齐", fallback["warning"])
        self.assertEqual(fallback["candles"], [candles[0]])

        with (
            mock.patch.object(study_server.time, "time", return_value=now / 1000),
            mock.patch.object(
                study_server,
                "load_candle_range",
                return_value=(candles, "bybit", ""),
            ) as later_range,
        ):
            later_payload = study_server.load_later_candles(
                "BTCUSDT",
                "60",
                latest_closed - interval_ms,
                100,
            )

        self.assertTrue(later_range.call_args.kwargs["require_complete"])
        self.assertEqual(
            [candle["timestamp"] for candle in later_payload["candles"]],
            [latest_closed],
        )


class WorkspaceValidationTests(TemporaryWorkspaceDatabase):
    def test_rejects_unknown_system_and_wrong_point_count(self):
        invalid_drawings = [
            sample_drawing(toolType="Text"),
            sample_drawing(id="__system__:marker"),
            sample_drawing(points=sample_drawing()["points"][:1]),
            sample_drawing(options={"width": float("nan")}),
        ]
        for drawing in invalid_drawings:
            with self.subTest(drawing=drawing), self.assertRaises(ValueError):
                study_server.validate_drawing(drawing)

    def test_incompatible_drawing_schema_is_rejected_without_data_loss(self):
        with closing(sqlite3.connect(study_server.DATABASE_FILE)) as connection, connection:
            connection.execute("DROP TABLE chart_drawings")
            connection.execute(
                """CREATE TABLE chart_drawings (
                    id TEXT PRIMARY KEY, video_id TEXT, symbol TEXT, interval TEXT,
                    kind TEXT, points_json TEXT, created_at TEXT, updated_at TEXT
                )"""
            )
            connection.execute(
                "INSERT INTO chart_drawings VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ("old-1", "video-1", "BTCUSDT", "60", "trend", "[]", "now", "now"),
            )

        with self.assertRaisesRegex(RuntimeError, "不会自动删表"):
            study_server.initialize_database()

        with closing(sqlite3.connect(study_server.DATABASE_FILE)) as connection, connection:
            columns = {row[1] for row in connection.execute("PRAGMA table_info(chart_drawings)")}
            count = connection.execute("SELECT COUNT(*) FROM chart_drawings").fetchone()[0]
        self.assertNotIn("tool_json", columns)
        self.assertIn("points_json", columns)
        self.assertEqual(count, 1)

    def test_learning_state_updates_are_atomic_and_keep_updated_time(self):
        def save_record(index):
            study_server.update_learning_state(
                f"video-{index}",
                {
                    "status": "learning",
                    "note": f"note-{index}",
                    "bookmarked": index % 2 == 0,
                    "updatedAt": f"2026-08-09T12:{index:02d}:00+08:00",
                },
            )

        with ThreadPoolExecutor(max_workers=12) as executor:
            list(executor.map(save_record, range(30)))

        records = study_server.load_state()["records"]
        self.assertEqual(len(records), 30)
        self.assertEqual(records["video-7"]["note"], "note-7")
        self.assertEqual(
            records["video-7"]["updatedAt"],
            "2026-08-09T12:07:00+08:00",
        )

    def test_learning_state_rejects_naive_updated_time(self):
        with self.assertRaisesRegex(ValueError, "必须包含时区"):
            study_server.validate_learning_record(
                {
                    "status": "learned",
                    "note": "",
                    "updatedAt": "2026-08-09T12:00:00",
                }
            )

    def test_paper_trade_rejects_naive_created_time(self):
        with self.assertRaisesRegex(ValueError, "时间格式无效"):
            study_server.save_paper_trade(
                {
                    "id": "trade-naive-time",
                    "videoId": "__global__",
                    "symbol": "BTCUSDT",
                    "interval": "60",
                    "direction": "LONG",
                    "entryPrice": 100,
                    "tpPrice": 110,
                    "slPrice": 95,
                    "status": "OPEN",
                    "createdAt": "2026-08-09T12:00:00",
                }
            )


class PositionReviewStorageTests(TemporaryWorkspaceDatabase):
    def test_exness_manual_retry_bypasses_recent_failure_and_fills_only_missing_candles(self):
        from exness_market_provider import DEFAULT_GATEWAY
        from exness_replay_data import ExnessReplayData

        timestamp = 1_700_000_040_000
        candle = {"timestamp": timestamp, "open": 100, "high": 101, "low": 99, "close": 100}
        provider = mock.Mock()
        provider.fetch.side_effect = [RuntimeError("连接中断"), [candle]]
        credentials = {"gatewayHost": DEFAULT_GATEWAY, "accountId": "1"}
        replay = ExnessReplayData(study_server.database, study_server.DATABASE_LOCK, provider, lambda: credentials)

        with self.assertRaisesRegex(RuntimeError, "连接中断"):
            replay.load_edge("BTCUSD", "1", before=timestamp + 60_000, limit=1)
        with self.assertRaisesRegex(RuntimeError, "连接中断"):
            replay.load_edge("BTCUSD", "1", before=timestamp + 60_000, limit=1)
        self.assertEqual(provider.fetch.call_count, 1)
        batch = replay.load_edge("BTCUSD", "1", before=timestamp + 60_000, limit=1, retry=True)
        self.assertEqual(batch["candles"], [candle])
        self.assertIsNone(batch["warning"])
        self.assertEqual(provider.fetch.call_count, 2)
        provider.fetch.assert_called_with(credentials, "BTCUSD", "1", timestamp, timestamp + 60_000)

    def test_cfd_sync_preserves_same_time_positions_and_cross_period_drawings(self):
        from gate_cfd_position_provider import parse_cfd_position
        opened = parse_cfd_position({
            "position_id": 101, "symbol": "EURUSD", "position_dir": "Long",
            "time_create": 1700000000, "price_open": "1.1", "volume": "0.2",
        }, closed=False)
        other = {**opened, "positionId": "102"}
        with study_server.database() as connection:
            for position in (opened, other):
                study_server._upsert_exchange_position(connection, position, "2026-10-08")
        for position in (opened, other):
            study_server.save_position_note({"venue": "gate-cfd", "positionId": position["positionId"], "note": position["positionId"]})
        tag = study_server.create_position_tag("CFD")
        study_server.save_position_tag_map({"venue": "gate-cfd", "positionId": "101", "tagIds": [tag["id"]]})
        study_server.save_position_drawing({**sample_drawing(symbol="EURUSD"), "venue": "gate-cfd", "positionId": "101"})
        closed = {**opened, "status": "closed", "exitTimeMs": opened["entryTimeMs"] + 60000, "exitPrice": 1.2, "netPnl": 19.0}
        with study_server.database() as connection:
            study_server._persist_venue_sync(connection, "gate-cfd", [closed], [other], [], False, "2026-10-08", "gate-cfd_usd_total", 1000)
        state = study_server.get_position_review_state()
        cfd_positions = {p["positionId"]: p for p in state["positions"] if p["venue"] == "gate-cfd"}
        self.assertEqual(cfd_positions["101"]["status"], "closed")
        self.assertEqual(cfd_positions["101"]["note"], "101")
        self.assertEqual(cfd_positions["102"]["note"], "102")
        self.assertEqual(cfd_positions["101"]["tagIds"], [tag["id"]])
        self.assertEqual(study_server.list_position_drawings("gate-cfd", "101", "EURUSD", "15")[0]["id"], "drawing-1")
        self.assertEqual(study_server.list_position_drawings("gate-cfd", "102", "EURUSD", "60"), [])
        self.assertIsNone(state["balance"])
        self.assertEqual(state["balances"]["gate-cfd"]["total"], 1000)
        with study_server.database() as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM cfd_drawings").fetchone()[0], 0)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM chart_drawings").fetchone()[0], 0)

    def test_cfd_credentials_are_independent_and_get_never_exposes_secrets(self):
        import json
        with mock.patch.object(study_server, "_encrypt_secret", side_effect=lambda value: "encrypted:" + value):
            study_server.save_position_review_credentials({"venue": "gate-cfd", "apiKey": "fixture-cfd-key", "secret": "fixture-cfd-secret"})
        state = study_server.get_position_review_state()
        self.assertTrue(state["configured"])
        self.assertTrue(state["venues"]["gate-cfd"])
        self.assertFalse(state["venues"]["gate"])
        self.assertNotIn("fixture-cfd", json.dumps(state))
        with mock.patch.object(study_server, "load_gate_credentials", return_value={"apiKey": "fixture", "secret": "fixture"}), mock.patch.object(study_server, "GateCfdPositionProvider") as provider:
            provider.return_value.fetch_closed_positions.return_value = []
            provider.return_value.fetch_open_positions.return_value = []
            provider.return_value.fetch_balance.return_value = {"total": 500, "currency": "USD"}
            result = study_server._sync_position_review()
            self.assertEqual(result["balances"]["gate-cfd"]["total"], 500)
            self.assertIsNone(result["balance"])
            provider.return_value.fetch_open_positions.side_effect = RuntimeError("fixture CFD failure")
            with self.assertRaisesRegex(RuntimeError, "fixture CFD failure"):
                study_server._sync_position_review()
        self.assertEqual(study_server.get_position_review_state()["balances"]["gate-cfd"]["total"], 500)

        with mock.patch.object(study_server, "_encrypt_secret", side_effect=lambda value: "encrypted:" + value), mock.patch.object(study_server, "_decrypt_secret", side_effect=lambda value: value.removeprefix("encrypted:")):
            study_server.save_position_review_credentials({"venue": "gate", "apiKey": "fixture-gate-key", "secret": "fixture-gate-secret"})
            result = study_server.save_position_review_credentials({"venue": "gate-cfd", "reuseGateCredentials": True})
            self.assertEqual(result, {"configured": True, "venue": "gate-cfd"})
            self.assertEqual(study_server.load_gate_credentials("gate-cfd"), {"apiKey": "fixture-gate-key", "secret": "fixture-gate-secret"})
            study_server.save_position_review_credentials({"venue": "gate", "apiKey": "fixture-new-key", "secret": "fixture-new-secret"})
            self.assertEqual(study_server.load_gate_credentials("gate-cfd")["apiKey"], "fixture-gate-key")
        self.assertNotIn("fixture-gate", json.dumps(study_server.get_position_review_state()))

    def test_cfd_candle_cache_keeps_closures_and_never_uses_perpetual_tables(self):
        from cfd_replay_data import CfdReplayData
        start = 1700000000000
        provider = mock.Mock()
        provider.fetch.return_value = []
        replay = CfdReplayData(study_server.database, study_server.DATABASE_LOCK, provider)
        first = replay.load_position_window("EURUSD", "1", start, start + 60000)
        second = replay.load_position_window("EURUSD", "1", start, start + 60000)
        self.assertEqual(first["candles"], [])
        self.assertFalse(second["volumeAvailable"])
        self.assertEqual(provider.fetch.call_count, 1)
        provider.fetch.return_value = [{"timestamp": start + 120000, "open": 1.1, "high": 1.2, "low": 1.0, "close": 1.15}]
        batch = replay.load_position_window("EURUSD", "1", start, start + 120000)
        self.assertEqual(len(batch["candles"]), 1)
        self.assertNotIn("volume", batch["candles"][0])
        with self.assertRaises(ValueError):
            replay.load_position_window("EURUSD", "1", start, start + 3000 * 60000)
        with study_server.database() as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM market_candles").fetchone()[0], 0)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM venue_market_candles").fetchone()[0], 0)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM cfd_candles").fetchone()[0], 1)
        provider.fetch.side_effect = RuntimeError("offline upstream")
        failed = replay.load_position_window("EURUSD", "1", start, start + 180000)
        self.assertEqual(len(failed["candles"]), 1)
        self.assertIn("offline upstream", failed["warning"])
        self.assertTrue(replay._missing("EURUSD", "1", start + 120001, start + 180000))
        position = {
            "venue": "gate-cfd", "positionId": "101", "unifiedSymbol": "EURUSD",
            "chartSymbol": "EURUSD", "side": "long", "status": "closed",
            "entryTimeMs": start, "exitTimeMs": start + 31 * 86400000,
        }
        with study_server.database() as connection:
            study_server._upsert_exchange_position(connection, position, "2026-10-08")
        with mock.patch.object(study_server.CFD_REPLAY, "load_position_window", return_value=first) as load, mock.patch.object(study_server, "load_candle_range") as perpetual:
            batch = study_server.load_position_review_candles("EURUSD", "1", start, position["exitTimeMs"], "gate-cfd")
            self.assertTrue(batch["truncated"])
            self.assertFalse(batch["volumeAvailable"])
            args = load.call_args.args
            self.assertLessEqual((args[3] - args[2]) // 60000 + 1, 3000)
            perpetual.assert_not_called()
        with self.assertRaisesRegex(ValueError, "请先同步"):
            study_server.load_position_review_candles("XAGUSD", "1", start, start + 60000, "gate-cfd")

    def test_cfd_exclusive_gate_end_rechecks_v1_and_keeps_page_boundaries(self):
        from cfd_replay_data import CfdReplayData
        from gate_cfd_provider import GateCfdMarketDataProvider
        provider = GateCfdMarketDataProvider()
        replay = CfdReplayData(study_server.database, study_server.DATABASE_LOCK, provider)
        start, step = 1_700_000_100_000, 300_000
        end = start + 501 * step
        bars = [{"timestamp": start + i * step, "open": 100, "high": 110, "low": 90, "close": 105}
                for i in range(502) if not 60 <= i < 72]

        def gate_page(symbol, params):
            left = params.get("begin_time", 0) * 1000
            right = params["end_time"] * 1000
            return [bar for bar in bars if left <= bar["timestamp"] < right][-params.get("limit", 500):]

        with study_server.database() as connection:
            connection.execute("INSERT INTO cfd_cache_ranges VALUES ('NAS100', '5', ?, ?, 1, 1)", (start, end))
        with mock.patch.object(provider, "_request", side_effect=gate_page) as request:
            self.assertEqual(replay.load_position_window("NAS100", "5", start, end)["candles"], bars)
            self.assertEqual(request.call_count, 2)
            replay.load_position_window("NAS100", "5", start, end)
            self.assertEqual(request.call_count, 2)
            self.assertEqual(provider.fetch("NAS100", "5", end=end, limit=1), bars[-1:])
            self.assertEqual(provider.fetch("NAS100", "5", end=end - 1, limit=1), bars[-2:-1])

    def test_cfd_gap_repair_and_confirmed_break_require_real_endpoints(self):
        from cfd_replay_data import CfdReplayData
        provider = mock.Mock()
        replay = CfdReplayData(study_server.database, study_server.DATABASE_LOCK, provider)
        start, step = 1_700_000_100_000, 300_000
        bars = [{"timestamp": start + i * step, "open": 100, "high": 110, "low": 90, "close": 105}
                for i in (0, 1, 2, 15)]
        end = bars[-1]["timestamp"]
        replay._store("NAS100", "5", start, end, [bars[0], *bars[2:]])
        provider.fetch.return_value = bars[:3]
        self.assertEqual(replay.load_position_window("NAS100", "5", start, end)["candles"], bars)
        self.assertEqual(replay.verify_gap("NAS100", "5", start, start + 2 * step), [bars[1]])
        self.assertEqual(provider.fetch.call_count, 1)
        gap = ("NAS100", "5", start + 2 * step, end)
        for partial in ([], bars[-1:]):
            provider.fetch.return_value = partial
            with self.assertRaisesRegex(RuntimeError, "无法确认"):
                replay.verify_gap(*gap)
        provider.fetch.return_value = bars[2:]
        self.assertEqual(replay.verify_gap(*gap), [])
        self.assertEqual(replay.verify_gap(*gap), [])
        self.assertEqual(provider.fetch.call_count, 4)
        with self.assertRaisesRegex(RuntimeError, "离线"):
            replay.verify_gap(*gap, offline=True)
        self.assertEqual(replay._rows("NAS100", "5", start, end), bars)

    def test_cfd_live_candles_expire_and_are_rechecked_after_close_and_restart(self):
        from cfd_replay_data import CfdReplayData
        from gate_cfd_provider import CFD_INTERVAL_MS
        start = 1700000000000  # Deliberately not UTC midnight or interval-aligned.
        for interval, step in CFD_INTERVAL_MS.items():
            with self.subTest(interval=interval):
                provider = mock.Mock()
                row = {"timestamp": start, "open": 100, "high": 120, "low": 90, "close": 101}
                provider.fetch.return_value = [row]
                replay = CfdReplayData(study_server.database, study_server.DATABASE_LOCK, provider)
                with mock.patch("cfd_replay_data.time.time", return_value=(start + 30000) / 1000) as clock:
                    first = replay.load_position_window("EURUSD", interval, start, start)
                    replay.load_position_window("EURUSD", interval, start, start)
                    self.assertEqual(provider.fetch.call_count, 1)
                    self.assertEqual(first["candles"][0]["close"], 101)
                    with study_server.database() as connection:
                        self.assertEqual(connection.execute(
                            "SELECT COUNT(*) FROM cfd_cache_ranges WHERE symbol='EURUSD' AND interval=?",
                            (interval,),
                        ).fetchone()[0], 0)
                    clock.return_value += 30
                    provider.fetch.return_value = [{**row, "close": 105}]
                    self.assertEqual(replay.load_position_window("EURUSD", interval, start, start)["candles"][0]["close"], 105)
                    self.assertEqual(provider.fetch.call_count, 2)
                    # No visits for several periods, then a new server process.
                    clock.return_value = (start + 4 * step + 3600000) / 1000
                    replay = CfdReplayData(study_server.database, study_server.DATABASE_LOCK, provider)
                    provider.fetch.return_value = [{**row, "close": 109}]
                    corrected = replay.load_position_window("EURUSD", interval, start, start)
                    self.assertEqual(corrected["candles"][0]["close"], 109)
                    replay.load_position_window("EURUSD", interval, start, start)
                    self.assertEqual(provider.fetch.call_count, 3)

    def test_cfd_legacy_ranges_revalidate_only_requested_window_and_preserve_offline_data(self):
        from cfd_replay_data import CfdReplayData
        start, step = 1700000000000, 86400000
        with study_server.database() as connection:
            # Exercise migration of the actual five-column legacy schema.
            connection.execute("ALTER TABLE cfd_cache_ranges DROP COLUMN cache_version")
            connection.execute("INSERT INTO cfd_cache_ranges VALUES ('JPN225', 'D', ?, ?, 1)", (start - 100 * step, start + 100 * step))
            connection.execute("INSERT INTO cfd_candles VALUES ('JPN225', 'D', ?, 100, 120, 90, 101)", (start,))
        study_server.initialize_database()
        provider = mock.Mock()
        replay = CfdReplayData(study_server.database, study_server.DATABASE_LOCK, provider)
        offline = replay.load_position_window("JPN225", "D", start, start, offline=True)
        self.assertEqual(offline["candles"][0]["close"], 101)
        provider.fetch.assert_not_called()
        provider.fetch.side_effect = RuntimeError("offline upstream")
        failed = replay.load_position_window("JPN225", "D", start, start)
        self.assertIn("offline upstream", failed["warning"])
        self.assertEqual(replay._missing("JPN225", "D", start, start), [(start, start)])
        provider.fetch.side_effect = None
        provider.fetch.return_value = [{"timestamp": start, "open": 100, "high": 120, "low": 90, "close": 109}]
        replay = CfdReplayData(study_server.database, study_server.DATABASE_LOCK, provider)
        corrected = replay.load("JPN225", "D", anchor=start, limit=1)
        self.assertEqual(corrected["candles"][0]["close"], 109)
        provider.fetch.assert_called_with("JPN225", "D", start=start, end=start)
        self.assertEqual(replay._missing("JPN225", "D", start - step, start), [(start - step, start - 1)])
        with study_server.database() as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM cfd_cache_ranges WHERE cache_version=0").fetchone()[0], 1)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM cfd_candles").fetchone()[0], 1)

    def test_cfd_live_freshness_is_scoped_to_range_and_does_not_survive_closure(self):
        from cfd_replay_data import CfdReplayData
        start, step = 1700000000000, 60000
        provider = mock.Mock()
        provider.fetch.return_value = []
        replay = CfdReplayData(study_server.database, study_server.DATABASE_LOCK, provider)
        with mock.patch("cfd_replay_data.time.time", return_value=(start + step + 29000) / 1000) as clock:
            replay._ensure("EURUSD", "1", start, start)
            self.assertEqual(replay._missing("EURUSD", "1", start, start), [])
            self.assertEqual(replay._missing("EURUSD", "1", start + 1, start + 1), [(start + 1, start + 1)])
            clock.return_value += 2  # Still inside TTL, but past the closed-bar safety margin.
            self.assertEqual(replay._missing("EURUSD", "1", start, start), [(start, start)])
            replay._ensure("EURUSD", "1", start + step, start + step)
            self.assertEqual(replay._missing("EURUSD", "1", start, start), [(start, start)])
            self.assertEqual(replay._missing("XAUUSD", "1", start + step, start + step), [(start + step, start + step)])

    def test_cfd_live_window_reuses_range_until_a_bar_settles(self):
        from cfd_replay_data import CfdReplayData
        stamp = 1700000000000
        provider = mock.Mock()
        provider.fetch.return_value = [{"timestamp": stamp, "open": 1, "high": 2, "low": 1, "close": 2}]
        replay = CfdReplayData(study_server.database, study_server.DATABASE_LOCK, provider)
        with mock.patch("cfd_replay_data.time.time") as clock:
            for seconds in (80, 81, 82, 89, 90, 91):
                clock.return_value = stamp / 1000 + seconds
                replay._ensure("EURUSD", "1", stamp - 180000, stamp + 80000)
                self.assertEqual(provider.fetch.call_count, 1 if seconds < 90 else 2)

    def test_cfd_slow_fetch_and_dst_day_do_not_certify_unfinished_candles(self):
        from cfd_replay_data import CfdReplayData
        start, step = 1700000000000, 86400000
        provider = mock.Mock()
        replay = CfdReplayData(study_server.database, study_server.DATABASE_LOCK, provider)
        with mock.patch("cfd_replay_data.time.time", return_value=(start + step + 3599000) / 1000) as clock:
            def slow_fetch(*args, **kwargs):
                clock.return_value += 2
                return [{"timestamp": start, "open": 100, "high": 120, "low": 90, "close": 101}]
            provider.fetch.side_effect = slow_fetch
            replay._ensure("JPN225", "D", start, start)
            self.assertEqual(replay._missing("JPN225", "D", start, start), [(start, start)])
            with study_server.database() as connection:
                self.assertEqual(connection.execute("SELECT COUNT(*) FROM cfd_cache_ranges").fetchone()[0], 0)

    def test_reader_only_fetches_fills_in_active_venue_symbol_time_scopes(self):
        import position_review_reader
        with study_server.database() as connection:
            for exec_id, venue, symbol, timestamp in [
                ("inside", "bitget", "BTCUSDT", 1700000000000),
                ("wrong-venue", "gate", "BTCUSDT", 1700000000000),
                ("wrong-symbol", "bitget", "ETHUSDT", 1700000000000),
                ("too-old", "bitget", "BTCUSDT", 1600000000000),
            ]:
                study_server._upsert_position_fill(connection, {
                    "venue": venue, "execId": exec_id, "chartSymbol": symbol,
                    "side": "buy", "tradeSide": "open", "price": 60000,
                    "quantity": 1, "timeMs": timestamp,
                }, "2026-08-26T12:00:00+08:00")
        with mock.patch.object(position_review_reader, "assign_fills_to_positions", wraps=study_server.assign_fills_to_positions) as assignment:
            state = study_server.get_position_review_state()
        self.assertEqual([fill["execId"] for fill in assignment.call_args.args[1]], ["inside"])
        self.assertEqual(state["positions"][0]["fills"][0]["execId"], "inside")
        self.assertEqual(state["positions"][0]["calibrationSamples"], [{"timeMs": 1700000000000, "price": 60000}])

    def setUp(self):
        super().setUp()
        with study_server.DATABASE_LOCK, study_server.database() as connection:
            study_server._upsert_exchange_position(
                connection,
                {
                    "venue": "bitget",
                    "positionId": "pos-1",
                    "unifiedSymbol": "BTC/USDT:USDT",
                    "chartSymbol": "BTCUSDT",
                    "side": "long",
                    "status": "closed",
                    "entryPrice": 60000.0,
                    "exitPrice": 62000.0,
                    "contracts": 1.0,
                    "leverage": 10.0,
                    "marginMode": "crossed",
                    "hedged": False,
                    "realizedPnl": 200.0,
                    "netPnl": 195.0,
                    "funding": -2.0,
                    "openFee": 1.5,
                    "closeFee": 1.5,
                    "entryTimeMs": 1700000000000,
                    "exitTimeMs": 1700010000000,
                },
                "2026-08-26T12:00:00+08:00",
            )

    def test_create_list_and_delete_tag(self):
        tag1 = study_server.create_position_tag("突破追单")
        tag2 = study_server.create_position_tag("假突破止损")
        tags = study_server.list_position_tags()
        self.assertEqual(len(tags), 2)
        tag_names = {t["name"] for t in tags}
        self.assertIn("突破追单", tag_names)
        self.assertIn("假突破止损", tag_names)

        # map tag to position
        study_server.save_position_tag_map({
            "venue": "bitget",
            "positionId": "pos-1",
            "tagIds": [tag1["id"], tag2["id"]],
        })
        positions = study_server.list_position_review()
        self.assertEqual(len(positions), 1)
        self.assertEqual(set(positions[0]["tagIds"]), {tag1["id"], tag2["id"]})

        # delete tag1 and verify cascade
        study_server.delete_position_tag(tag1["id"])
        tags_after = study_server.list_position_tags()
        self.assertEqual(len(tags_after), 1)
        self.assertEqual(tags_after[0]["name"], "假突破止损")

        positions_after = study_server.list_position_review()
        self.assertEqual(positions_after[0]["tagIds"], [tag2["id"]])

    def test_position_drawings_persist_per_position_across_timeframes(self):
        first = {
            **sample_drawing(),
            "venue": "bitget",
            "positionId": "pos-1",
        }
        saved = study_server.save_position_drawing(first)
        self.assertEqual(saved["interval"], "60")
        self.assertEqual(
            study_server.list_position_drawings(
                "bitget", "pos-1", "BTCUSDT", "15"
            ),
            [saved],
        )

        second = {
            **sample_drawing(
                id="drawing-2",
                interval="15",
                toolType="HorizontalLine",
                points=[{"timestamp": 1700000000000, "price": 60500.0}],
            ),
            "venue": "bitget",
            "positionId": "pos-1",
        }
        replaced = study_server.replace_position_drawings(
            {
                "venue": "bitget",
                "positionId": "pos-1",
                "symbol": "BTCUSDT",
                "interval": "15",
                "drawings": [saved, second],
            }
        )
        self.assertEqual(
            {(item["id"], item["interval"]) for item in replaced},
            {("drawing-1", "60"), ("drawing-2", "15")},
        )

        study_server.delete_position_drawings(
            {
                "id": ["drawing-1"],
                "venue": ["bitget"],
                "positionId": ["pos-1"],
                "symbol": ["BTCUSDT"],
                "interval": ["15"],
            }
        )
        remaining = study_server.list_position_drawings(
            "bitget", "pos-1", "BTCUSDT", "60"
        )
        self.assertEqual([item["id"] for item in remaining], ["drawing-2"])

        study_server.delete_position_drawings(
            {
                "venue": ["bitget"],
                "positionId": ["pos-1"],
                "symbol": ["BTCUSDT"],
                "interval": ["60"],
            }
        )
        self.assertEqual(
            study_server.list_position_drawings(
                "bitget", "pos-1", "BTCUSDT", "60"
            ),
            [],
        )

    def test_position_drawing_rejects_unknown_position(self):
        with self.assertRaisesRegex(ValueError, "仓位不存在"):
            study_server.save_position_drawing(
                {
                    **sample_drawing(),
                    "venue": "bitget",
                    "positionId": "missing",
                }
            )

    def test_position_drawing_accepts_provider_symbol_length(self):
        long_symbol = "ABCDEFGHIJKLMNOPQRSTUSDT"
        with study_server.DATABASE_LOCK, study_server.database() as connection:
            study_server._upsert_exchange_position(
                connection,
                {
                    "venue": "bitget",
                    "positionId": "long-symbol-position",
                    "unifiedSymbol": "ABCDEFGHIJKLMNOPQRST/USDT:USDT",
                    "chartSymbol": long_symbol,
                    "side": "long",
                    "status": "closed",
                    "entryPrice": 1.0,
                    "exitPrice": 1.1,
                    "contracts": 1.0,
                    "leverage": 1.0,
                    "marginMode": "crossed",
                    "hedged": False,
                    "realizedPnl": 0.1,
                    "netPnl": 0.1,
                    "funding": 0.0,
                    "openFee": 0.0,
                    "closeFee": 0.0,
                    "entryTimeMs": 1700000000000,
                    "exitTimeMs": 1700000100000,
                },
                "2026-08-28T12:00:00+08:00",
            )
        saved = study_server.save_position_drawing(
            {
                **sample_drawing(symbol=long_symbol),
                "venue": "bitget",
                "positionId": "long-symbol-position",
            }
        )
        self.assertEqual(saved["id"], "drawing-1")

    def test_stale_open_with_drawings_is_kept_until_migration(self):
        base = {
            "venue": "bitget",
            "unifiedSymbol": "ETH/USDT:USDT",
            "chartSymbol": "ETHUSDT",
            "side": "long",
            "status": "open",
            "entryPrice": 3000.0,
            "exitPrice": None,
            "contracts": 1.0,
            "leverage": 5.0,
            "marginMode": "crossed",
            "hedged": False,
            "realizedPnl": None,
            "netPnl": None,
            "funding": None,
            "openFee": 0.1,
            "closeFee": None,
            "entryTimeMs": 1800000000000,
            "exitTimeMs": None,
        }
        with study_server.DATABASE_LOCK, study_server.database() as connection:
            study_server._upsert_exchange_position(
                connection,
                {**base, "positionId": "open-with-drawing"},
                "2026-08-28T12:00:00+08:00",
            )
            study_server._upsert_exchange_position(
                connection,
                {**base, "positionId": "open-without-annotation"},
                "2026-08-28T12:00:00+08:00",
            )
        study_server.save_position_drawing(
            {
                **sample_drawing(symbol="ETHUSDT"),
                "venue": "bitget",
                "positionId": "open-with-drawing",
            }
        )
        with study_server.DATABASE_LOCK, study_server.database() as connection:
            study_server._delete_unannotated_stale_open_positions(
                connection, "bitget", set()
            )
            remaining = {
                row["position_id"]: row["status"]
                for row in connection.execute(
                    "SELECT position_id, status FROM exchange_positions"
                ).fetchall()
            }
        self.assertIn("open-with-drawing", remaining)
        self.assertEqual(remaining["open-with-drawing"], "stale")
        self.assertNotIn("open-without-annotation", remaining)
        visible_ids = {
            item["positionId"] for item in study_server.list_position_review()
        }
        self.assertNotIn("open-with-drawing", visible_ids)

    def test_upsert_keeps_leverage_when_closed_history_omits_it(self):
        with study_server.DATABASE_LOCK, study_server.database() as connection:
            study_server._upsert_exchange_position(
                connection,
                {
                    "venue": "bitget",
                    "positionId": "pos-1",
                    "unifiedSymbol": "BTC/USDT:USDT",
                    "chartSymbol": "BTCUSDT",
                    "side": "long",
                    "status": "closed",
                    "entryPrice": 60000.0,
                    "exitPrice": 62000.0,
                    "contracts": 1.0,
                    "leverage": None,
                    "marginMode": "crossed",
                    "hedged": False,
                    "realizedPnl": 200.0,
                    "netPnl": 195.0,
                    "funding": -2.0,
                    "openFee": 1.5,
                    "closeFee": 1.5,
                    "entryTimeMs": 1700000000000,
                    "exitTimeMs": 1700010000000,
                },
                "2026-08-27T12:00:00+08:00",
            )
        positions = study_server.list_position_review()
        self.assertEqual(positions[0]["leverage"], 10.0)

    def test_migrate_copies_leverage_from_open_row(self):
        open_position = {
            "venue": "bitget",
            "positionId": "open:ETHUSDT:long:1800000000000",
            "unifiedSymbol": "ETH/USDT:USDT",
            "chartSymbol": "ETHUSDT",
            "side": "long",
            "status": "open",
            "entryPrice": 3000.0,
            "exitPrice": None,
            "contracts": 2.0,
            "leverage": 8.0,
            "marginMode": "crossed",
            "hedged": False,
            "realizedPnl": None,
            "netPnl": None,
            "funding": None,
            "openFee": 0.5,
            "closeFee": None,
            "entryTimeMs": 1800000000000,
            "exitTimeMs": None,
        }
        closed_position = {
            **open_position,
            "positionId": "eth-closed-1",
            "status": "closed",
            "exitPrice": 3100.0,
            "leverage": None,
            "realizedPnl": 200.0,
            "netPnl": 198.0,
            "closeFee": 0.5,
            "exitTimeMs": 1800010000000,
        }
        with study_server.DATABASE_LOCK, study_server.database() as connection:
            study_server._upsert_exchange_position(
                connection, open_position, "2026-08-27T12:00:00+08:00"
            )
        study_server.save_position_drawing(
            {
                **sample_drawing(symbol="ETHUSDT"),
                "venue": "bitget",
                "positionId": open_position["positionId"],
            }
        )
        with study_server.DATABASE_LOCK, study_server.database() as connection:
            study_server._migrate_open_annotations(connection, closed_position)
            study_server._upsert_exchange_position(
                connection, closed_position, "2026-08-27T12:00:00+08:00"
            )
        positions = {
            item["positionId"]: item for item in study_server.list_position_review()
        }
        self.assertEqual(positions["eth-closed-1"]["leverage"], 8.0)
        self.assertNotIn("open:ETHUSDT:long:1800000000000", positions)
        drawings = study_server.list_position_drawings(
            "bitget", "eth-closed-1", "ETHUSDT", "60"
        )
        self.assertEqual([item["id"] for item in drawings], ["drawing-1"])

    def test_migrate_preserves_annotations_when_closed_match_is_ambiguous(self):
        open_position = {
            "venue": "bitget",
            "positionId": "open:BTCUSDT:long:10000",
            "unifiedSymbol": "BTC/USDT:USDT",
            "chartSymbol": "BTCUSDT",
            "side": "long",
            "status": "open",
            "entryPrice": 100.0,
            "exitPrice": None,
            "contracts": 1.0,
            "leverage": 5.0,
            "marginMode": "crossed",
            "hedged": False,
            "realizedPnl": None,
            "netPnl": None,
            "funding": None,
            "openFee": 0.1,
            "closeFee": None,
            "entryTimeMs": 10_000,
            "exitTimeMs": None,
        }
        closed_positions = [
            {
                **open_position,
                "positionId": "closed-a",
                "status": "closed",
                "entryTimeMs": 9_500,
                "exitTimeMs": 20_000,
            },
            {
                **open_position,
                "positionId": "closed-b",
                "status": "closed",
                "entryTimeMs": 10_500,
                "exitTimeMs": 30_000,
            },
        ]
        with study_server.DATABASE_LOCK, study_server.database() as connection:
            study_server._upsert_exchange_position(
                connection, open_position, "2026-08-28T12:00:00+08:00"
            )
            connection.execute(
                """INSERT INTO position_notes (venue, position_id, note, updated_at)
                   VALUES (?, ?, ?, ?)""",
                ("bitget", open_position["positionId"], "保留我", "2026-08-28"),
            )
            migrated = study_server._migrate_open_annotations(
                connection, closed_positions[0], closed_positions
            )
            source_note = connection.execute(
                """SELECT note FROM position_notes
                   WHERE venue = ? AND position_id = ?""",
                ("bitget", open_position["positionId"]),
            ).fetchone()
            target_note = connection.execute(
                """SELECT note FROM position_notes
                   WHERE venue = ? AND position_id = ?""",
                ("bitget", closed_positions[0]["positionId"]),
            ).fetchone()
        self.assertFalse(migrated)
        self.assertEqual(source_note["note"], "保留我")
        self.assertIsNone(target_note)


class PositionFillTests(unittest.TestCase):
    def test_sweep_only_classifies_time_overlaps_for_long_history(self):
        import position_fill_assignment
        positions = [{"venue": "gate", "positionId": str(index), "chartSymbol": "BTCUSDT",
                      "side": "long", "status": "closed", "entryTimeMs": index * 10000,
                      "exitTimeMs": index * 10000 + 5000} for index in range(3000)]
        fills = [{"venue": "gate", "execId": str(index), "chartSymbol": "BTCUSDT", "side": "buy",
                  "tradeSide": "open", "timeMs": index * 10000 + 1000} for index in range(3000)]
        with mock.patch.object(position_fill_assignment, "classify_fill_role", wraps=position_fill_assignment.classify_fill_role) as classify:
            assigned = study_server.assign_fills_to_positions(positions, list(reversed(fills)))
        self.assertEqual(classify.call_count, len(fills))
        self.assertTrue(all(len(items) == 1 for items in assigned.values()))

    def test_assign_fills_open_reduce_close(self):
        positions = [
            {
                "positionId": "pos-a",
                "chartSymbol": "BTCUSDT",
                "side": "long",
                "status": "closed",
                "entryTimeMs": 1_000,
                "exitTimeMs": 5_000,
            }
        ]
        fills = [
            {
                "execId": "f-open",
                "chartSymbol": "BTCUSDT",
                "side": "buy",
                "tradeSide": "open",
                "timeMs": 1_000,
                "price": 100.0,
                "quantity": 1.0,
                "pnl": 0.0,
            },
            {
                "execId": "f-reduce",
                "chartSymbol": "BTCUSDT",
                "side": "sell",
                "tradeSide": "close",
                "timeMs": 3_000,
                "price": 110.0,
                "quantity": 0.4,
                "pnl": 4.0,
            },
            {
                "execId": "f-close",
                "chartSymbol": "BTCUSDT",
                "side": "sell",
                "tradeSide": "close",
                "timeMs": 5_000,
                "price": 120.0,
                "quantity": 0.6,
                "pnl": 12.0,
            },
        ]
        assigned = study_server.assign_fills_to_positions(positions, fills)
        self.assertEqual(
            [item["kind"] for item in assigned[(None, "pos-a")]],
            ["open", "reduce", "close"],
        )

    def test_assign_fills_aggregates_exchange_matches_by_order(self):
        positions = [
            {
                "positionId": "pos-a",
                "chartSymbol": "BTCUSDT",
                "side": "long",
                "status": "closed",
                "entryTimeMs": 1_000,
                "exitTimeMs": 5_000,
            }
        ]
        fills = [
            {
                "execId": "open-1",
                "orderId": "open-order",
                "chartSymbol": "BTCUSDT",
                "side": "buy",
                "tradeSide": "open",
                "timeMs": 1_000,
                "price": 100.0,
                "quantity": 0.4,
                "pnl": 0.0,
            },
            {
                "execId": "open-2",
                "orderId": "open-order",
                "chartSymbol": "BTCUSDT",
                "side": "buy",
                "tradeSide": "open",
                "timeMs": 1_001,
                "price": 110.0,
                "quantity": 0.6,
                "pnl": 0.0,
            },
            {
                "execId": "take-profit-1",
                "orderId": "take-profit-order",
                "chartSymbol": "BTCUSDT",
                "side": "sell",
                "tradeSide": "close",
                "timeMs": 3_000,
                "price": 120.0,
                "quantity": 0.2,
                "pnl": 4.0,
            },
            {
                "execId": "take-profit-2",
                "orderId": "take-profit-order",
                "chartSymbol": "BTCUSDT",
                "side": "sell",
                "tradeSide": "close",
                "timeMs": 3_001,
                "price": 121.0,
                "quantity": 0.3,
                "pnl": 6.0,
            },
            {
                "execId": "close-1",
                "orderId": "close-order",
                "chartSymbol": "BTCUSDT",
                "side": "sell",
                "tradeSide": "close",
                "timeMs": 5_000,
                "price": 130.0,
                "quantity": 0.5,
                "pnl": 15.0,
            },
        ]

        for row in [*positions, *fills]:
            row["venue"] = "bitget"
        samples = {}
        assigned = study_server.assign_fills_to_positions(positions, fills, calibration_samples=samples)[("bitget", "pos-a")]
        self.assertEqual(samples[("bitget", "pos-a")], [
            {"timeMs": fill["timeMs"], "price": fill["price"]} for fill in fills
        ])

        self.assertEqual([item["kind"] for item in assigned], ["open", "reduce", "close"])
        self.assertEqual([item["quantity"] for item in assigned], [1.0, 0.5, 0.5])
        self.assertAlmostEqual(assigned[0]["price"], 106.0)
        self.assertAlmostEqual(assigned[1]["price"], 120.6)
        self.assertEqual(assigned[1]["pnl"], 10.0)

    def test_assign_fills_uses_last_match_time_for_interleaved_close_orders(self):
        positions = [
            {
                "positionId": "pos-a",
                "chartSymbol": "BTCUSDT",
                "side": "long",
                "status": "closed",
                "entryTimeMs": 1_000,
                "exitTimeMs": 6_000,
            }
        ]
        fills = [
            {
                "execId": "open",
                "orderId": "open-order",
                "chartSymbol": "BTCUSDT",
                "side": "buy",
                "tradeSide": "open",
                "timeMs": 1_000,
                "price": 100.0,
                "quantity": 1.0,
                "pnl": 0.0,
            },
            {
                "execId": "close-a-1",
                "orderId": "close-order-a",
                "chartSymbol": "BTCUSDT",
                "side": "sell",
                "tradeSide": "close",
                "timeMs": 3_000,
                "price": 110.0,
                "quantity": 0.2,
                "pnl": 2.0,
            },
            {
                "execId": "close-b",
                "orderId": "close-order-b",
                "chartSymbol": "BTCUSDT",
                "side": "sell",
                "tradeSide": "close",
                "timeMs": 5_000,
                "price": 115.0,
                "quantity": 0.3,
                "pnl": 4.5,
            },
            {
                "execId": "close-a-2",
                "orderId": "close-order-a",
                "chartSymbol": "BTCUSDT",
                "side": "sell",
                "tradeSide": "close",
                "timeMs": 6_000,
                "price": 120.0,
                "quantity": 0.5,
                "pnl": 10.0,
            },
        ]
        assigned = study_server.assign_fills_to_positions(positions, fills)[(None, "pos-a")]
        kinds_by_exec = {item["execId"]: item["kind"] for item in assigned}
        self.assertEqual(kinds_by_exec["close-a-1"], "close")
        self.assertEqual(kinds_by_exec["close-b"], "reduce")
        self.assertEqual(
            [(item["execId"], item["timeMs"]) for item in assigned],
            [("open", 1_000), ("close-b", 5_000), ("close-a-1", 6_000)],
        )

    def test_assign_fills_does_not_cross_adjacent_positions(self):
        positions = [
            {
                "positionId": "first",
                "chartSymbol": "BTCUSDT",
                "side": "long",
                "status": "closed",
                "entryTimeMs": 1_000,
                "exitTimeMs": 5_000,
            },
            {
                "positionId": "second",
                "chartSymbol": "BTCUSDT",
                "side": "long",
                "status": "closed",
                "entryTimeMs": 6_000,
                "exitTimeMs": 9_000,
            },
        ]
        fills = [
            {
                "execId": "a-open",
                "chartSymbol": "BTCUSDT",
                "side": "buy",
                "tradeSide": "open",
                "timeMs": 1_100,
                "price": 100.0,
                "quantity": 1.0,
                "pnl": 0.0,
            },
            {
                "execId": "a-close",
                "chartSymbol": "BTCUSDT",
                "side": "sell",
                "tradeSide": "close",
                "timeMs": 5_000,
                "price": 120.0,
                "quantity": 1.0,
                "pnl": 20.0,
            },
            {
                "execId": "b-open",
                "chartSymbol": "BTCUSDT",
                "side": "buy",
                "tradeSide": "open",
                "timeMs": 6_100,
                "price": 130.0,
                "quantity": 1.0,
                "pnl": 0.0,
            },
            {
                "execId": "b-close",
                "chartSymbol": "BTCUSDT",
                "side": "sell",
                "tradeSide": "close",
                "timeMs": 8_800,
                "price": 140.0,
                "quantity": 1.0,
                "pnl": 10.0,
            },
        ]
        assigned = study_server.assign_fills_to_positions(positions, fills)
        self.assertEqual(
            [item["execId"] for item in assigned[(None, "first")]],
            ["a-open", "a-close"],
        )
        self.assertEqual(
            [item["kind"] for item in assigned[(None, "first")]], ["open", "close"]
        )
        self.assertEqual(
            [item["execId"] for item in assigned[(None, "second")]],
            ["b-open", "b-close"],
        )
        self.assertEqual([item["kind"] for item in assigned[(None, "second")]], ["open", "close"])

    def test_parse_uta_fill_from_bitget_sample(self):
        from bitget_position_provider import parse_uta_fill

        parsed = parse_uta_fill(
            {
                "execId": "1",
                "execPnl": "12.50000000",
                "orderId": "1",
                "symbol": "BTCUSDT",
                "category": "USDT-FUTURES",
                "side": "sell",
                "orderType": "limit",
                "tradeSide": "close",
                "execPrice": "27000.50",
                "execQty": "0.01",
                "execValue": "270.005",
                "feeDetail": [{"feeCoin": "USDT", "fee": "0.108002"}],
                "createdTime": "1697685948870",
            }
        )
        self.assertEqual(parsed["execId"], "1")
        self.assertEqual(parsed["orderId"], "1")
        self.assertEqual(parsed["chartSymbol"], "BTCUSDT")
        self.assertEqual(parsed["side"], "sell")
        self.assertEqual(parsed["tradeSide"], "close")
        self.assertEqual(parsed["price"], 27000.50)
        self.assertEqual(parsed["quantity"], 0.01)
        self.assertEqual(parsed["pnl"], 12.5)
        self.assertEqual(parsed["fee"], 0.108002)
        self.assertEqual(parsed["timeMs"], 1697685948870)
        self.assertIsNone(
            parse_uta_fill(
                {
                    "execId": "spot-1",
                    "symbol": "BTCUSDT",
                    "category": "SPOT",
                    "side": "buy",
                    "tradeSide": "open",
                    "execPrice": "27000.50",
                    "execQty": "0.01",
                    "createdTime": "1697685948870",
                }
            )
        )


class BitlangReviewStorageTests(TemporaryWorkspaceDatabase):
    SAMPLE_TRADE_ID = "a" * 64

    def test_notes_tags_map_and_delete_cascade(self):
        saved = study_server.save_bitlang_note(
            {"tradeId": self.SAMPLE_TRADE_ID, "note": "入场看突破"}
        )
        self.assertTrue(saved["ok"])
        tag1 = study_server.create_bitlang_tag("突破追单")
        tag2 = study_server.create_bitlang_tag("持单过久")
        study_server.save_bitlang_tag_map(
            {
                "tradeId": self.SAMPLE_TRADE_ID,
                "tagIds": [tag1["id"], tag2["id"]],
            }
        )

        state = study_server.get_bitlang_review_state()
        self.assertEqual(state["notes"][self.SAMPLE_TRADE_ID], "入场看突破")
        self.assertEqual(
            set(state["tagMap"][self.SAMPLE_TRADE_ID]),
            {tag1["id"], tag2["id"]},
        )
        self.assertEqual({tag["name"] for tag in state["tags"]}, {"突破追单", "持单过久"})

        study_server.delete_bitlang_tag(tag1["id"])
        after_delete = study_server.get_bitlang_review_state()
        self.assertEqual(after_delete["tagMap"][self.SAMPLE_TRADE_ID], [tag2["id"]])
        self.assertEqual([tag["name"] for tag in after_delete["tags"]], ["持单过久"])

        study_server.save_bitlang_note({"tradeId": self.SAMPLE_TRADE_ID, "note": "  "})
        cleared = study_server.get_bitlang_review_state()
        self.assertNotIn(self.SAMPLE_TRADE_ID, cleared["notes"])

    def test_invalid_trade_id_rejected(self):
        with self.assertRaises(ValueError):
            study_server.save_bitlang_note({"tradeId": "not-a-hash", "note": "x"})

    def test_drawings_persist_per_trade_across_timeframes(self):
        other_trade_id = "b" * 64
        first = {
            **sample_drawing(),
            "tradeId": self.SAMPLE_TRADE_ID,
        }
        saved = study_server.save_bitlang_drawing(first)
        self.assertEqual(saved["interval"], "60")
        self.assertEqual(
            study_server.list_bitlang_drawings(
                self.SAMPLE_TRADE_ID, "BTCUSDT", "15"
            ),
            [saved],
        )
        self.assertEqual(
            study_server.list_bitlang_drawings(other_trade_id, "BTCUSDT", "60"),
            [],
        )

        second = {
            **sample_drawing(
                id="drawing-2",
                interval="15",
                toolType="HorizontalLine",
                points=[{"timestamp": 1700000000000, "price": 60500.0}],
            ),
            "tradeId": self.SAMPLE_TRADE_ID,
        }
        replaced = study_server.replace_bitlang_drawings(
            {
                "tradeId": self.SAMPLE_TRADE_ID,
                "symbol": "BTCUSDT",
                "interval": "15",
                "drawings": [saved, second],
            }
        )
        self.assertEqual(
            {(item["id"], item["interval"]) for item in replaced},
            {("drawing-1", "60"), ("drawing-2", "15")},
        )

        study_server.delete_bitlang_drawings(
            {
                "id": ["drawing-1"],
                "tradeId": [self.SAMPLE_TRADE_ID],
                "symbol": ["BTCUSDT"],
                "interval": ["15"],
            }
        )
        remaining = study_server.list_bitlang_drawings(
            self.SAMPLE_TRADE_ID, "BTCUSDT", "60"
        )
        self.assertEqual([item["id"] for item in remaining], ["drawing-2"])

        study_server.delete_bitlang_drawings(
            {
                "tradeId": [self.SAMPLE_TRADE_ID],
                "symbol": ["BTCUSDT"],
                "interval": ["60"],
            }
        )
        self.assertEqual(
            study_server.list_bitlang_drawings(
                self.SAMPLE_TRADE_ID, "BTCUSDT", "60"
            ),
            [],
        )

    def test_drawing_invalid_trade_id_rejected(self):
        with self.assertRaises(ValueError):
            study_server.save_bitlang_drawing(
                {**sample_drawing(), "tradeId": "not-a-hash"}
            )

    def test_bitlang_tables_are_isolated_from_position_review(self):
        study_server.create_bitlang_tag("浪浪标签")
        study_server.create_position_tag("仓位标签")
        bitlang_state = study_server.get_bitlang_review_state()
        position_tags = study_server.list_position_tags()
        self.assertEqual([tag["name"] for tag in bitlang_state["tags"]], ["浪浪标签"])
        self.assertEqual([tag["name"] for tag in position_tags], ["仓位标签"])

        study_server.save_bitlang_drawing(
            {**sample_drawing(), "tradeId": self.SAMPLE_TRADE_ID}
        )
        with study_server.DATABASE_LOCK, study_server.database() as connection:
            self.assertEqual(
                connection.execute(
                    "SELECT COUNT(*) AS n FROM bitlang_trade_drawings"
                ).fetchone()["n"],
                1,
            )
            self.assertEqual(
                connection.execute(
                    "SELECT COUNT(*) AS n FROM position_drawings"
                ).fetchone()["n"],
                0,
            )
            self.assertEqual(
                connection.execute(
                    "SELECT COUNT(*) AS n FROM chart_drawings"
                ).fetchone()["n"],
                0,
            )


class VenueIsolationTests(unittest.TestCase):
    def test_exness_rebuilds_signed_get_once_on_timeout_and_stops_on_rate_limit(self):
        import requests
        from exness_market_provider import DEFAULT_GATEWAY, ExnessMarketDataProvider

        credentials = {"apiKey": "fixture-key", "secret": "01" * 32}
        path = "/v1/market-data/accounts/1/candles"
        response = mock.MagicMock(status_code=200)
        response.__enter__.return_value = response
        response.iter_content.return_value = [b'{"candles":[]}']
        provider = ExnessMarketDataProvider()

        with mock.patch.object(provider.opener.session, "get", side_effect=[requests.Timeout(), response]) as get, \
                mock.patch("exness_market_provider.time.sleep"), \
                mock.patch("exness_market_provider.time.time", side_effect=[1_700_000_000, 1_700_000_001]):
            self.assertEqual(provider._signed_get(DEFAULT_GATEWAY, path, credentials), {"candles": []})
        self.assertEqual(get.call_count, 2)
        first, second = (call.kwargs["headers"] for call in get.call_args_list)
        self.assertNotEqual(first["EXN-TIMESTAMP"], second["EXN-TIMESTAMP"])
        self.assertNotEqual(first["EXN-SIGN"], second["EXN-SIGN"])

        with mock.patch.object(provider.opener.session, "get", side_effect=requests.Timeout("fixture-key")) as get, \
                mock.patch("exness_market_provider.time.sleep"):
            with self.assertRaisesRegex(RuntimeError, "^Exness行情请求超时，请稍后重试$"):
                provider._signed_get(DEFAULT_GATEWAY, path, credentials)
        self.assertEqual(get.call_count, 2)

        response.status_code = 429
        response.headers = {"Retry-After": "5"}
        with mock.patch.object(provider.opener.session, "get", return_value=response) as get, \
                mock.patch("exness_market_provider.time.sleep"):
            with self.assertRaisesRegex(RuntimeError, "Exness请求频率受限"):
                provider._signed_get(DEFAULT_GATEWAY, path, credentials)
        self.assertEqual(get.call_count, 1)

    def test_gate_cfd_signed_get_and_history_pagination(self):
        import hashlib
        import hmac
        import json
        from gate_cfd_position_provider import GateCfdPositionProvider, history_start_ms
        provider = GateCfdPositionProvider({"apiKey": "fixture-key", "secret": "fixture-secret"})
        response = mock.MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps({"data": {"equity": "123.45"}}).encode()
        with mock.patch("gate_cfd_position_provider.urlopen", return_value=response) as opened, mock.patch("gate_cfd_position_provider.time.time", return_value=1700000000):
            self.assertEqual(provider.fetch_balance()["total"], 123.45)
        request = opened.call_args.args[0]
        self.assertEqual(request.get_method(), "GET")
        self.assertEqual(request.full_url, "https://api.gateio.ws/api/v4/tradfi/users/assets")
        message = "\n".join(("GET", "/api/v4/tradfi/users/assets", "", hashlib.sha512(b"").hexdigest(), "1700000000"))
        self.assertEqual(request.get_header("Sign"), hmac.new(b"fixture-secret", message.encode(), hashlib.sha512).hexdigest())
        row = {"position_id": 101, "symbol": "XAUUSD", "position_dir": "Short", "volume": "0.2",
               "price_open": "2000", "time_create": 1700000000, "time_close": 1700000060,
               "close_price": "1990", "realized_pnl": "17", "realized_pnl_detail": {"closed_pnl": "20", "fee": "-2", "swap": "-1"}}
        with mock.patch.object(provider, "_get", side_effect=[{"list": [row], "total_page": 2}, {"list": [{**row, "position_id": 102}], "total_page": 2}]) as get:
            positions = provider.fetch_closed_positions(1700010000000)
            self.assertEqual(len(positions), 2)
            self.assertEqual(positions[0]["netPnl"], 17)
            self.assertEqual(positions[0]["closeFee"], 2)
            self.assertEqual(positions[0]["entryTimeMs"], 1700000000000)
            self.assertEqual(get.call_args_list[1].args[1]["page"], 2)
            self.assertEqual(get.call_args_list[0].args[1]["begin_time"], history_start_ms(1700010000000) // 1000)
        with self.assertRaises(ValueError):
            provider._get("/tradfi/positions/101/close")

    def test_assign_fills_isolates_venues_with_same_position_id(self):
        positions = [
            {
                "venue": "bitget",
                "positionId": "pos-same",
                "chartSymbol": "BTCUSDT",
                "side": "long",
                "status": "closed",
                "entryTimeMs": 1_000,
                "exitTimeMs": 5_000,
            },
            {
                "venue": "gate",
                "positionId": "pos-same",
                "chartSymbol": "BTCUSDT",
                "side": "long",
                "status": "closed",
                "entryTimeMs": 1_000,
                "exitTimeMs": 5_000,
            },
        ]
        fills = [
            {
                "venue": "bitget",
                "execId": "fill-bitget",
                "orderId": "order-b",
                "chartSymbol": "BTCUSDT",
                "side": "buy",
                "tradeSide": "open",
                "timeMs": 1_000,
                "price": 100.0,
                "quantity": 1.0,
                "pnl": 0.0,
            },
            {
                "venue": "gate",
                "execId": "fill-gate",
                "orderId": "order-g",
                "chartSymbol": "BTCUSDT",
                "side": "buy",
                "tradeSide": "open",
                "timeMs": 1_000,
                "price": 100.0,
                "quantity": 2.0,
                "pnl": 0.0,
            },
        ]
        assigned = study_server.assign_fills_to_positions(positions, fills)
        bitget_fills = assigned[("bitget", "pos-same")]
        gate_fills = assigned[("gate", "pos-same")]
        self.assertEqual(len(bitget_fills), 1)
        self.assertEqual(bitget_fills[0]["execId"], "fill-bitget")
        self.assertEqual(len(gate_fills), 1)
        self.assertEqual(gate_fills[0]["execId"], "fill-gate")

    def test_parse_gate_margin_mode_prefers_explicit_field(self):
        from gate_position_provider import parse_gate_margin_mode

        # Explicit cross even if leverage > 0
        mode = parse_gate_margin_mode({"leverage": 10}, {"margin_mode": "cross"})
        self.assertEqual(mode, "cross")

        # Explicit isolated
        mode = parse_gate_margin_mode({"leverage": 0}, {"margin_mode": "isolated"})
        self.assertEqual(mode, "isolated")

        # Inferred from leverage when explicit field missing
        mode = parse_gate_margin_mode({"leverage": 10}, {})
        self.assertEqual(mode, "isolated")

        mode = parse_gate_margin_mode({"leverage": 0}, {})
        self.assertEqual(mode, "cross")

    def test_short_and_multiplier_usdt_perpetual_symbols_are_accepted(self):
        from market_data_provider import CcxtBybitMarketDataProvider
        import drawing_store

        cases = [
            ("OPUSDT", "OP/USDT:USDT"),
            ("WUSDT", "W/USDT:USDT"),
            ("IDUSDT", "ID/USDT:USDT"),
            ("ARUSDT", "AR/USDT:USDT"),
            ("1000PEPEUSDT", "1000PEPE/USDT:USDT"),
            ("10000SATSUSDT", "10000SATS/USDT:USDT"),
            ("SHIB1000USDT", "SHIB1000/USDT:USDT"),
        ]
        trade_id = "a" * 64
        for symbol, expected_ccxt in cases:
            self.assertEqual(
                CcxtBybitMarketDataProvider.to_ccxt_symbol(symbol),
                expected_ccxt,
            )
            cleaned_id, cleaned_symbol, cleaned_interval = drawing_store.validate_bitlang_drawing_scope(
                trade_id, symbol, "15"
            )
            self.assertEqual(cleaned_id, trade_id)
            self.assertEqual(cleaned_symbol, symbol)
            self.assertEqual(cleaned_interval, "15")

        from bitget_position_provider import BitgetUtaPositionProvider, parse_uta_fill

        provider = BitgetUtaPositionProvider.__new__(BitgetUtaPositionProvider)
        for symbol, ccxt_sym in cases:
            parsed_pos = provider._parse_position(
                {
                    "id": f"pos-{symbol}",
                    "symbol": ccxt_sym,
                    "side": "long",
                    "timestamp": 1_700_000_000_000,
                },
                "open",
            )
            self.assertIsNotNone(parsed_pos, f"Bitget _parse_position dropped {symbol}")
            self.assertEqual(parsed_pos["chartSymbol"], symbol)
            parsed_fill = parse_uta_fill(
                {
                    "category": "USDT-FUTURES",
                    "symbol": symbol,
                    "execId": f"exec-{symbol}",
                    "createdTime": "1700000000000",
                    "side": "buy",
                }
            )
            self.assertIsNotNone(parsed_fill, f"Bitget parse_uta_fill dropped {symbol}")
            self.assertEqual(parsed_fill["chartSymbol"], symbol)


if __name__ == "__main__":
    unittest.main()

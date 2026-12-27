"""Venue-specific candle storage, position-review candle routing, and read-only cache audit."""

from __future__ import annotations

import math
import re
import threading
import time
from datetime import datetime

from bitget_position_provider import (
    BITGET_CANDLE_MAX_RANGE_MS,
    BitgetUtaPositionProvider,
)
from exness_market_provider import native_symbol
from gate_cfd_provider import validate_cfd_position_scope
from gate_position_provider import GateUsdtPositionProvider
from market_cache import (
    INTERVAL_MILLISECONDS,
    closed_candle_time_gaps,
    market_cache_coverage_ranges,
    market_range_chunks,
    merge_touching_ranges,
    missing_from_cached_rows,
    trade_candle_window,
)
from market_candle_store import (
    FETCH_FAILURE_COOLDOWN_SECONDS,
    MARKET_FETCH_LOCKS_GUARD,
    VALID_INTERVALS,
    remember_repaired_ranges,
    unrepaired_ranges,
)
from position_review_store import POSITION_REVIEW_VENUES


POSITION_REVIEW_BYBIT_CANDLE_SYMBOLS = frozenset({"BTCUSDT", "ETHUSDT"})
CACHE_AUDIT_MAX_RANGES = 1000
CACHE_AUDIT_MAX_CANDLES_PER_RANGE = 20000
EXNESS_REFERENCE_SYMBOLS = {
    "USTEC": "NAS100",
    "NAS100": "NAS100",
    "US500": "US500",
    "JP225": "JPN225",
}

VENUE_MARKET_FETCH_LOCKS = {}
VENUE_MARKET_FETCH_FAILURES = {}
VENUE_POSITION_PROVIDERS = {}
VENUE_POSITION_PROVIDERS_LOCK = threading.Lock()


def resolve_position_candle_venue(symbol, preferred_venue=None, *, market_data_provider):
    # 仓位复盘：BTCUSDT / ETHUSDT 固定走 Bybit；其余走该仓位所属交易所。
    # 未带 venue 时仍按 Bybit 目录决定，避免把主流合约误送到本所。
    compact = str(symbol or "").strip().upper()
    preferred = str(preferred_venue or "").strip().lower()
    if preferred in {"gate-cfd", "bybit"}:
        return preferred
    if compact in POSITION_REVIEW_BYBIT_CANDLE_SYMBOLS:
        return "bybit"
    if preferred in POSITION_REVIEW_VENUES:
        return preferred
    presence = market_data_provider.usdt_perpetual_presence(compact)
    if presence == "absent":
        return "bitget"
    return "bybit"


def venue_market_fetch_lock(venue, symbol, interval):
    key = (venue, symbol, interval)
    with MARKET_FETCH_LOCKS_GUARD:
        return VENUE_MARKET_FETCH_LOCKS.setdefault(key, threading.Lock())


def missing_venue_cached_ranges(read_database, venue, symbol, interval, start_timestamp, end_timestamp):
    with read_database() as connection:
        rows = connection.execute(
            """SELECT start_timestamp, end_timestamp
               FROM venue_market_cache_ranges
               WHERE venue = ? AND symbol = ? AND interval = ?
                 AND end_timestamp >= ? AND start_timestamp <= ?
               ORDER BY start_timestamp ASC""",
            (venue, symbol, interval, start_timestamp, end_timestamp),
        ).fetchall()
    return missing_from_cached_rows(rows, start_timestamp, end_timestamp)


def merge_venue_market_cache_range(
    connection,
    venue,
    symbol,
    interval,
    start_timestamp,
    end_timestamp,
    fetched_at,
):
    merged_start = start_timestamp
    merged_end = end_timestamp
    while True:
        overlapping_ranges = connection.execute(
            """SELECT start_timestamp, end_timestamp
               FROM venue_market_cache_ranges
               WHERE venue = ? AND symbol = ? AND interval = ?
                 AND end_timestamp >= ? AND start_timestamp <= ?""",
            (venue, symbol, interval, merged_start - 1, merged_end + 1),
        ).fetchall()
        expanded_start = min(
            [merged_start]
            + [int(row["start_timestamp"]) for row in overlapping_ranges]
        )
        expanded_end = max(
            [merged_end]
            + [int(row["end_timestamp"]) for row in overlapping_ranges]
        )
        if expanded_start == merged_start and expanded_end == merged_end:
            break
        merged_start = expanded_start
        merged_end = expanded_end
    connection.execute(
        """DELETE FROM venue_market_cache_ranges
           WHERE venue = ? AND symbol = ? AND interval = ?
             AND end_timestamp >= ? AND start_timestamp <= ?""",
        (venue, symbol, interval, merged_start - 1, merged_end + 1),
    )
    connection.execute(
        """INSERT INTO venue_market_cache_ranges
           (venue, symbol, interval, start_timestamp, end_timestamp, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?)""",
        (venue, symbol, interval, merged_start, merged_end, fetched_at),
    )


def save_venue_candles(database, database_lock, venue, symbol, interval, start_timestamp, end_timestamp, candles):
    fetched_at = datetime.now().astimezone().isoformat()
    coverage_ranges = market_cache_coverage_ranges(
        interval,
        start_timestamp,
        end_timestamp,
        candles,
    )
    with database_lock, database() as connection:
        connection.executemany(
            """INSERT INTO venue_market_candles
               (venue, symbol, interval, timestamp, open, high, low, close, volume)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(venue, symbol, interval, timestamp) DO UPDATE SET
                 open = excluded.open, high = excluded.high, low = excluded.low,
                 close = excluded.close, volume = excluded.volume""",
            [(venue, *candle) for candle in candles],
        )
        for range_start, range_end in coverage_ranges:
            merge_venue_market_cache_range(
                connection,
                venue,
                symbol,
                interval,
                range_start,
                range_end,
                fetched_at,
            )


def list_venue_candles(read_database, venue, symbol, interval, start_timestamp, end_timestamp):
    with read_database() as connection:
        rows = connection.execute(
            """SELECT timestamp, open, high, low, close, volume
               FROM venue_market_candles
               WHERE venue = ? AND symbol = ? AND interval = ?
                 AND timestamp BETWEEN ? AND ?
               ORDER BY timestamp ASC""",
            (venue, symbol, interval, start_timestamp, end_timestamp),
        ).fetchall()
    return [
        {
            "timestamp": row[0],
            "open": row[1],
            "high": row[2],
            "low": row[3],
            "close": row[4],
            "volume": row[5],
        }
        for row in rows
    ]


def invalidate_venue_provider(venue):
    with VENUE_POSITION_PROVIDERS_LOCK:
        VENUE_POSITION_PROVIDERS.pop(venue, None)


def venue_position_provider(venue, *, load_gate_credentials_fn, load_bitget_credentials_fn):
    if venue not in POSITION_REVIEW_VENUES:
        venue = "bitget"
    with VENUE_POSITION_PROVIDERS_LOCK:
        cached = VENUE_POSITION_PROVIDERS.get(venue)
        if cached is not None:
            return cached
        if venue == "gate":
            credentials = load_gate_credentials_fn()
            provider = GateUsdtPositionProvider(
                credentials["apiKey"],
                credentials["secret"],
            )
        else:
            credentials = load_bitget_credentials_fn()
            provider = BitgetUtaPositionProvider(
                credentials["apiKey"],
                credentials["secret"],
                credentials["password"],
            )
        VENUE_POSITION_PROVIDERS[venue] = provider
        return provider


def warm_up_venue_market_providers(
    *,
    gate_configured,
    bitget_configured,
    venue_position_provider_fn,
):
    if gate_configured():
        try:
            venue_position_provider_fn("gate").warm_up_markets()
            print("[market] CCXT Gate 市场信息预热完成", flush=True)
        except (ValueError, RuntimeError) as error:
            print(f"[market] Gate 市场信息预热失败：{error}", flush=True)
    if bitget_configured():
        try:
            venue_position_provider_fn("bitget").warm_up_markets()
            print("[market] CCXT Bitget 市场信息预热完成", flush=True)
        except (ValueError, RuntimeError) as error:
            print(f"[market] Bitget 市场信息预热失败：{error}", flush=True)


def load_venue_candle_range(
    venue,
    symbol,
    interval,
    start_timestamp,
    end_timestamp,
    *,
    database,
    read_database,
    database_lock,
    provider_factory,
):
    if venue not in POSITION_REVIEW_VENUES:
        venue = "bitget"
    fetch_key = (venue, symbol, interval)
    missing_ranges = missing_venue_cached_ranges(
        read_database, venue, symbol, interval, start_timestamp, end_timestamp
    )
    candles = list_venue_candles(
        read_database, venue, symbol, interval, start_timestamp, end_timestamp
    )
    defects = closed_candle_time_gaps(
        interval, start_timestamp, end_timestamp, candles
    )
    warning = ""
    source = "sqlite"
    if missing_ranges or defects:
        with venue_market_fetch_lock(venue, symbol, interval):
            missing_ranges = missing_venue_cached_ranges(
                read_database, venue, symbol, interval, start_timestamp, end_timestamp
            )
            candles = list_venue_candles(
                read_database, venue, symbol, interval, start_timestamp, end_timestamp
            )
            defects = closed_candle_time_gaps(
                interval, start_timestamp, end_timestamp, candles
            )
            repair_ranges = unrepaired_ranges(
                f"{venue}:{symbol}", interval, defects
            )
            fetch_ranges = merge_touching_ranges(missing_ranges + repair_ranges)
            if fetch_ranges:
                failed_at, failed_message = VENUE_MARKET_FETCH_FAILURES.get(
                    fetch_key, (0, "")
                )
                if failed_message and time.monotonic() - failed_at < FETCH_FAILURE_COOLDOWN_SECONDS:
                    warning = f"{failed_message}（稍后再试，避免重复等待）"
                else:
                    try:
                        provider = provider_factory(venue)
                        interval_milliseconds = INTERVAL_MILLISECONDS[interval]
                        if venue == "gate":
                            chunk_limit = 1000
                        else:
                            max_bars = max(
                                1,
                                BITGET_CANDLE_MAX_RANGE_MS // interval_milliseconds,
                            )
                            chunk_limit = min(200, max_bars)
                        for missing_start, missing_end in fetch_ranges:
                            for chunk_start, chunk_end in market_range_chunks(
                                interval, missing_start, missing_end, limit=chunk_limit
                            ):
                                fetched = provider.fetch_candles(
                                    symbol,
                                    interval,
                                    interval_milliseconds,
                                    chunk_start,
                                    chunk_end,
                                )
                                save_venue_candles(
                                    database,
                                    database_lock,
                                    venue,
                                    symbol,
                                    interval,
                                    chunk_start,
                                    chunk_end,
                                    fetched,
                                )
                        remember_repaired_ranges(
                            f"{venue}:{symbol}", interval, repair_ranges
                        )
                        VENUE_MARKET_FETCH_FAILURES.pop(fetch_key, None)
                        source = venue
                    except (ValueError, RuntimeError) as error:
                        VENUE_MARKET_FETCH_FAILURES[fetch_key] = (
                            time.monotonic(),
                            str(error),
                        )
                        warning = str(error)
    candles = list_venue_candles(
        read_database, venue, symbol, interval, start_timestamp, end_timestamp
    )
    if closed_candle_time_gaps(interval, start_timestamp, end_timestamp, candles):
        warning = warning or "K 线时间范围仍有缺口，请稍后重试"
    return candles, source, warning


def exness_native_symbol(read_database, symbol):
    with read_database() as connection:
        row = connection.execute(
            "SELECT unified_symbol FROM exchange_positions WHERE venue='exness' AND chart_symbol=? LIMIT 1",
            (symbol,),
        ).fetchone()
        if not row:
            raise ValueError("请先同步该Exness品种的交易记录")
    return native_symbol(row["unified_symbol"])


def exness_reference_symbol(symbol):
    normalized = symbol.upper()
    return EXNESS_REFERENCE_SYMBOLS.get(normalized) or EXNESS_REFERENCE_SYMBOLS.get(
        normalized[:-1] if normalized.endswith("M") else ""
    )


def exness_reference_batch(batch, symbol):
    hint = f"Exness {symbol} 使用 Gate CFD 参考行情；报价、点差和交易时段可能不同，成交标记与盈亏仍来自 Exness"
    return {
        **batch,
        "candleVenue": "gate-cfd:exness-reference",
        "volumeAvailable": False,
        "warning": "；".join(filter(None, [hint, batch.get("warning")])),
    }


def load_position_review_edge_candles(
    symbol,
    interval,
    preferred_venue,
    *,
    before=None,
    after=None,
    limit=500,
    retry=False,
    read_database,
    get_offline_mode,
    cfd_replay,
    exness_replay,
):
    if preferred_venue == "exness":
        actual_symbol = exness_native_symbol(read_database, symbol)
        reference_symbol = exness_reference_symbol(actual_symbol)
        edge = dict(
            before=before,
            after=after,
            limit=limit,
            offline=get_offline_mode(),
        )
        if reference_symbol:
            return exness_reference_batch(
                cfd_replay.load(reference_symbol, interval, **edge, position_symbol=True),
                actual_symbol,
            )
        return exness_replay.load_edge(actual_symbol, interval, retry=retry, **edge)
    if preferred_venue == "gate-cfd":
        validate_cfd_position_scope(symbol, interval)
        with read_database() as connection:
            if not connection.execute(
                "SELECT 1 FROM exchange_positions WHERE venue=? AND chart_symbol=? LIMIT 1",
                (preferred_venue, symbol),
            ).fetchone():
                raise ValueError("请先同步或导入该品种的仓位")
        batch = cfd_replay.load(
            symbol,
            interval,
            before=before,
            after=after,
            limit=limit,
            offline=get_offline_mode(),
            position_symbol=True,
        )
        return {**batch, "candleVenue": "gate-cfd"}
    raise ValueError("不支持该交易所的边界行情延展")


def load_position_review_candles(
    symbol,
    interval,
    entry_timestamp,
    exit_timestamp,
    preferred_venue=None,
    *,
    retry=False,
    read_database,
    get_offline_mode,
    market_data_provider,
    cfd_replay,
    exness_replay,
    load_candle_range_fn,
    load_venue_candle_range_fn,
):
    preferred_venue = str(preferred_venue or "").strip().lower()
    if preferred_venue == "exness":
        actual_symbol = exness_native_symbol(read_database, symbol)
        if interval not in VALID_INTERVALS or entry_timestamp < 1_230_768_000_000:
            raise ValueError("Exness K线周期或开仓时间无效")
        now_timestamp = int(time.time() * 1000)
        exit_timestamp = min(exit_timestamp or now_timestamp, now_timestamp)
        if exit_timestamp < entry_timestamp:
            raise ValueError("Exness平仓时间无效")
        start, end, truncated = trade_candle_window(entry_timestamp, exit_timestamp, interval, now_timestamp)
        reference_symbol = exness_reference_symbol(actual_symbol)
        batch = (
            exness_reference_batch(
                cfd_replay.load_position_window(
                    reference_symbol, interval, start, end, offline=get_offline_mode()
                ),
                actual_symbol,
            )
            if reference_symbol
            else exness_replay.load_window(
                actual_symbol, interval, start, end, offline=get_offline_mode(), retry=retry
            )
        )
        return {
            **batch,
            "truncated": truncated,
            "entry": entry_timestamp,
            "exit": exit_timestamp,
        }
    is_cfd = preferred_venue == "gate-cfd"
    if is_cfd:
        validate_cfd_position_scope(symbol, interval)
        with read_database() as connection:
            if not connection.execute(
                "SELECT 1 FROM exchange_positions WHERE venue=? AND chart_symbol=? LIMIT 1",
                (preferred_venue, symbol),
            ).fetchone():
                raise ValueError("请先同步或导入该品种的仓位")
    elif not isinstance(symbol, str) or not re.fullmatch(r"[A-Z0-9]{3,20}USDT", symbol):
        raise ValueError("仓位交易对无法映射为 USDT 永续合约")
    if interval not in VALID_INTERVALS:
        raise ValueError("不支持该 K 线周期")
    now_timestamp = int(time.time() * 1000)
    if entry_timestamp < 1_230_768_000_000:
        raise ValueError("仓位开仓时间无效")
    if exit_timestamp is None or exit_timestamp <= 0:
        exit_timestamp = now_timestamp
    if exit_timestamp < entry_timestamp:
        raise ValueError("仓位平仓时间无效")
    exit_timestamp = min(exit_timestamp, now_timestamp)
    start_timestamp, end_timestamp, truncated = trade_candle_window(
        entry_timestamp, exit_timestamp, interval, now_timestamp
    )
    if is_cfd:
        return {
            **cfd_replay.load_position_window(
                symbol, interval, start_timestamp, end_timestamp, offline=get_offline_mode()
            ),
            "candleVenue": "gate-cfd",
            "truncated": truncated,
            "entry": entry_timestamp,
            "exit": exit_timestamp,
        }
    candle_venue = resolve_position_candle_venue(
        symbol, preferred_venue, market_data_provider=market_data_provider
    )
    print(
        f"[market] position-review {symbol} {interval} venue={candle_venue}",
        flush=True,
    )
    if candle_venue == "bybit":
        candles, source, warning = load_candle_range_fn(
            symbol, interval, start_timestamp, end_timestamp
        )
        return {
            "candles": candles,
            "source": source,
            "candleVenue": "bybit",
            "warning": warning,
            "truncated": truncated,
            "entry": entry_timestamp,
            "exit": exit_timestamp,
        }
    candles, source, warning = load_venue_candle_range_fn(
        candle_venue, symbol, interval, start_timestamp, end_timestamp
    )
    if warning and not candles:
        presence = market_data_provider.usdt_perpetual_presence(symbol)
        if presence == "present":
            bybit_candles, bybit_source, bybit_warning = load_candle_range_fn(
                symbol, interval, start_timestamp, end_timestamp
            )
            if bybit_candles:
                fallback_warning = f"本所 {candle_venue} K 线不可用，已回退 Bybit"
                if warning:
                    fallback_warning = f"{fallback_warning}（{warning}）"
                if bybit_warning:
                    fallback_warning = f"{fallback_warning}；{bybit_warning}"
                print(
                    f"[market] position-review {symbol} {interval} venue=bybit fallback",
                    flush=True,
                )
                return {
                    "candles": bybit_candles,
                    "source": bybit_source,
                    "candleVenue": "bybit",
                    "warning": fallback_warning,
                    "truncated": truncated,
                    "entry": entry_timestamp,
                    "exit": exit_timestamp,
                }
    return {
        "candles": candles,
        "source": source,
        "candleVenue": candle_venue,
        "warning": warning,
        "truncated": truncated,
        "entry": entry_timestamp,
        "exit": exit_timestamp,
    }


def audit_venue_market_cache(read_database, sample_limit=200):
    inconsistent = []
    consistent_count = 0
    inconsistent_total = 0
    with read_database() as connection:
        range_count = int(
            connection.execute(
                "SELECT COUNT(*) FROM venue_market_cache_ranges"
            ).fetchone()[0]
        )
        ranges = connection.execute(
            """SELECT venue, symbol, interval, start_timestamp, end_timestamp, fetched_at
               FROM venue_market_cache_ranges
               ORDER BY fetched_at DESC, venue, symbol, interval, start_timestamp
               LIMIT ?""",
            (CACHE_AUDIT_MAX_RANGES,),
        ).fetchall()
        audited_range_count = len(ranges)
        for row in ranges:
            venue = row["venue"]
            symbol = row["symbol"]
            interval = row["interval"]
            start_timestamp = int(row["start_timestamp"])
            end_timestamp = int(row["end_timestamp"])
            interval_ms = INTERVAL_MILLISECONDS.get(interval)
            issues = []
            if end_timestamp < start_timestamp:
                issues.append("invalid_range")
                timestamps = []
            elif not interval_ms:
                issues.append("unknown_interval")
                timestamps = []
            else:
                expected_candle_count = math.ceil(
                    (end_timestamp - start_timestamp + 1) / interval_ms
                )
                if expected_candle_count > CACHE_AUDIT_MAX_CANDLES_PER_RANGE:
                    issues.append("range_scan_limit_exceeded")
                    timestamps = []
                else:
                    candle_rows = connection.execute(
                        """SELECT timestamp FROM venue_market_candles
                           WHERE venue = ? AND symbol = ? AND interval = ?
                             AND timestamp BETWEEN ? AND ?
                           ORDER BY timestamp ASC
                           LIMIT ?""",
                        (
                            venue,
                            symbol,
                            interval,
                            start_timestamp,
                            end_timestamp,
                            CACHE_AUDIT_MAX_CANDLES_PER_RANGE,
                        ),
                    ).fetchall()
                    timestamps = [int(item["timestamp"]) for item in candle_rows]
                    if not timestamps:
                        issues.append("range_empty")
                    else:
                        if timestamps[0] > start_timestamp:
                            issues.append("starts_late")
                        if timestamps[-1] + interval_ms - 1 < end_timestamp:
                            issues.append("ends_early")
                        gap_count = 0
                        for index in range(1, len(timestamps)):
                            if timestamps[index] - timestamps[index - 1] > interval_ms:
                                gap_count += 1
                        if gap_count:
                            issues.append(f"internal_gaps:{gap_count}")
            if issues:
                inconsistent_total += 1
                if len(inconsistent) < sample_limit:
                    inconsistent.append(
                        {
                            "venue": venue,
                            "symbol": symbol,
                            "interval": interval,
                            "startTimestamp": start_timestamp,
                            "endTimestamp": end_timestamp,
                            "candleCount": len(timestamps),
                            "issues": issues,
                            "fetchedAt": row["fetched_at"],
                        }
                    )
            else:
                consistent_count += 1
    return {
        "readOnly": True,
        "repaired": False,
        "rangeCount": range_count,
        "auditedRangeCount": audited_range_count,
        "scanTruncated": audited_range_count < range_count,
        "consistentCount": consistent_count,
        "inconsistentCount": inconsistent_total,
        "inconsistent": inconsistent,
    }

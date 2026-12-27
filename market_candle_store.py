"""Bybit USDT perpetual market candle cache, gap repair, replay loaders, and symbol catalog."""

from __future__ import annotations

import re
import threading
import time
from datetime import datetime

from market_cache import (
    INTERVAL_MILLISECONDS,
    closed_candle_time_gaps,
    closed_range_defects,
    latest_closed_candle_timestamp,
    live_trailing_window,
    market_cache_coverage_ranges,
    market_range_chunks,
    merge_touching_ranges,
    missing_from_cached_rows,
    request_needs_trailing_refresh,
    trailing_refresh_bar_count,
    trade_candle_window,
)


VALID_SYMBOLS = {"BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "DOGEUSDT", "XRPUSDT"}
VALID_INTERVALS = set(INTERVAL_MILLISECONDS)
FETCH_FAILURE_COOLDOWN_SECONDS = 60
TRAILING_REFRESH_COOLDOWN_SECONDS = 90
RANGE_REPAIR_COOLDOWN_SECONDS = 600

MARKET_FETCH_LOCKS_GUARD = threading.Lock()
MARKET_FETCH_LOCKS = {}
MARKET_FETCH_FAILURES = {}
MARKET_TRAILING_REFRESH_AT = {}
MARKET_TRAILING_REFRESH_BOUNDARY = {}
MARKET_TRAILING_REFRESHING = set()
MARKET_RANGE_REPAIR_AT = {}


def validate_market_scope(
    symbol,
    interval,
    *,
    read_database,
    get_offline_mode,
    provider,
    allow_catalog=False,
):
    if not isinstance(symbol, str) or not re.fullmatch(r"[A-Z0-9]{3,15}USDT", symbol):
        raise ValueError("合约标的格式无效，必须为 USDT 永续合约（如 SOLUSDT）")
    if interval not in VALID_INTERVALS:
        raise ValueError("不支持该 K 线周期")
    if symbol not in VALID_SYMBOLS:
        with read_database() as connection:
            if connection.execute(
                "SELECT 1 FROM custom_symbols WHERE symbol = ?",
                (symbol,),
            ).fetchone():
                return
            if allow_catalog and connection.execute(
                "SELECT 1 FROM market_candles WHERE symbol = ? LIMIT 1",
                (symbol,),
            ).fetchone():
                return
        if not allow_catalog:
            raise ValueError("该合约尚未添加，请先通过自定义合约入口校验")
        if get_offline_mode():
            raise ValueError(f"离线模式下没有 {symbol} 的本机 Bybit 行情")
        presence = provider.usdt_perpetual_presence(symbol)
        if presence == "absent":
            raise ValueError(f"Bybit USDT 永续目录中没有 {symbol}")
        if presence != "present":
            raise ValueError("Bybit 永续合约目录暂不可用，请稍后重试")


def missing_cached_ranges(read_database, symbol, interval, start_timestamp, end_timestamp):
    with read_database() as connection:
        rows = connection.execute(
            """SELECT start_timestamp, end_timestamp FROM market_cache_ranges
               WHERE symbol = ? AND interval = ?
                 AND end_timestamp >= ? AND start_timestamp <= ?
               ORDER BY start_timestamp ASC""",
            (symbol, interval, start_timestamp, end_timestamp),
        ).fetchall()
    return missing_from_cached_rows(rows, start_timestamp, end_timestamp)


def cached_range_contains(read_database, symbol, interval, start_timestamp, end_timestamp):
    return not missing_cached_ranges(
        read_database,
        symbol,
        interval,
        start_timestamp,
        end_timestamp,
    )


def fetch_market_candles(provider, symbol, interval, start_timestamp, end_timestamp):
    interval_milliseconds = INTERVAL_MILLISECONDS.get(interval)
    if interval_milliseconds is None:
        raise ValueError("不支持该 K 线周期")
    return provider.fetch_candles(
        symbol,
        interval,
        interval_milliseconds,
        start_timestamp,
        end_timestamp,
    )


def unrepaired_ranges(symbol, interval, ranges):
    now_monotonic = time.monotonic()
    pending = []
    for start, end in ranges:
        key = (symbol, interval, int(start), int(end))
        last_at = MARKET_RANGE_REPAIR_AT.get(key, 0)
        if now_monotonic - last_at < RANGE_REPAIR_COOLDOWN_SECONDS:
            continue
        pending.append((int(start), int(end)))
    return pending


def remember_repaired_ranges(symbol, interval, ranges):
    now_monotonic = time.monotonic()
    for start, end in ranges:
        MARKET_RANGE_REPAIR_AT[(symbol, interval, int(start), int(end))] = now_monotonic


def historical_missing_cached_ranges(read_database, symbol, interval, start_timestamp, end_timestamp):
    interval_ms = INTERVAL_MILLISECONDS[interval]
    last_closed = latest_closed_candle_timestamp(interval)
    hist_end = min(int(end_timestamp), last_closed + interval_ms - 1)
    if int(start_timestamp) > hist_end:
        return []
    return missing_cached_ranges(read_database, symbol, interval, start_timestamp, hist_end)


def merge_market_cache_range(
    connection, symbol, interval, start_timestamp, end_timestamp, fetched_at
):
    merged_start = start_timestamp
    merged_end = end_timestamp
    while True:
        overlapping_ranges = connection.execute(
            """SELECT start_timestamp, end_timestamp
               FROM market_cache_ranges
               WHERE symbol = ? AND interval = ?
                 AND end_timestamp >= ? AND start_timestamp <= ?""",
            (
                symbol,
                interval,
                merged_start - 1,
                merged_end + 1,
            ),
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
        """DELETE FROM market_cache_ranges
           WHERE symbol = ? AND interval = ?
             AND end_timestamp >= ? AND start_timestamp <= ?""",
        (
            symbol,
            interval,
            merged_start - 1,
            merged_end + 1,
        ),
    )
    connection.execute(
        """INSERT INTO market_cache_ranges
           (symbol, interval, start_timestamp, end_timestamp, fetched_at)
           VALUES (?, ?, ?, ?, ?)""",
        (symbol, interval, merged_start, merged_end, fetched_at),
    )


def save_candles(database, database_lock, symbol, interval, start_timestamp, end_timestamp, candles):
    fetched_at = datetime.now().astimezone().isoformat()
    coverage_ranges = market_cache_coverage_ranges(
        interval,
        start_timestamp,
        end_timestamp,
        candles,
    )
    with database_lock, database() as connection:
        connection.executemany(
            """INSERT INTO market_candles
               (symbol, interval, timestamp, open, high, low, close, volume)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(symbol, interval, timestamp) DO UPDATE SET
                 open = excluded.open, high = excluded.high, low = excluded.low,
                 close = excluded.close, volume = excluded.volume""",
            candles,
        )
        for range_start, range_end in coverage_ranges:
            merge_market_cache_range(
                connection,
                symbol,
                interval,
                range_start,
                range_end,
                fetched_at,
            )


def fetch_and_save_candle_ranges(symbol, interval, ranges, *, fetch_candles, save_candles_fn):
    fetched_count = 0
    chunk_count = 0
    for missing_start, missing_end in ranges:
        for chunk_start, chunk_end in market_range_chunks(
            interval,
            missing_start,
            missing_end,
        ):
            fetched = fetch_candles(
                symbol,
                interval,
                chunk_start,
                chunk_end,
            )
            save_candles_fn(
                symbol,
                interval,
                chunk_start,
                chunk_end,
                fetched,
            )
            fetched_count += len(fetched)
            chunk_count += 1
    return fetched_count, chunk_count


def list_candles(read_database, symbol, interval, start_timestamp, end_timestamp):
    with read_database() as connection:
        rows = connection.execute(
            """SELECT timestamp, open, high, low, close, volume
               FROM market_candles
               WHERE symbol = ? AND interval = ? AND timestamp BETWEEN ? AND ?
               ORDER BY timestamp ASC""",
            (symbol, interval, start_timestamp, end_timestamp),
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


def market_fetch_lock(symbol, interval):
    key = (symbol, interval)
    with MARKET_FETCH_LOCKS_GUARD:
        return MARKET_FETCH_LOCKS.setdefault(key, threading.Lock())


def trailing_refresh_is_fresh(
    fetch_key,
    interval,
    now_monotonic=None,
    now_timestamp=None,
):
    now_monotonic = time.monotonic() if now_monotonic is None else now_monotonic
    latest_closed = latest_closed_candle_timestamp(interval, now_timestamp)
    return (
        MARKET_TRAILING_REFRESH_BOUNDARY.get(fetch_key) == latest_closed
        and now_monotonic - MARKET_TRAILING_REFRESH_AT.get(fetch_key, 0)
        < TRAILING_REFRESH_COOLDOWN_SECONDS
    )


def refresh_trailing_candles(
    symbol,
    interval,
    *,
    fetch_candles,
    save_candles_fn,
    wait_for_lock=False,
    raise_on_error=False,
):
    """Force-upsert recent live candles even when the cache range looks covered."""
    fetch_key = (symbol, interval)
    now_timestamp = int(time.time() * 1000)
    now_monotonic = time.monotonic()
    if trailing_refresh_is_fresh(
        fetch_key,
        interval,
        now_monotonic,
        now_timestamp,
    ):
        return 0

    window = live_trailing_window(interval, now_timestamp)
    if window is None:
        return 0
    refresh_start, refresh_end = window
    if refresh_end < refresh_start:
        return 0

    lock = market_fetch_lock(symbol, interval)
    # Background refreshes stay non-blocking. Replay/live requests that require
    # the current tail wait for the in-flight fetch instead of returning stale data.
    if not lock.acquire(blocking=wait_for_lock):
        return 0
    try:
        if trailing_refresh_is_fresh(fetch_key, interval):
            return 0
        failed_at, failed_message = MARKET_FETCH_FAILURES.get(fetch_key, (0, ""))
        if failed_message and time.monotonic() - failed_at < FETCH_FAILURE_COOLDOWN_SECONDS:
            if raise_on_error:
                raise RuntimeError(f"{failed_message}（稍后再试，避免重复等待）")
            return 0
        try:
            fetched = fetch_candles(
                symbol,
                interval,
                refresh_start,
                refresh_end,
            )
            if fetched:
                save_candles_fn(
                    symbol,
                    interval,
                    refresh_start,
                    refresh_end,
                    fetched,
                )
            MARKET_FETCH_FAILURES.pop(fetch_key, None)
            MARKET_TRAILING_REFRESH_AT[fetch_key] = time.monotonic()
            MARKET_TRAILING_REFRESH_BOUNDARY[fetch_key] = (
                latest_closed_candle_timestamp(interval, now_timestamp)
            )
            print(
                f"[market] trailing-refresh {symbol} {interval} "
                f"bars={len(fetched)} window={trailing_refresh_bar_count(interval)}",
                flush=True,
            )
            return len(fetched)
        except RuntimeError as error:
            MARKET_FETCH_FAILURES[fetch_key] = (time.monotonic(), str(error))
            print(
                f"[market] trailing-refresh {symbol} {interval} failed: {error}",
                flush=True,
            )
            if raise_on_error:
                raise
            return 0
    finally:
        lock.release()


def schedule_trailing_refresh(
    symbol,
    interval,
    start_timestamp,
    end_timestamp,
    *,
    needs_trailing_refresh=request_needs_trailing_refresh,
    refresh_trailing,
):
    """Refresh live trailing bars in the background so chart requests stay snappy."""
    if not needs_trailing_refresh(interval, start_timestamp, end_timestamp):
        return
    fetch_key = (symbol, interval)
    now_monotonic = time.monotonic()
    if trailing_refresh_is_fresh(fetch_key, interval, now_monotonic):
        return
    with MARKET_FETCH_LOCKS_GUARD:
        if fetch_key in MARKET_TRAILING_REFRESHING:
            return
        MARKET_TRAILING_REFRESHING.add(fetch_key)

    def refresh():
        try:
            refresh_trailing(symbol, interval)
        finally:
            with MARKET_FETCH_LOCKS_GUARD:
                MARKET_TRAILING_REFRESHING.discard(fetch_key)

    threading.Thread(
        target=refresh,
        name=f"market-trailing-{symbol}-{interval}",
        daemon=True,
    ).start()


def load_candle_range(
    symbol,
    interval,
    start_timestamp,
    end_timestamp,
    *,
    read_database,
    get_offline_mode,
    fetch_candles,
    save_candles_fn,
    list_candles_fn,
    needs_trailing_refresh=request_needs_trailing_refresh,
    refresh_trailing,
    offline=None,
    wait_for_refresh=False,
    require_complete=False,
):
    source = "sqlite"
    warning = ""
    offline = get_offline_mode() if offline is None else offline
    covered = cached_range_contains(
        read_database, symbol, interval, start_timestamp, end_timestamp
    )
    candles = list_candles_fn(symbol, interval, start_timestamp, end_timestamp)
    defects = (
        []
        if offline
        else closed_range_defects(
            interval,
            start_timestamp,
            end_timestamp,
            candles,
        )
    )
    if (not covered or defects) and not offline:
        fetch_key = (symbol, interval)
        with market_fetch_lock(symbol, interval):
            missing_ranges = (
                []
                if covered
                else historical_missing_cached_ranges(
                    read_database,
                    symbol,
                    interval,
                    start_timestamp,
                    end_timestamp,
                )
            )
            if defects:
                candles = list_candles_fn(
                    symbol,
                    interval,
                    start_timestamp,
                    end_timestamp,
                )
                defects = closed_range_defects(
                    interval,
                    start_timestamp,
                    end_timestamp,
                    candles,
                )
            repair_ranges = unrepaired_ranges(symbol, interval, defects)
            fetch_ranges = merge_touching_ranges(missing_ranges + repair_ranges)
            if fetch_ranges:
                failed_at, failed_message = MARKET_FETCH_FAILURES.get(fetch_key, (0, ""))
                cooldown_remaining = FETCH_FAILURE_COOLDOWN_SECONDS - (time.monotonic() - failed_at)
                if failed_message and cooldown_remaining > 0:
                    warning = f"{failed_message}（稍后再试，避免重复等待）"
                else:
                    fetch_started = time.perf_counter()
                    fetched_count = 0
                    chunk_count = 0
                    try:
                        fetched_count, chunk_count = fetch_and_save_candle_ranges(
                            symbol,
                            interval,
                            fetch_ranges,
                            fetch_candles=fetch_candles,
                            save_candles_fn=save_candles_fn,
                        )
                        remember_repaired_ranges(symbol, interval, repair_ranges)
                        MARKET_FETCH_FAILURES.pop(fetch_key, None)
                        source = "bybit"
                    except RuntimeError as error:
                        warning = str(error)
                        MARKET_FETCH_FAILURES[fetch_key] = (time.monotonic(), warning)
                    finally:
                        elapsed_milliseconds = round(
                            (time.perf_counter() - fetch_started) * 1000,
                            1,
                        )
                        print(
                            f"[market] {symbol} {interval} "
                            f"missing={len(missing_ranges)} defects={len(defects)} "
                            f"chunks={chunk_count} candles={fetched_count} "
                            f"elapsed={elapsed_milliseconds}ms",
                            flush=True,
                        )
            covered = not missing_cached_ranges(
                read_database,
                symbol,
                interval,
                start_timestamp,
                end_timestamp,
            )
    if (
        not offline
        and not warning
        and needs_trailing_refresh(
            interval,
            start_timestamp,
            end_timestamp,
        )
    ):
        if wait_for_refresh or require_complete:
            refreshed_count = refresh_trailing(
                symbol,
                interval,
                wait_for_lock=True,
                raise_on_error=require_complete,
            )
            if refreshed_count > 0:
                source = "bybit"
            failed_message = MARKET_FETCH_FAILURES.get((symbol, interval), (0, ""))[1]
            if failed_message and not require_complete:
                warning = failed_message
        else:
            schedule_trailing_refresh(
                symbol,
                interval,
                start_timestamp,
                end_timestamp,
                needs_trailing_refresh=needs_trailing_refresh,
                refresh_trailing=refresh_trailing,
            )
    candles = list_candles_fn(symbol, interval, start_timestamp, end_timestamp)
    if offline and not covered:
        warning = "仅本地模式：该时间范围的缓存不完整"
    if not offline and closed_candle_time_gaps(
        interval, start_timestamp, end_timestamp, candles
    ):
        warning = warning or "K 线时间范围仍有缺口，请稍后重试"
    if warning and (require_complete or not candles):
        raise RuntimeError(warning)
    return candles, source, warning


def load_chart_candles(
    symbol,
    interval,
    anchor_timestamp,
    *,
    validate_review_market_scope,
    load_candle_range_fn,
):
    validate_review_market_scope(symbol, interval)
    now_timestamp = int(time.time() * 1000)
    if anchor_timestamp < 1_500_000_000_000 or anchor_timestamp > now_timestamp + 31 * 86_400_000:
        raise ValueError("视频时间无效")
    interval_ms = INTERVAL_MILLISECONDS[interval]
    effective_cutoff = anchor_timestamp
    start_timestamp = anchor_timestamp - interval_ms * 500
    loaded_cutoff = effective_cutoff
    candles, source, warning = load_candle_range_fn(
        symbol,
        interval,
        start_timestamp,
        loaded_cutoff,
        wait_for_refresh=True,
    )
    # Newly listed (or newly added) symbols often inherit the previous chart's
    # historical cursor. An empty window is cached as covered, so retry around
    # now instead of leaving the chart blank.
    if not candles and not warning and anchor_timestamp < now_timestamp - interval_ms:
        live_cutoff = now_timestamp
        live_start = live_cutoff - interval_ms * 500
        live_candles, live_source, live_warning = load_candle_range_fn(
            symbol,
            interval,
            live_start,
            live_cutoff,
            wait_for_refresh=True,
        )
        if live_candles:
            candles = live_candles
            source = live_source
            warning = live_warning
            effective_cutoff = live_cutoff
            loaded_cutoff = live_cutoff
        elif live_warning:
            warning = live_warning
    return {
        "candles": candles,
        "anchor": anchor_timestamp,
        "requestedCutoff": anchor_timestamp,
        "effectiveCutoff": effective_cutoff,
        "loadedCutoff": loaded_cutoff,
        "hasMoreLater": loaded_cutoff < effective_cutoff,
        "source": source,
        "warning": warning,
    }


def load_bitlang_trade_candles(
    symbol,
    interval,
    entry_timestamp,
    exit_timestamp,
    *,
    load_candle_range_fn,
):
    if not isinstance(symbol, str) or not re.match(r"^[A-Z0-9]{3,15}USDT$", symbol):
        raise ValueError("交割单交易对无法映射为 Bybit USDT 永续合约")
    if interval not in VALID_INTERVALS:
        raise ValueError("不支持该 K 线周期")
    now_timestamp = int(time.time() * 1000)
    if (
        entry_timestamp < 1_230_768_000_000
        or exit_timestamp < entry_timestamp
        or exit_timestamp > now_timestamp
    ):
        raise ValueError("交割单开平仓时间无效")

    start_timestamp, end_timestamp, truncated = trade_candle_window(
        entry_timestamp, exit_timestamp, interval, now_timestamp
    )
    candles, source, warning = load_candle_range_fn(
        symbol,
        interval,
        start_timestamp,
        end_timestamp,
    )
    return {
        "candles": candles,
        "source": source,
        "warning": warning,
        "truncated": truncated,
        "entry": entry_timestamp,
        "exit": exit_timestamp,
    }


def load_earlier_candles(
    symbol,
    interval,
    before_timestamp,
    limit,
    *,
    validate_review_market_scope,
    load_candle_range_fn,
):
    validate_review_market_scope(symbol, interval)
    if before_timestamp < 1_000_000_000_000 or before_timestamp > int(time.time() * 1000) + 31 * 86_400_000:
        raise ValueError("K 线时间无效")
    if limit < 100 or limit > 1000:
        raise ValueError("单次加载数量必须是 100–1000")
    end_timestamp = before_timestamp - 1
    start_timestamp = before_timestamp - INTERVAL_MILLISECONDS[interval] * limit
    candles, source, warning = load_candle_range_fn(symbol, interval, start_timestamp, end_timestamp)
    return {
        "candles": candles,
        "source": source,
        "warning": warning,
        "hasMore": len(candles) >= limit and not warning,
    }


def load_replay_candles(
    symbol,
    interval,
    cursor_timestamp,
    limit,
    *,
    validate_review_market_scope,
    load_candle_range_fn,
    list_candles_fn,
):
    validate_review_market_scope(symbol, interval)
    now_timestamp = int(time.time() * 1000)
    if cursor_timestamp < 1_230_768_000_000 or cursor_timestamp > now_timestamp:
        raise ValueError("复盘时间无效")
    if limit < 100 or limit > 1000:
        raise ValueError("单次加载数量必须是 100–1000")
    interval_milliseconds = INTERVAL_MILLISECONDS[interval]
    latest_closed_timestamp = latest_closed_candle_timestamp(interval, now_timestamp)
    start_timestamp = cursor_timestamp - interval_milliseconds * 500
    end_timestamp = min(latest_closed_timestamp, cursor_timestamp + interval_milliseconds * limit)
    # Check the initial window as strictly as a later page. If the source
    # fails in its padding, keep usable local bars with a visible warning.
    # The client must recheck any gap before advancing past it.
    try:
        candles, source, warning = load_candle_range_fn(
            symbol, interval, start_timestamp, end_timestamp, require_complete=True,
        )
    except RuntimeError as error:
        candles = list_candles_fn(symbol, interval, start_timestamp, end_timestamp)
        if not candles:
            raise
        source, warning = "sqlite", str(error)
    candles = [
        candle for candle in candles
        if int(candle["timestamp"]) + interval_milliseconds <= now_timestamp
    ]
    if warning and candles:
        warning = f"已显示可用缓存，部分区间可能不完整。{warning}"
    return {
        "candles": candles,
        "cursor": cursor_timestamp,
        "effectiveCutoff": end_timestamp,
        "source": source,
        "warning": warning,
        "hasMore": end_timestamp < latest_closed_timestamp,
    }


def load_later_candles(
    symbol,
    interval,
    after_timestamp,
    limit,
    cutoff_timestamp=None,
    *,
    validate_review_market_scope,
    load_candle_range_fn,
):
    validate_review_market_scope(symbol, interval)
    now_timestamp = int(time.time() * 1000)
    if after_timestamp < 1_230_768_000_000 or after_timestamp > now_timestamp:
        raise ValueError("K 线时间无效")
    if limit < 100 or limit > 1000:
        raise ValueError("单次加载数量必须是 100–1000")
    interval_milliseconds = INTERVAL_MILLISECONDS[interval]
    target_end = latest_closed_candle_timestamp(interval, now_timestamp)
    if cutoff_timestamp is not None:
        if cutoff_timestamp < 1_230_768_000_000 or cutoff_timestamp > now_timestamp + 31 * 86_400_000:
            raise ValueError("K 线截止时间无效")
        target_end = min(target_end, cutoff_timestamp)
    start_timestamp = after_timestamp + 1
    end_timestamp = min(target_end, after_timestamp + interval_milliseconds * limit)
    if start_timestamp > end_timestamp:
        return {"candles": [], "source": "sqlite", "warning": "", "hasMore": False}
    candles, source, warning = load_candle_range_fn(
        symbol,
        interval,
        start_timestamp,
        end_timestamp,
        require_complete=True,
    )
    candles = [
        candle for candle in candles
        if int(candle["timestamp"]) > after_timestamp
        and int(candle["timestamp"]) + interval_milliseconds <= now_timestamp
    ]
    return {
        "candles": candles,
        "source": source,
        "warning": warning,
        "hasMore": end_timestamp < target_end,
    }


def get_all_symbols(read_database):
    preset = [
        {"symbol": "BTCUSDT", "name": "BTCUSDT 永续", "custom": False},
        {"symbol": "ETHUSDT", "name": "ETHUSDT 永续", "custom": False},
        {"symbol": "SOLUSDT", "name": "SOLUSDT 永续", "custom": False},
        {"symbol": "BNBUSDT", "name": "BNBUSDT 永续", "custom": False},
        {"symbol": "DOGEUSDT", "name": "DOGEUSDT 永续", "custom": False},
        {"symbol": "XRPUSDT", "name": "XRPUSDT 永续", "custom": False},
    ]
    with read_database() as connection:
        rows = connection.execute("SELECT symbol, name FROM custom_symbols ORDER BY added_at ASC").fetchall()
    customs = [{"symbol": row["symbol"], "name": row["name"], "custom": True} for row in rows]
    preset_symbols = {item["symbol"] for item in preset}
    for custom in customs:
        if custom["symbol"] not in preset_symbols:
            preset.append(custom)
    return preset


def _symbol_search_match_key(symbol, base, query):
    if query == symbol:
        rank = 0
    elif query == base:
        rank = 1
    elif symbol.startswith(query):
        rank = 2
    elif base.startswith(query):
        rank = 3
    elif query in symbol:
        rank = 4
    else:
        return None
    return rank, len(symbol), symbol


def search_perpetual_symbols(
    query_value,
    limit=20,
    *,
    read_database,
    get_offline_mode,
    provider,
):
    raw_query = str(query_value or "").strip()
    if len(raw_query) > 50:
        raise ValueError("搜索内容过长")
    if not isinstance(limit, int) or limit < 1 or limit > 50:
        raise ValueError("搜索结果数量必须在 1 到 50 之间")

    query = re.sub(r"[^A-Z0-9]", "", raw_query.upper())
    if not query:
        return {"symbols": [], "offlineMode": get_offline_mode()}

    saved_symbols = get_all_symbols(read_database)
    saved_by_symbol = {item["symbol"]: item for item in saved_symbols}
    matches_by_symbol = {}
    warning = None
    offline_mode = get_offline_mode()

    if not offline_mode:
        try:
            for market in provider.search_usdt_perpetual_markets(query, limit):
                symbol = market["symbol"]
                matches_by_symbol[symbol] = {
                    **market,
                    "added": symbol in saved_by_symbol,
                }
        except RuntimeError as error:
            warning = str(error)

    for item in saved_symbols:
        symbol = item["symbol"]
        base = symbol[:-4]
        if _symbol_search_match_key(symbol, base, query) is None:
            continue
        matches_by_symbol[symbol] = {
            "symbol": symbol,
            "base": base,
            "quote": "USDT",
            "name": item["name"],
            "added": True,
        }

    matches = list(matches_by_symbol.values())
    matches.sort(
        key=lambda item: _symbol_search_match_key(
            item["symbol"], item["base"], query
        )
    )
    payload = {
        "symbols": matches[:limit],
        "offlineMode": offline_mode,
    }
    if warning:
        payload["warning"] = warning
    return payload


def add_custom_symbol(
    symbol_str,
    *,
    database,
    database_lock,
    fetch_candles,
    save_candles_fn,
):
    symbol = str(symbol_str or "").strip().upper()
    if not re.match(r"^[A-Z0-9]{3,15}USDT$", symbol):
        raise ValueError("合约代码格式无效，需为 USDT 永续合约")
    now_ts = int(time.time() * 1000)
    start_ts = now_ts - 86_400_000 * 2
    try:
        candles = fetch_candles(symbol, "60", start_ts, now_ts)
    except RuntimeError as err:
        raise ValueError(f"校验该合约失败：{err}")
    if not candles:
        raise ValueError("交易所未返回该合约的 K 线，请检查合约代码")
    save_candles_fn(symbol, "60", start_ts, now_ts, candles)

    now = datetime.now().astimezone().isoformat()
    name = f"{symbol} 永续"
    with database_lock, database() as connection:
        connection.execute(
            "INSERT INTO custom_symbols (symbol, name, added_at) VALUES (?, ?, ?) "
            "ON CONFLICT(symbol) DO UPDATE SET name = excluded.name",
            (symbol, name, now),
        )
    return {"symbol": symbol, "name": name}

"""Pure market-cache range and candle-window logic.

This module intentionally has no database or HTTP dependencies so the cache
semantics can be unit tested directly and reused by the server layer.
"""

import math
import time

from range_cache import merge_touching_ranges, missing_ranges_from_coverage, page_ranges

INTERVAL_MILLISECONDS = {
    "1": 60_000,
    "5": 5 * 60_000,
    "15": 15 * 60_000,
    "60": 60 * 60_000,
    "240": 4 * 60 * 60_000,
    "D": 24 * 60 * 60_000,
    "W": 7 * 24 * 60 * 60_000,
}
MAX_INTERNAL_HOLE_BARS = 4
CANDLE_DISCONTINUITY_RATIO = 0.0005
MAX_CANDLES_PER_RESPONSE = 3000


def missing_from_cached_rows(rows, start_timestamp, end_timestamp):
    """Subtract ordered sqlite rows with start_timestamp/end_timestamp keys."""
    return missing_ranges_from_coverage(
        ((row["start_timestamp"], row["end_timestamp"]) for row in rows),
        start_timestamp,
        end_timestamp,
    )


def market_range_chunks(interval, start_timestamp, end_timestamp, limit=1000):
    interval_milliseconds = INTERVAL_MILLISECONDS[interval]
    yield from page_ranges(
        start_timestamp,
        end_timestamp,
        interval_milliseconds * limit,
    )


def candle_row_timestamp(candle):
    if isinstance(candle, dict):
        return int(candle["timestamp"])
    return int(candle[2])


def current_open_candle_timestamp(interval, now_timestamp=None):
    now_timestamp = int(time.time() * 1000) if now_timestamp is None else now_timestamp
    interval_milliseconds = INTERVAL_MILLISECONDS[interval]
    alignment_offset = 4 * 86_400_000 if interval == "W" else 0
    return (
        (now_timestamp - alignment_offset) // interval_milliseconds * interval_milliseconds
        + alignment_offset
    )


def latest_closed_candle_timestamp(interval, now_timestamp=None):
    return current_open_candle_timestamp(interval, now_timestamp) - INTERVAL_MILLISECONDS[interval]


def trailing_refresh_bar_count(interval):
    # Any interval can be cached while its newest bar is still open. Refresh a
    # small tail after every newly closed boundary so replay never reuses that
    # partial snapshot as a final candle.
    if interval == "W":
        return 4
    if interval == "D":
        return 14
    if interval == "240":
        return 6
    return 3


def live_trailing_window(interval, now_timestamp=None):
    bar_count = trailing_refresh_bar_count(interval)
    if bar_count <= 0:
        return None
    now_timestamp = int(time.time() * 1000) if now_timestamp is None else now_timestamp
    interval_milliseconds = INTERVAL_MILLISECONDS[interval]
    open_ts = current_open_candle_timestamp(interval, now_timestamp)
    refresh_start = open_ts - interval_milliseconds * (bar_count - 1)
    refresh_end = open_ts + interval_milliseconds - 1
    return refresh_start, refresh_end


def request_needs_trailing_refresh(interval, start_timestamp, end_timestamp):
    window = live_trailing_window(interval)
    if window is None:
        return False
    refresh_start, refresh_end = window
    return end_timestamp >= refresh_start and start_timestamp <= refresh_end


def market_cache_coverage_ranges(
    interval,
    start_timestamp,
    end_timestamp,
    candles,
    now_timestamp=None,
):
    """Mark only closed, contiguous bars as cached.

    The current open bar is stored for display but must stay uncached so the
    next close can overwrite a partial snapshot. Internal holes stay uncached
    so a later request can fill them instead of treating empty space as data.
    """
    interval_ms = INTERVAL_MILLISECONDS[interval]
    last_closed = latest_closed_candle_timestamp(interval, now_timestamp)
    start_timestamp = int(start_timestamp)
    coverage_end = min(int(end_timestamp), last_closed + interval_ms - 1)
    if coverage_end < start_timestamp:
        return []

    closed_timestamps = sorted(
        {
            timestamp
            for timestamp in (candle_row_timestamp(candle) for candle in candles)
            if start_timestamp <= timestamp <= last_closed
        }
    )
    if not closed_timestamps:
        return [(start_timestamp, coverage_end)]

    segments = []
    run_start = run_end = closed_timestamps[0]
    for timestamp in closed_timestamps[1:]:
        if timestamp == run_end + interval_ms:
            run_end = timestamp
        else:
            segments.append((run_start, run_end + interval_ms - 1))
            run_start = run_end = timestamp
    segments.append((run_start, run_end + interval_ms - 1))

    first_ts = closed_timestamps[0]
    prefix_ms = first_ts - start_timestamp
    if prefix_ms > MAX_INTERNAL_HOLE_BARS * interval_ms:
        segments.append((start_timestamp, first_ts - 1))
    return merge_touching_ranges(segments)


def closed_range_defects(interval, start_timestamp, end_timestamp, candles, now_timestamp=None):
    """Find cache holes of any length and frozen partial bars in a closed window."""
    interval_ms = INTERVAL_MILLISECONDS[interval]
    last_closed = latest_closed_candle_timestamp(interval, now_timestamp)
    lo = int(start_timestamp)
    hi = min(int(end_timestamp), last_closed)
    closed = [
        candle
        for candle in candles
        if lo <= int(candle["timestamp"]) <= hi
    ]
    if len(closed) < 2:
        return []
    defects = []
    for previous, current in zip(closed, closed[1:]):
        prev_ts = int(previous["timestamp"])
        curr_ts = int(current["timestamp"])
        delta = curr_ts - prev_ts
        if delta <= 0:
            continue
        if delta > interval_ms:
            defects.append((prev_ts + interval_ms, curr_ts - 1))
            continue
        prev_close = float(previous["close"])
        curr_open = float(current["open"])
        if prev_close <= 0:
            continue
        if abs(curr_open - prev_close) / prev_close < CANDLE_DISCONTINUITY_RATIO:
            continue
        defects.append((prev_ts, curr_ts + interval_ms - 1))
    return merge_touching_ranges(defects)


def closed_candle_time_gaps(interval, start_timestamp, end_timestamp, candles, now_timestamp=None):
    """Find missing bars between observed closed candles, regardless of cache claims."""
    interval_ms = INTERVAL_MILLISECONDS[interval]
    hi = min(int(end_timestamp), latest_closed_candle_timestamp(interval, now_timestamp))
    timestamps = [
        int(candle["timestamp"])
        for candle in candles
        if int(start_timestamp) <= int(candle["timestamp"]) <= hi
    ]
    return [
        (previous + interval_ms, current - 1)
        for previous, current in zip(timestamps, timestamps[1:])
        if current > previous + interval_ms
    ]


def trade_candle_window(entry_timestamp, exit_timestamp, interval, now_timestamp=None):
    if now_timestamp is None:
        now_timestamp = int(time.time() * 1000)
    interval_ms = INTERVAL_MILLISECONDS[interval]
    exit_timestamp = min(exit_timestamp, now_timestamp)
    holding_bars = max(
        1,
        math.ceil((exit_timestamp - entry_timestamp) / interval_ms),
    )
    padding_bars = 200 if holding_bars < 400 else 50
    start_timestamp = entry_timestamp - interval_ms * padding_bars
    end_timestamp = min(now_timestamp, exit_timestamp + interval_ms * padding_bars)
    span_bars = max(1, math.ceil((end_timestamp - start_timestamp) / interval_ms) + 1)
    if span_bars <= MAX_CANDLES_PER_RESPONSE:
        return start_timestamp, end_timestamp, False
    pad = min(padding_bars, 40)
    start_timestamp = entry_timestamp - interval_ms * pad
    end_timestamp = min(
        now_timestamp,
        start_timestamp + interval_ms * (MAX_CANDLES_PER_RESPONSE - 1),
    )
    return start_timestamp, end_timestamp, True

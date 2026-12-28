"""Account-isolated native Exness OHLC cache for imported position review."""

import threading
import time

from exness_market_provider import INTERVAL_MS, PAGE_LIMIT, market_scope
from range_cache import missing_ranges_from_coverage


EXNESS_MAX_REPLAY_PAGES = 5


class ExnessReplayData:
    def __init__(self, database, database_lock, provider, load_credentials, read_database=None):
        self.database, self.database_lock = database, database_lock
        self.read_database = read_database or database
        self.provider, self.load_credentials = provider, load_credentials
        self.locks_guard = threading.Lock()
        self.locks = {}
        self.failures = {}
        self.live_fetched_at = {}
        self.confirmed_breaks = {}

    def _lock(self, key):
        with self.locks_guard:
            return self.locks.setdefault(key, threading.Lock())

    def _rows(self, scope, symbol, interval, start, end, limit=3000):
        with self.read_database() as connection:
            rows = connection.execute(
                """SELECT timestamp, open, high, low, close FROM exness_market_candles
                   WHERE scope=? AND symbol=? AND interval=? AND timestamp BETWEEN ? AND ?
                   ORDER BY timestamp LIMIT ?""", (scope, symbol, interval, start, end, limit)).fetchall()
        return [dict(row) for row in rows]

    def _missing(self, scope, symbol, interval, start, end):
        with self.read_database() as connection:
            ranges = connection.execute(
                """SELECT start_timestamp, end_timestamp FROM exness_market_cache_ranges
                   WHERE scope=? AND symbol=? AND interval=? AND end_timestamp>=? AND start_timestamp<=?
                   ORDER BY start_timestamp""", (scope, symbol, interval, start, end)).fetchall()
        return missing_ranges_from_coverage(
            ((row["start_timestamp"], row["end_timestamp"]) for row in ranges),
            start,
            end,
        )

    def _store(self, scope, symbol, interval, start, end, rows):
        with self.database_lock, self.database() as connection:
            connection.executemany(
                """INSERT INTO exness_market_candles VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(scope, symbol, interval, timestamp) DO UPDATE SET
                   open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close""",
                [(scope, symbol, interval, row["timestamp"], row["open"], row["high"], row["low"], row["close"]) for row in rows])
            if end < start:
                return
            adjacent = connection.execute(
                """SELECT start_timestamp, end_timestamp FROM exness_market_cache_ranges
                   WHERE scope=? AND symbol=? AND interval=? AND end_timestamp>=? AND start_timestamp<=?""",
                (scope, symbol, interval, start - 1, end + 1)).fetchall()
            left = min([start] + [row["start_timestamp"] for row in adjacent])
            right = max([end] + [row["end_timestamp"] for row in adjacent])
            connection.execute(
                """DELETE FROM exness_market_cache_ranges WHERE scope=? AND symbol=? AND interval=?
                   AND end_timestamp>=? AND start_timestamp<=?""", (scope, symbol, interval, start - 1, end + 1))
            connection.execute("INSERT INTO exness_market_cache_ranges VALUES (?, ?, ?, ?, ?, ?)",
                               (scope, symbol, interval, left, right, time.time()))

    def load_window(self, symbol, interval, start, end, *, offline=False, retry=False):
        if interval not in INTERVAL_MS:
            raise ValueError("不支持该Exness K线周期")
        step = INTERVAL_MS[interval]
        if start <= 0 or end < start or (end - start) // step + 1 > 3000:
            raise ValueError("Exness K线窗口无效或超过3000根上限")
        credentials = self.load_credentials()
        scope = market_scope(credentials)
        # Position review includes the current native D/W candle. Persist its
        # OHLC, but never mark its unfinished period as permanent coverage.
        complete_end = min(end, int(time.time() * 1000) - step)
        warning = None
        key = (scope, symbol, interval)
        with self._lock(key):
            attempted_fetch = False
            missing = self._missing(scope, symbol, interval, start, complete_end)
            live_start = max(start, complete_end + 1)
            refresh_live = live_start <= end and time.monotonic() - self.live_fetched_at.get(key, 0) >= 30
            if refresh_live:
                if missing and missing[-1][1] + 1 == live_start:
                    missing[-1] = (missing[-1][0], end)
                else:
                    missing.append((live_start, end))
            try:
                if missing and offline:
                    raise RuntimeError("离线模式：仅显示本机已有Exness行情")
                previous = self.failures.get(key)
                if missing and previous and not retry and time.monotonic() < previous[0]:
                    raise RuntimeError(previous[1])
                for left, right in missing:
                    cursor = left
                    while cursor <= right:
                        page_end = min(right + 1, cursor + PAGE_LIMIT * step)
                        attempted_fetch = True
                        rows = self.provider.fetch(credentials, symbol, interval, cursor, page_end)
                        self._store(scope, symbol, interval, cursor, min(page_end - 1, complete_end), rows)
                        cursor = page_end
                if refresh_live:
                    if len(self.live_fetched_at) > 100:
                        self.live_fetched_at.clear()
                    self.live_fetched_at[key] = time.monotonic()
                self.failures.pop(key, None)
            except RuntimeError as error:
                warning = str(error)
                if not offline and attempted_fetch:
                    if len(self.failures) > 100:
                        self.failures.clear()
                    self.failures[key] = (time.monotonic() + 5, warning)
            rows = self._rows(scope, symbol, interval, start, end)
        if not rows and warning and not offline:
            raise RuntimeError(warning)
        return {"candles": rows, "source": "exness", "candleVenue": scope,
                "volumeAvailable": False, "warning": warning, "priceType": "bid"}

    def load_edge(self, symbol, interval, *, before=None, after=None, limit=500, offline=False, retry=False):
        if interval not in INTERVAL_MS or not 1 <= limit <= 3000 or (before is None) == (after is None):
            raise ValueError("Exness延展参数无效")
        boundary = before if before is not None else after
        if boundary <= 0:
            raise ValueError("Exness延展时间无效")
        step = INTERVAL_MS[interval]
        # A bounded date window keeps closures empty; no scan of all history.
        if before is not None:
            start, end = max(1, before - limit * step), before - 1
        else:
            start, end = after + 1, min(int(time.time() * 1000), after + limit * step)
        if end < start:
            return {"candles": [], "source": "exness", "candleVenue": market_scope(self.load_credentials()),
                    "volumeAvailable": False, "warning": None, "priceType": "bid"}
        return self.load_window(symbol, interval, start, end, offline=offline, retry=retry)

    def _ensure_closed(self, credentials, scope, symbol, interval, start, end, *, offline=False, retry=False):
        step = INTERVAL_MS[interval]
        complete_end = min(end, int(time.time() * 1000) - step)
        if complete_end < start:
            return
        key = (scope, symbol, interval)
        missing = self._missing(scope, symbol, interval, start, complete_end)
        if not missing:
            return
        if offline:
            raise RuntimeError("离线模式：仅显示本机已有Exness行情")
        previous = self.failures.get(key)
        if previous and not retry and time.monotonic() < previous[0]:
            raise RuntimeError(previous[1])
        attempted_fetch = False
        try:
            for left, right in missing:
                cursor = left
                while cursor <= right:
                    page_end = min(right + 1, cursor + PAGE_LIMIT * step)
                    attempted_fetch = True
                    rows = self.provider.fetch(credentials, symbol, interval, cursor, page_end)
                    self._store(scope, symbol, interval, cursor, min(page_end - 1, complete_end), rows)
                    cursor = page_end
            self.failures.pop(key, None)
        except RuntimeError as error:
            if attempted_fetch:
                if len(self.failures) > 100:
                    self.failures.clear()
                self.failures[key] = (time.monotonic() + 5, str(error))
            raise

    def _load_before(self, credentials, scope, symbol, interval, end, count, *, offline=False):
        step = INTERVAL_MS[interval]
        lookback = max(count * step * 2, 7 * 86_400_000)
        start = max(1, end - lookback)
        cached = self._rows(scope, symbol, interval, start, end, limit=count * 2)
        if cached:
            cached_start = cached[max(0, len(cached) - count)]["timestamp"]
            self._ensure_closed(credentials, scope, symbol, interval, cached_start, end, offline=offline)
            cached = self._rows(scope, symbol, interval, cached_start, end, limit=count * 2)
            if len(cached) >= count:
                return cached[-count:]

        candles = {row["timestamp"]: row for row in cached}
        cursor_end = cached[0]["timestamp"] - 1 if cached else end
        pages = 0
        while len(candles) < count and pages < EXNESS_MAX_REPLAY_PAGES and cursor_end > 0:
            page_start = max(1, cursor_end - PAGE_LIMIT * step + 1)
            self._ensure_closed(credentials, scope, symbol, interval, page_start, cursor_end, offline=offline)
            fetched = self._rows(scope, symbol, interval, page_start, cursor_end, limit=3000)
            for row in fetched:
                candles[row["timestamp"]] = row
            pages += 1
            if page_start <= 1:
                break
            cursor_end = page_start - 1
        return [candles[ts] for ts in sorted(candles)][-count:]

    def _load_after(self, credentials, scope, symbol, interval, start, end, count, *, offline=False):
        step = INTERVAL_MS[interval]
        rows = []
        cursor = start
        pages = 0
        horizon = min(end, start + max(count * step * 4, 14 * 86_400_000))
        while cursor <= horizon and len(rows) < count and pages < EXNESS_MAX_REPLAY_PAGES:
            page_end = min(horizon, cursor + (PAGE_LIMIT - 1) * step)
            self._ensure_closed(credentials, scope, symbol, interval, cursor, page_end, offline=offline)
            rows.extend(self._rows(scope, symbol, interval, cursor, page_end, limit=3000))
            cursor = page_end + 1
            pages += 1
        return rows[:count]

    def load(
        self,
        symbol,
        interval,
        *,
        anchor=None,
        before=None,
        after=None,
        replay_cursor=None,
        cutoff=None,
        limit=500,
        offline=False,
    ):
        if interval not in INTERVAL_MS:
            raise ValueError("不支持该Exness K线周期")
        if not isinstance(limit, int) or not 1 <= limit <= 3000:
            raise ValueError("Exness单次加载数量必须是 1–3000")
        for value in (anchor, before, after, replay_cursor, cutoff):
            if value is not None and (not isinstance(value, int) or value <= 0):
                raise ValueError("Exness K 线时间无效")

        credentials = self.load_credentials()
        scope = market_scope(credentials)
        now = int(time.time() * 1000)
        step = INTERVAL_MS[interval]
        end = min(now, cutoff or now)
        latest_closed_start = end - step
        warning = None
        key = (scope, symbol, interval)

        with self._lock(key):
            target = min(
                latest_closed_start,
                before - 1 if before is not None else replay_cursor or anchor or end,
            )
            try:
                if after is not None:
                    candles = self._load_after(
                        credentials, scope, symbol, interval, after + 1, latest_closed_start, limit, offline=offline
                    )
                else:
                    count_before = (
                        limit
                        if before is not None or target == latest_closed_start
                        else max(1, limit * 3 // 4)
                    )
                    candles = self._load_before(
                        credentials, scope, symbol, interval, target, count_before, offline=offline
                    )
                    if before is None and target < latest_closed_start and len(candles) < limit:
                        candles += self._load_after(
                            credentials,
                            scope,
                            symbol,
                            interval,
                            target + 1,
                            latest_closed_start,
                            limit - len(candles),
                            offline=offline,
                        )
                if before is not None or (after is None and target == latest_closed_start):
                    candles = candles[-limit:]
            except RuntimeError as error:
                warning = str(error)
                if after is not None:
                    candles = self._rows(scope, symbol, interval, after + 1, end, limit=limit)
                else:
                    with self.read_database() as connection:
                        rows = connection.execute(
                            """SELECT timestamp, open, high, low, close FROM exness_market_candles
                               WHERE scope=? AND symbol=? AND interval=? AND timestamp<=?
                               ORDER BY timestamp DESC LIMIT ?""",
                            (scope, symbol, interval, target, limit),
                        ).fetchall()
                    candles = [dict(row) for row in reversed(rows)]
                if not candles and not offline:
                    raise

        candles = [row for row in candles if row["timestamp"] + step <= end]
        return {
            "candles": candles[:limit],
            "source": "exness",
            "candleVenue": scope,
            "priceType": "bid",
            "volumeAvailable": False,
            "warning": warning,
        }

    def verify_gap(self, symbol, interval, left, right, *, offline=False):
        if interval not in INTERVAL_MS:
            raise ValueError("不支持该Exness K线周期")
        step = INTERVAL_MS[interval]
        if not (0 < left < right - step and right + step <= int(time.time() * 1000)):
            raise ValueError("Exness 核验时间无效")
        credentials = self.load_credentials()
        scope = market_scope(credentials)
        key = (scope, symbol, interval)
        break_key = (scope, symbol, interval, left, right)
        with self._lock(key):
            rows = self._rows(scope, symbol, interval, left, right, limit=3000)
            if not rows or rows[0]["timestamp"] != left or rows[-1]["timestamp"] != right:
                raise RuntimeError("请重新加载缺口附近的行情")
            if len(rows) > 2:
                return rows[1:-1]
            if offline:
                raise RuntimeError("离线模式无法核验 Exness 行情缺口")
            with self.locks_guard:
                if self.confirmed_breaks.get(break_key, 0) > time.monotonic():
                    return []
            if (right - left) <= (PAGE_LIMIT - 2) * step:
                page = self.provider.fetch(credentials, symbol, interval, left, right + step)
            else:
                left_page = self.provider.fetch(
                    credentials, symbol, interval, left, left + PAGE_LIMIT * step
                )
                right_page = self.provider.fetch(
                    credentials, symbol, interval, right - (PAGE_LIMIT - 2) * step, right + step
                )
                merged = {row["timestamp"]: row for row in left_page}
                for row in right_page:
                    merged[row["timestamp"]] = row
                page = [merged[ts] for ts in sorted(merged)]
            times = {row["timestamp"] for row in page}
            if left not in times or right not in times:
                raise RuntimeError("Exness 未返回缺口两端的 K 线，暂时无法确认休市")
            recovered = [row for row in page if left < row["timestamp"] < right]
            if recovered:
                self._store(scope, symbol, interval, left + 1, right - 1, recovered)
            else:
                with self.locks_guard:
                    self.confirmed_breaks[break_key] = time.monotonic() + 3600
                    if len(self.confirmed_breaks) > 2048:
                        self.confirmed_breaks.pop(next(iter(self.confirmed_breaks)))
            return recovered

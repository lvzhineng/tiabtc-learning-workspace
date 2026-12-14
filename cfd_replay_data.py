"""Independent CFD cache and drawings. Market closures are queried ranges, not holes."""

import json
import threading
import time
from datetime import datetime

from gate_cfd_provider import CFD_INTERVAL_MS, validate_cfd_scope, validate_cfd_position_scope

# Version 1 certified the right endpoint even when Gate excluded that bar.
# Keep old candles available offline and recheck only requested windows.
CFD_CACHE_VERSION = 2
LIVE_CACHE_SECONDS = 30


class CfdReplayData:
    def __init__(self, database, database_lock, provider):
        self.database = database
        self.database_lock = database_lock
        self.provider = provider
        self.locks_guard = threading.Lock()
        self.locks = {}
        self.failures = {}
        self.live_ranges = {}
        self.confirmed_breaks = {}

    def _lock(self, symbol, interval):
        with self.locks_guard:
            return self.locks.setdefault((symbol, interval), threading.Lock())

    def _rows(self, symbol, interval, start, end, limit=3000):
        with self.database() as connection:
            rows = connection.execute(
                "SELECT timestamp, open, high, low, close FROM cfd_candles "
                "WHERE symbol = ? AND interval = ? AND timestamp BETWEEN ? AND ? ORDER BY timestamp LIMIT ?",
                (symbol, interval, start, end, limit),
            ).fetchall()
        return [dict(row) for row in rows]

    @staticmethod
    def _closed_end(interval, observed_at):
        # Daily/weekly sessions can span an extra hour at the DST transition.
        # This only delays permanent caching; it never shifts candle timestamps.
        grace = 3600_000 if interval in {"D", "W"} else 30_000
        return int(observed_at * 1000) - CFD_INTERVAL_MS[interval] - grace

    def _store(self, symbol, interval, start, end, candles, *, observed_at=None):
        now = time.time() if observed_at is None else observed_at
        closed_end = min(end, self._closed_end(interval, now))
        with self.database_lock, self.database() as connection:
            connection.executemany(
                "INSERT INTO cfd_candles VALUES (?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(symbol, interval, timestamp) DO UPDATE SET "
                "open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close",
                [(symbol, interval, row["timestamp"], row["open"], row["high"], row["low"], row["close"]) for row in candles],
            )
            if start <= closed_end:
                self._store_closed_range(connection, symbol, interval, start, closed_end, now)
        if closed_end < end:
            key = (symbol, interval)
            recent = [item for item in self.live_ranges.get(key, []) if 0 <= now - item[2] < LIVE_CACHE_SECONDS]
            live_left = max(start, closed_end + 1)
            # An empty live range expires when its end settles or the TTL elapses.
            first_to_settle = min((row["timestamp"] for row in candles
                                   if live_left <= row["timestamp"] <= end), default=end)
            recent.append((live_left, end, now, first_to_settle))
            self.live_ranges[key] = recent[-64:]
            if len(self.live_ranges) > 128:
                self.live_ranges.pop(next(iter(self.live_ranges)))

    def _store_closed_range(self, connection, symbol, interval, start, end, now):
        ranges = connection.execute(
            "SELECT start_timestamp, end_timestamp FROM cfd_cache_ranges "
            "WHERE symbol=? AND interval=? AND end_timestamp>=? AND start_timestamp<=? AND cache_version=?",
            (symbol, interval, start - 1, end + 1, CFD_CACHE_VERSION),
        ).fetchall()
        connection.execute(
            "DELETE FROM cfd_cache_ranges WHERE symbol=? AND interval=? "
            "AND end_timestamp>=? AND start_timestamp<=? AND cache_version=?",
            (symbol, interval, start - 1, end + 1, CFD_CACHE_VERSION),
        )
        connection.execute(
            "INSERT INTO cfd_cache_ranges "
            "(symbol, interval, start_timestamp, end_timestamp, fetched_at, cache_version) VALUES (?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(symbol, interval, start_timestamp, end_timestamp) DO UPDATE SET "
            "fetched_at=excluded.fetched_at, cache_version=excluded.cache_version",
            (symbol, interval, min([start, *[row["start_timestamp"] for row in ranges]]),
             max([end, *[row["end_timestamp"] for row in ranges]]), now, CFD_CACHE_VERSION),
        )

    def _missing(self, symbol, interval, start, end):
        now = time.time()
        with self.database() as connection:
            ranges = connection.execute(
                "SELECT start_timestamp, end_timestamp FROM cfd_cache_ranges "
                "WHERE symbol=? AND interval=? AND end_timestamp>=? AND start_timestamp<=? "
                "AND cache_version=? ORDER BY start_timestamp",
                (symbol, interval, start, end, CFD_CACHE_VERSION),
            ).fetchall()
        coverage = [(row["start_timestamp"], row["end_timestamp"]) for row in ranges]
        # A live read cannot certify a now-closed candle, even inside the TTL.
        # Freshness belongs to the queried range, never a merged history range.
        closed_end = self._closed_end(interval, now)
        for left, right, fetched_at, first_to_settle in self.live_ranges.get((symbol, interval), []):
            if 0 <= now - fetched_at < LIVE_CACHE_SECONDS and first_to_settle > closed_end:
                coverage.append((left, right))
        cursor, missing = start, []
        for left, right in sorted(coverage):
            if right < cursor or left > end:
                continue
            if left > cursor:
                missing.append((cursor, min(end, left - 1)))
            cursor = max(cursor, right + 1)
        if cursor <= end:
            missing.append((cursor, end))
        return missing

    def _fetch(self, symbol, interval, **params):
        key = (symbol, interval, tuple(sorted(params.items())))
        failed = self.failures.get(key)
        if failed and time.monotonic() - failed[0] < 5:
            raise RuntimeError(failed[1])
        try:
            result = self.provider.fetch(symbol, interval, **params)
        except RuntimeError as error:
            self.failures[key] = (time.monotonic(), str(error))
            if len(self.failures) > 128:
                self.failures.pop(next(iter(self.failures)))
            raise
        self.failures.pop(key, None)
        return result

    def _check_gap(self, symbol, interval, left, right):
        """Check two consecutive local opens against the public feed, under the symbol lock."""
        key = (symbol, interval, left, right)
        with self.locks_guard:
            if self.confirmed_breaks.get(key, 0) > time.monotonic():
                return []
        step = CFD_INTERVAL_MS[interval]
        # One backwards page spans even a long weekend. Empty responses and
        # truncated pages are not evidence that both sides are adjacent.
        limit = min(500, (right - left) // step + 3)
        page = self._fetch(symbol, interval, end=right, limit=limit)
        times = {row["timestamp"] for row in page}
        if right not in times or left not in times:
            raise RuntimeError("Gate 未返回缺口两端的 K 线，暂时无法确认休市")
        recovered = [row for row in page if left < row["timestamp"] < right]
        if recovered:
            self._store(symbol, interval, left + 1, right - 1, recovered)
        else:
            with self.locks_guard:
                self.confirmed_breaks[key] = time.monotonic() + 3600
                if len(self.confirmed_breaks) > 2048:
                    self.confirmed_breaks.pop(next(iter(self.confirmed_breaks)))
        return recovered

    def verify_gap(self, symbol, interval, left, right, *, offline=False):
        validate_cfd_scope(symbol, interval)
        step = CFD_INTERVAL_MS[interval]
        if not (0 < left < right - step and right + step <= int(time.time() * 1000)):
            raise ValueError("CFD 核验时间无效")
        with self._lock(symbol, interval):
            rows = self._rows(symbol, interval, left, right)
            if not rows or rows[0]["timestamp"] != left or rows[-1]["timestamp"] != right:
                raise RuntimeError("请重新加载缺口附近的行情")
            if len(rows) > 2:
                return rows[1:-1]
            if offline:
                raise RuntimeError("离线模式无法核验 CFD 行情缺口")
            return self._check_gap(symbol, interval, left, right)

    def _check_short_gaps(self, symbol, interval, rows):
        # Bound extra work for sparse symbols. Longer breaks and any remaining
        # gaps are checked on demand before replay crosses them.
        step = CFD_INTERVAL_MS[interval]
        if interval in {"D", "W"}:
            return rows, None
        recovered, checked = [], 0
        for previous, current in zip(rows, rows[1:]):
            left, right = previous["timestamp"], current["timestamp"]
            if not step < right - left <= 4 * step:
                continue
            try:
                recovered.extend(self._check_gap(symbol, interval, left, right))
            except RuntimeError as error:
                return sorted(rows + recovered, key=lambda row: row["timestamp"]), f"CFD 行情缺口待核验：{error}"
            checked += 1
            if checked >= 2:
                break
        return (sorted(rows + recovered, key=lambda row: row["timestamp"]) if recovered else rows), None

    def _ensure(self, symbol, interval, start, end):
        if start > end:
            return
        step = CFD_INTERVAL_MS[interval]
        for left, right in self._missing(symbol, interval, start, end):
            cursor = left
            while cursor <= right:
                page_end = min(right, cursor + 499 * step)
                observed_at = time.time()
                candles = self._fetch(symbol, interval, start=cursor, end=page_end)
                candles = [row for row in candles if cursor <= row["timestamp"] <= page_end]
                self._store(symbol, interval, cursor, page_end, candles, observed_at=observed_at)
                cursor = page_end + 1

    def _before(self, symbol, interval, end, count):
        # Find actual bars with end_time pagination, so weekends need no scans.
        step = CFD_INTERVAL_MS[interval]
        start = max(1, end - count * step * 2)
        cached = self._rows(symbol, interval, start, end, limit=count * 2)
        if cached:
            cached_start = cached[max(0, len(cached) - count)]["timestamp"]
            self._ensure(symbol, interval, cached_start, end)
            cached = self._rows(symbol, interval, cached_start, end, limit=count * 2)
            if len(cached) >= count:
                return cached[-count:]
        if not self._missing(symbol, interval, start, end):
            return cached[-count:]
        candles = {row["timestamp"]: row for row in cached}
        cursor = cached[0]["timestamp"] - 1 if cached else end
        while len(candles) < count:
            observed_at = time.time()
            page = self._fetch(symbol, interval, end=cursor, limit=min(500, count - len(candles)))
            page = [row for row in page if row["timestamp"] <= cursor]
            if not page:
                self._store(symbol, interval, max(1, cursor - 500 * step), cursor, [], observed_at=observed_at)
                break
            left = page[0]["timestamp"]
            self._store(symbol, interval, left, cursor, page, observed_at=observed_at)
            candles.update((row["timestamp"], row) for row in page)
            cursor = left - 1
            if cursor <= 0:
                break
        return sorted(candles.values(), key=lambda row: row["timestamp"])[-count:]

    def _after(self, symbol, interval, start, end, count):
        step = CFD_INTERVAL_MS[interval]
        rows, cursor = [], start
        # Bounded look-ahead skips closures without fetching unbounded history.
        horizon = min(end, start + max(count * step * 4, 14 * 86_400_000))
        while cursor <= horizon and len(rows) < count:
            page_end = min(horizon, cursor + 499 * step)
            self._ensure(symbol, interval, cursor, page_end)
            rows.extend(self._rows(symbol, interval, cursor, page_end))
            cursor = page_end + 1
        return rows[:count]

    def load(self, symbol, interval, *, anchor=None, before=None, after=None, replay_cursor=None, cutoff=None, limit=500, offline=False, position_symbol=False):
        (validate_cfd_position_scope if position_symbol else validate_cfd_scope)(symbol, interval)
        if not isinstance(limit, int) or not 1 <= limit <= 3000:
            raise ValueError("CFD 单次加载数量必须是 1–3000")
        for value in (anchor, before, after, replay_cursor, cutoff):
            if value is not None and (not isinstance(value, int) or value <= 0):
                raise ValueError("CFD K 线时间无效")
        now = int(time.time() * 1000)
        end = min(now, cutoff or now)
        latest_closed_start = end - CFD_INTERVAL_MS[interval]
        warning = None
        with self._lock(symbol, interval):
            target = min(latest_closed_start, before - 1 if before is not None else replay_cursor or anchor or end)
            try:
                if offline:
                    raise RuntimeError("离线模式：仅显示本机已有 CFD 行情")
                if after is not None:
                    candles = self._after(symbol, interval, after + 1, latest_closed_start, limit)
                else:
                    count_before = limit if before is not None or target == latest_closed_start else max(1, limit * 3 // 4)
                    candles = self._before(symbol, interval, target, count_before)
                    if before is None and target < latest_closed_start:
                        candles += self._after(symbol, interval, target + 1, latest_closed_start, limit - len(candles))
                candles, warning = self._check_short_gaps(symbol, interval, candles)
                if before is not None or (after is None and target == latest_closed_start):
                    candles = candles[-limit:]
            except RuntimeError as error:
                # Read-only fallback; never record failed requests as coverage.
                warning = str(error)
                if after is not None:
                    candles = self._rows(symbol, interval, after + 1, end)[:limit]
                else:
                    with self.database() as connection:
                        rows = connection.execute(
                            "SELECT timestamp, open, high, low, close FROM cfd_candles "
                            "WHERE symbol=? AND interval=? AND timestamp<=? ORDER BY timestamp DESC LIMIT ?",
                            (symbol, interval, target, limit),
                        ).fetchall()
                    candles = [dict(row) for row in reversed(rows)]
                if not candles and not offline:
                    raise
        # Like the existing replay feed, only return completed bars. Otherwise
        # ArrowRight on a live bar would persist a replay cursor in the future.
        candles = [row for row in candles if row["timestamp"] + CFD_INTERVAL_MS[interval] <= end]
        return {"candles": candles[:limit], "source": "gate-cfd", "volumeAvailable": False, "warning": warning}

    def load_position_window(self, symbol, interval, start, end, *, offline=False):
        validate_cfd_position_scope(symbol, interval)
        step = CFD_INTERVAL_MS[interval]
        if start <= 0 or end < start or (end - start) // step + 1 > 3000:
            raise ValueError("CFD 仓位 K 线窗口无效或超过 3000 根上限")
        warning = None
        with self._lock(symbol, interval):
            try:
                if offline:
                    raise RuntimeError("离线模式：仅显示本机已有 CFD 行情")
                self._ensure(symbol, interval, start, end)
            except RuntimeError as error:
                warning = str(error)
            candles = self._rows(symbol, interval, start, end)
            if not warning:
                candles, warning = self._check_short_gaps(symbol, interval, candles)
        if not candles and warning and not offline:
            raise RuntimeError(warning)
        return {"candles": candles[:3000], "source": "gate-cfd", "candleVenue": "gate-cfd",
                "volumeAvailable": False, "warning": warning}

    def list_drawings(self, symbol, interval):
        validate_cfd_scope(symbol, interval)
        with self.database() as connection:
            rows = connection.execute("SELECT interval, tool_json FROM cfd_drawings WHERE symbol=? ORDER BY created_at, id", (symbol,)).fetchall()
        return [{**json.loads(row["tool_json"]), "interval": row["interval"]} for row in rows]

    def save_drawing(self, payload, validator):
        symbol, interval = str(payload.get("symbol", "")), str(payload.get("interval", ""))
        validate_cfd_scope(symbol, interval)
        drawing, encoded = validator(payload)
        now = datetime.now().astimezone().isoformat()
        with self.database_lock, self.database() as connection:
            connection.execute(
                "INSERT INTO cfd_drawings VALUES (?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(symbol, id) DO UPDATE SET interval=excluded.interval, tool_json=excluded.tool_json, updated_at=excluded.updated_at",
                (symbol, drawing["id"], interval, encoded, now, now),
            )
        return {**drawing, "interval": interval}

    def replace_drawings(self, payload, validator):
        symbol, interval = str(payload.get("symbol", "")), str(payload.get("interval", ""))
        validate_cfd_scope(symbol, interval)
        drawings = payload.get("drawings")
        if not isinstance(drawings, list) or len(drawings) > 500:
            raise ValueError("画图批量记录无效")
        validated, ids = [], set()
        for item in drawings:
            item_interval = str(item.get("interval", interval))
            validate_cfd_scope(symbol, item_interval)
            drawing, encoded = validator(item)
            if drawing["id"] in ids:
                raise ValueError("画图 ID 重复")
            ids.add(drawing["id"])
            validated.append((drawing, encoded, item_interval))
        now = datetime.now().astimezone().isoformat()
        with self.database_lock, self.database() as connection:
            created = {row["id"]: row["created_at"] for row in connection.execute("SELECT id, created_at FROM cfd_drawings WHERE symbol=?", (symbol,))}
            connection.execute("DELETE FROM cfd_drawings WHERE symbol=?", (symbol,))
            connection.executemany("INSERT INTO cfd_drawings VALUES (?, ?, ?, ?, ?, ?)",
                                   [(symbol, drawing["id"], item_interval, encoded, created.get(drawing["id"], now), now) for drawing, encoded, item_interval in validated])
        return [{**drawing, "interval": item_interval} for drawing, _, item_interval in validated]

    def delete_drawings(self, query):
        symbol, interval = query.get("symbol", [""])[0], query.get("interval", [""])[0]
        validate_cfd_scope(symbol, interval)
        drawing_id = query.get("id", [""])[0]
        with self.database_lock, self.database() as connection:
            if drawing_id:
                connection.execute("DELETE FROM cfd_drawings WHERE symbol=? AND id=?", (symbol, drawing_id))
            else:
                connection.execute("DELETE FROM cfd_drawings WHERE symbol=?", (symbol,))

"""Persistence, orchestration, and candle-close scheduler for the PA scanner."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import threading
import time

from pa_pattern_scanner import (
    PATTERN_LABELS,
    SCANNER_TIMEFRAMES,
    STAGE_LABELS,
    TIMEFRAME_LABELS,
    scan_symbol_candles,
)


AUTO_ENABLED_SETTING_KEY = "pa_scanner_auto_enabled"
SCANNER_UNIVERSE_LIMIT = 100
SCANNER_RETENTION_DAYS = 7
SCANNER_HISTORY_BARS = 180
SCHEDULER_CLOSE_DELAY_SECONDS = 8
SCHEDULER_CATCHUP_WINDOW_SECONDS = 120


class ScanAlreadyRunningError(RuntimeError):
    """Raised when a scan is requested while another scan is active."""


def ensure_scanner_tables(connection) -> None:
    connection.executescript(
        """
        CREATE TABLE IF NOT EXISTS pa_scan_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            trigger_type TEXT NOT NULL,
            timeframes TEXT NOT NULL,
            universe_size INTEGER NOT NULL,
            signal_count INTEGER NOT NULL DEFAULT 0,
            started_at TEXT NOT NULL,
            finished_at TEXT,
            status TEXT NOT NULL,
            error_message TEXT
        );

        CREATE TABLE IF NOT EXISTS pa_scan_signals (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id INTEGER NOT NULL,
            symbol TEXT NOT NULL,
            timeframe TEXT NOT NULL,
            pattern_type TEXT NOT NULL,
            stage TEXT NOT NULL,
            direction TEXT NOT NULL,
            signal_time_ms INTEGER NOT NULL,
            key_level REAL NOT NULL,
            anchor_time_ms INTEGER NOT NULL,
            sweep_extreme REAL,
            score REAL NOT NULL,
            summary TEXT NOT NULL,
            details_json TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_pa_scan_signals_run
            ON pa_scan_signals (run_id, score DESC);

        CREATE INDEX IF NOT EXISTS idx_pa_scan_signals_tf_stage
            ON pa_scan_signals (timeframe, stage, signal_time_ms DESC);
        """
    )


def normalize_scanner_timeframes(raw_timeframes) -> list[str]:
    if not raw_timeframes:
        return list(SCANNER_TIMEFRAMES)
    if isinstance(raw_timeframes, str):
        items = [part.strip() for part in raw_timeframes.split(",") if part.strip()]
    elif isinstance(raw_timeframes, (list, tuple)):
        items = [str(part).strip() for part in raw_timeframes if str(part).strip()]
    else:
        raise ValueError("扫描周期参数格式无效")

    normalized: list[str] = []
    for item in items:
        upper = item.upper()
        canonical = "D" if upper in {"D", "1D"} else ("60" if upper == "1H" else ("240" if upper == "4H" else item))
        if canonical not in SCANNER_TIMEFRAMES:
            raise ValueError(f"形态雷达暂不支持周期 {item}，仅支持 1h / 4h / 1d")
        if canonical not in normalized:
            normalized.append(canonical)
    return normalized or list(SCANNER_TIMEFRAMES)


def compute_next_close_times_ms(now_ms: int | None = None) -> dict[str, int]:
    now_sec = int((now_ms if now_ms is not None else time.time() * 1000) // 1000)
    next_1h = ((now_sec // 3600) + 1) * 3600 + SCHEDULER_CLOSE_DELAY_SECONDS
    next_4h = ((now_sec // (4 * 3600)) + 1) * (4 * 3600) + SCHEDULER_CLOSE_DELAY_SECONDS
    next_1d = ((now_sec // 86400) + 1) * 86400 + SCHEDULER_CLOSE_DELAY_SECONDS
    return {
        "60": next_1h * 1000,
        "240": next_4h * 1000,
        "D": next_1d * 1000,
    }


def scheduled_timeframes_for_utc_slot(slot_1h: int) -> list[str]:
    hour_utc = slot_1h % 24
    tfs = ["60"]
    if hour_utc % 4 == 0:
        tfs.append("240")
    if hour_utc == 0:
        tfs.append("D")
    return tfs


class PaScannerService:
    def __init__(
        self,
        *,
        database,
        read_database,
        database_lock,
        market_data_provider,
        get_offline_mode,
        interval_milliseconds,
        latest_closed_candle_timestamp,
        historical_missing_cached_ranges,
        list_candles,
        save_candles,
        universe_limit: int = SCANNER_UNIVERSE_LIMIT,
    ):
        self._database = database
        self._read_database = read_database
        self._database_lock = database_lock
        self._market_data_provider = market_data_provider
        self._get_offline_mode = get_offline_mode
        self._interval_milliseconds = interval_milliseconds
        self._latest_closed_candle_timestamp = latest_closed_candle_timestamp
        self._historical_missing_cached_ranges = historical_missing_cached_ranges
        self._list_candles = list_candles
        self._save_candles = save_candles
        self._universe_limit = universe_limit

        self._run_lock = threading.Lock()
        self._running = False
        self._progress = {
            "running": False,
            "triggerType": None,
            "activeTimeframes": [],
            "completed": 0,
            "total": 0,
            "currentSymbol": "",
            "startedAt": None,
        }
        self._last_error: str | None = None
        self._universe_count = 0
        self._scheduler_started = False
        self._scheduler_stop = threading.Event()
        self._last_scheduled_slot_1h: int | None = None

    def get_auto_enabled(self) -> bool:
        with self._read_database() as connection:
            row = connection.execute(
                "SELECT value FROM app_settings WHERE key = ?",
                (AUTO_ENABLED_SETTING_KEY,),
            ).fetchone()
        if row is None:
            return True
        return str(row["value"]).strip().lower() not in {"0", "false", "off"}

    def set_auto_enabled(self, enabled: bool) -> dict:
        if not isinstance(enabled, bool):
            raise ValueError("自动扫描开关必须是布尔值")
        with self._database_lock, self._database() as connection:
            connection.execute(
                "INSERT INTO app_settings (key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (AUTO_ENABLED_SETTING_KEY, "true" if enabled else "false"),
            )
        return self.get_scanner_state()

    def _snapshot_progress(self) -> dict:
        with self._run_lock:
            return {
                "running": self._running,
                "triggerType": self._progress["triggerType"],
                "activeTimeframes": list(self._progress["activeTimeframes"]),
                "completed": self._progress["completed"],
                "total": self._progress["total"],
                "currentSymbol": self._progress["currentSymbol"],
                "startedAt": self._progress["startedAt"],
                "lastError": self._last_error,
            }

    def start_async_scan(
        self,
        *,
        timeframes=None,
        force_refresh_universe: bool = False,
        trigger_type: str = "manual",
    ) -> dict:
        target_tfs = normalize_scanner_timeframes(timeframes)
        if self._get_offline_mode():
            raise ValueError("当前处于仅本地模式，请先关闭离线模式再扫描线上合约")

        with self._run_lock:
            if self._running:
                raise ScanAlreadyRunningError("形态雷达正在扫描中，请稍后再试")
            self._running = True
            self._last_error = None
            self._progress = {
                "running": True,
                "triggerType": trigger_type,
                "activeTimeframes": list(target_tfs),
                "completed": 0,
                "total": len(target_tfs) * self._universe_limit,
                "currentSymbol": "正在获取 Top 100 合约...",
                "startedAt": datetime.now(timezone.utc).isoformat(),
            }

        thread = threading.Thread(
            target=self._run_scan_worker,
            kwargs={
                "timeframes": target_tfs,
                "force_refresh_universe": bool(force_refresh_universe),
                "trigger_type": trigger_type,
            },
            name="pa-pattern-scanner-run",
            daemon=True,
        )
        thread.start()
        return self.get_scanner_state()

    def run_sync_scan(
        self,
        *,
        timeframes=None,
        force_refresh_universe: bool = False,
        trigger_type: str = "manual",
    ) -> dict:
        """Execute a scan synchronously (useful for tests and CLI checks)."""
        target_tfs = normalize_scanner_timeframes(timeframes)
        if self._get_offline_mode():
            raise ValueError("当前处于仅本地模式，请先关闭离线模式再扫描线上合约")

        with self._run_lock:
            if self._running:
                raise ScanAlreadyRunningError("形态雷达正在扫描中，请稍后再试")
            self._running = True
            self._last_error = None
            self._progress = {
                "running": True,
                "triggerType": trigger_type,
                "activeTimeframes": list(target_tfs),
                "completed": 0,
                "total": len(target_tfs) * self._universe_limit,
                "currentSymbol": "",
                "startedAt": datetime.now(timezone.utc).isoformat(),
            }

        self._run_scan_worker(
            timeframes=target_tfs,
            force_refresh_universe=bool(force_refresh_universe),
            trigger_type=trigger_type,
        )
        return self.get_scanner_state()

    def _load_symbol_candles_for_scan(self, symbol: str, interval: str, now_ms: int):
        interval_ms = self._interval_milliseconds[interval]
        last_closed = self._latest_closed_candle_timestamp(interval, now_ms)
        window_start = last_closed - (SCANNER_HISTORY_BARS - 1) * interval_ms
        missing = self._historical_missing_cached_ranges(
            symbol, interval, window_start, last_closed
        )
        live_candle = None

        if not missing:
            closed_rows = self._list_candles(symbol, interval, window_start, last_closed)
            if len(closed_rows) >= 30 and closed_rows[-1]["timestamp"] >= last_closed:
                recent = self._market_data_provider.fetch_recent_candles(
                    symbol, interval, limit=3
                )
                for row in reversed(recent):
                    if row[2] > last_closed:
                        live_candle = row
                        break
                return closed_rows, live_candle

        recent = self._market_data_provider.fetch_recent_candles(
            symbol, interval, limit=200
        )
        closed_tuples = [row for row in recent if row[2] <= last_closed]
        for row in reversed(recent):
            if row[2] > last_closed:
                live_candle = row
                break
        if closed_tuples:
            cov_start = closed_tuples[0][2]
            cov_end = last_closed + interval_ms - 1
            # Only persist closed candles; live unclosed bar stays in memory.
            self._save_candles(symbol, interval, cov_start, cov_end, closed_tuples)
        closed_rows = self._list_candles(symbol, interval, window_start, last_closed)
        if not closed_rows and closed_tuples:
            closed_rows = closed_tuples
        return closed_rows, live_candle

    def _run_scan_worker(
        self,
        *,
        timeframes: list[str],
        force_refresh_universe: bool,
        trigger_type: str,
    ) -> None:
        started_at = datetime.now(timezone.utc).isoformat()
        run_id: int | None = None
        signals_to_store: list[dict] = []
        failed_symbols = 0

        try:
            universe = self._market_data_provider.fetch_top_usdt_perpetual_symbols(
                limit=self._universe_limit,
                force_refresh=force_refresh_universe,
            )
            universe_size = len(universe)
            self._universe_count = universe_size

            with self._run_lock:
                self._progress["total"] = len(timeframes) * universe_size

            with self._database_lock, self._database() as connection:
                cursor = connection.execute(
                    """INSERT INTO pa_scan_runs
                       (trigger_type, timeframes, universe_size, signal_count, started_at, status)
                       VALUES (?, ?, ?, 0, ?, 'running')""",
                    (trigger_type, ",".join(timeframes), universe_size, started_at),
                )
                run_id = int(cursor.lastrowid)

            completed = 0
            now_ms = int(time.time() * 1000)
            for tf in timeframes:
                for item in universe:
                    symbol = item["symbol"]
                    with self._run_lock:
                        self._progress["currentSymbol"] = f"{symbol} · {TIMEFRAME_LABELS.get(tf, tf)}"
                    try:
                        closed_rows, live_candle = self._load_symbol_candles_for_scan(
                            symbol, tf, now_ms
                        )
                        found = scan_symbol_candles(
                            symbol,
                            tf,
                            closed_rows,
                            live_candle=live_candle,
                            quote_volume=float(item.get("quoteVolume") or 0.0),
                        )
                        signals_to_store.extend(found)
                    except (RuntimeError, ValueError, OSError):
                        failed_symbols += 1
                    finally:
                        completed += 1
                        with self._run_lock:
                            self._progress["completed"] = completed

            finished_at = datetime.now(timezone.utc).isoformat()
            with self._database_lock, self._database() as connection:
                if signals_to_store:
                    connection.executemany(
                        """INSERT INTO pa_scan_signals (
                               run_id, symbol, timeframe, pattern_type, stage, direction,
                               signal_time_ms, key_level, anchor_time_ms, sweep_extreme,
                               score, summary, details_json, created_at
                           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                        [
                            (
                                run_id,
                                sig["symbol"],
                                sig["timeframe"],
                                sig["patternType"],
                                sig["stage"],
                                sig["direction"],
                                sig["signalTimeMs"],
                                sig["keyLevel"],
                                sig["anchorTimeMs"],
                                sig["sweepExtreme"],
                                sig["score"],
                                sig["summary"],
                                json.dumps(sig["details"], ensure_ascii=False),
                                finished_at,
                            )
                            for sig in signals_to_store
                        ],
                    )
                error_note = (
                    f"{failed_symbols} 个标的拉取失败已跳过"
                    if failed_symbols > 0
                    else None
                )
                connection.execute(
                    """UPDATE pa_scan_runs
                       SET signal_count = ?, finished_at = ?, status = 'completed', error_message = ?
                       WHERE id = ?""",
                    (len(signals_to_store), finished_at, error_note, run_id),
                )
                self._cleanup_old_runs_unlocked(connection)
            if failed_symbols > 0:
                with self._run_lock:
                    self._last_error = f"扫描完成，{failed_symbols} 个标的拉取失败已跳过"
        except Exception as error:
            finished_at = datetime.now(timezone.utc).isoformat()
            with self._run_lock:
                self._last_error = str(error)
            if run_id is not None:
                try:
                    with self._database_lock, self._database() as connection:
                        connection.execute(
                            """UPDATE pa_scan_runs
                               SET finished_at = ?, status = 'failed', error_message = ?
                               WHERE id = ?""",
                            (finished_at, str(error), run_id),
                        )
                except Exception:
                    pass
        finally:
            with self._run_lock:
                self._running = False
                self._progress["running"] = False
                self._progress["currentSymbol"] = ""

    def _cleanup_old_runs_unlocked(self, connection) -> None:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=SCANNER_RETENTION_DAYS)).isoformat()
        latest_run_ids = set()
        runs = connection.execute(
            "SELECT id, timeframes FROM pa_scan_runs WHERE status = 'completed' ORDER BY id DESC"
        ).fetchall()
        covered_tfs: set[str] = set()
        for row in runs:
            tfs = [part.strip() for part in str(row["timeframes"]).split(",") if part.strip()]
            if any(tf not in covered_tfs for tf in tfs):
                latest_run_ids.add(int(row["id"]))
                covered_tfs.update(tfs)
            if len(covered_tfs) == len(SCANNER_TIMEFRAMES):
                break

        stale_rows = connection.execute(
            "SELECT id FROM pa_scan_runs WHERE started_at < ?",
            (cutoff,),
        ).fetchall()
        stale_ids = [int(row["id"]) for row in stale_rows if int(row["id"]) not in latest_run_ids]
        if not stale_ids:
            return
        placeholders = ",".join("?" for _ in stale_ids)
        connection.execute(
            f"DELETE FROM pa_scan_signals WHERE run_id IN ({placeholders})",
            stale_ids,
        )
        connection.execute(
            f"DELETE FROM pa_scan_runs WHERE id IN ({placeholders})",
            stale_ids,
        )

    def get_scanner_state(self) -> dict:
        with self._read_database() as connection:
            auto_row = connection.execute(
                "SELECT value FROM app_settings WHERE key = ?",
                (AUTO_ENABLED_SETTING_KEY,),
            ).fetchone()
            auto_enabled = (
                True
                if auto_row is None
                else str(auto_row["value"]).strip().lower() not in {"0", "false", "off"}
            )
            completed_runs = connection.execute(
                """SELECT id, trigger_type, timeframes, universe_size, signal_count,
                          started_at, finished_at, error_message
                   FROM pa_scan_runs
                   WHERE status = 'completed'
                   ORDER BY id DESC
                   LIMIT 200"""
            ).fetchall()

            latest_run_by_tf: dict[str, dict] = {}
            for row in completed_runs:
                tfs = [part.strip() for part in str(row["timeframes"]).split(",") if part.strip()]
                for tf in tfs:
                    if tf in SCANNER_TIMEFRAMES and tf not in latest_run_by_tf:
                        latest_run_by_tf[tf] = dict(row)
                if len(latest_run_by_tf) == len(SCANNER_TIMEFRAMES):
                    break

            signals: list[dict] = []
            for tf, run_info in latest_run_by_tf.items():
                rows = connection.execute(
                    """SELECT id, run_id, symbol, timeframe, pattern_type, stage, direction,
                              signal_time_ms, key_level, anchor_time_ms, sweep_extreme,
                              score, summary, details_json, created_at
                       FROM pa_scan_signals
                       WHERE run_id = ? AND timeframe = ?
                       ORDER BY CASE stage WHEN 'confirmed' THEN 0 ELSE 1 END, score DESC, signal_time_ms DESC""",
                    (run_info["id"], tf),
                ).fetchall()
                for row in rows:
                    try:
                        details = json.loads(row["details_json"]) if row["details_json"] else {}
                    except json.JSONDecodeError:
                        details = {}
                    signals.append(
                        {
                            "id": f"{row['run_id']}-{row['id']}",
                            "symbol": row["symbol"],
                            "timeframe": row["timeframe"],
                            "timeframeLabel": TIMEFRAME_LABELS.get(row["timeframe"], row["timeframe"]),
                            "patternType": row["pattern_type"],
                            "patternLabel": PATTERN_LABELS.get(row["pattern_type"], row["pattern_type"]),
                            "stage": row["stage"],
                            "stageLabel": STAGE_LABELS.get(row["stage"], row["stage"]),
                            "direction": row["direction"],
                            "signalTimeMs": int(row["signal_time_ms"]),
                            "keyLevel": float(row["key_level"]),
                            "anchorTimeMs": int(row["anchor_time_ms"]),
                            "sweepExtreme": float(row["sweep_extreme"]) if row["sweep_extreme"] is not None else None,
                            "score": float(row["score"]),
                            "summary": row["summary"],
                            "details": details,
                            "createdAt": row["created_at"],
                        }
                    )

            latest_overall = completed_runs[0] if completed_runs else None

        signals.sort(
            key=lambda item: (
                0 if item["stage"] == "confirmed" else 1,
                -item["score"],
                -item["signalTimeMs"],
            )
        )

        last_scan_by_tf = {
            tf: (
                {
                    "runId": int(info["id"]),
                    "triggerType": info["trigger_type"],
                    "finishedAt": info["finished_at"],
                    "universeSize": int(info["universe_size"]),
                    "errorMessage": info["error_message"],
                }
                if (info := latest_run_by_tf.get(tf)) is not None
                else None
            )
            for tf in SCANNER_TIMEFRAMES
        }

        universe_count = self._universe_count or (
            int(latest_overall["universe_size"]) if latest_overall is not None else self._universe_limit
        )

        return {
            "autoEnabled": auto_enabled,
            "offlineMode": bool(self._get_offline_mode()),
            "universeLimit": self._universe_limit,
            "universeCount": universe_count,
            "timeframes": list(SCANNER_TIMEFRAMES),
            "progress": self._snapshot_progress(),
            "lastScanByTimeframe": last_scan_by_tf,
            "nextCloseTimesMs": compute_next_close_times_ms(),
            "signals": signals,
        }

    def start_scheduler(self) -> None:
        if self._scheduler_started:
            return
        self._scheduler_started = True
        thread = threading.Thread(
            target=self._scheduler_loop,
            name="pa-scanner-scheduler",
            daemon=True,
        )
        thread.start()

    def stop_scheduler(self) -> None:
        self._scheduler_stop.set()

    def _scheduler_loop(self) -> None:
        while not self._scheduler_stop.wait(5.0):
            try:
                now_sec = int(time.time())
                slot_1h = now_sec // 3600
                sec_in_hour = now_sec % 3600
                if (
                    sec_in_hour < SCHEDULER_CLOSE_DELAY_SECONDS
                    or sec_in_hour >= SCHEDULER_CATCHUP_WINDOW_SECONDS
                ):
                    continue
                if self._last_scheduled_slot_1h == slot_1h:
                    continue
                self._last_scheduled_slot_1h = slot_1h
                if self._get_offline_mode() or not self.get_auto_enabled():
                    continue
                tfs = scheduled_timeframes_for_utc_slot(slot_1h)
                self.start_async_scan(timeframes=tfs, trigger_type="scheduled")
            except ScanAlreadyRunningError:
                pass
            except Exception as error:
                print(f"[scanner] 定时扫描异常: {error}", flush=True)

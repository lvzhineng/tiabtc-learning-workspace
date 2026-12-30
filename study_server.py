import gzip
import json
import math
import os
import re
import shutil
import sqlite3
import threading
import time
from contextlib import contextmanager
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

import annotations_store
import drawing_store
import market_candle_store
import position_review_store
import storage_admin
import venue_candle_store
import video_catalog
import workspace_config
from cfd_replay_data import CfdReplayData
from exness_importer import ExnessImporter
from exness_market_provider import ExnessMarketDataProvider
from exness_position_sync import ExnessPositionSync
from exness_replay_data import ExnessReplayData
from gate_cfd_position_provider import GateCfdPositionProvider
from gate_cfd_provider import (
    CFD_SYMBOLS,
    GateCfdMarketDataProvider,
    GateCfdSymbolCatalog,
    validate_cfd_scope,
)
from market_cache import (
    INTERVAL_MILLISECONDS,
    current_open_candle_timestamp,
    latest_closed_candle_timestamp,
    request_needs_trailing_refresh,
    trailing_refresh_bar_count,
)
from market_data_provider import CcxtBybitMarketDataProvider
from performance_metrics import performance_snapshot, record_request_duration
from position_fill_assignment import assign_fills_to_positions
from review_session_store import ReviewSessionNotFoundError, ReviewSessionStore
from pa_scanner_service import (
    PaScannerService,
    ScanAlreadyRunningError,
    ensure_scanner_tables,
)
from sim_trading_store import SimTradingNotFoundError, SimTradingStore
from workspace_schema import (
    WORKSPACE_TABLES_SQL,
    check_workspace_version,
    migrate_workspace_schema,
)


ROOT = Path(__file__).resolve().parent
STATE_FILE = ROOT / "learning-state.json"
DEFAULT_DATABASE_FILE = ROOT / "tiabtc-review.sqlite"
DATABASE_FILE = DEFAULT_DATABASE_FILE
SEED_DATABASE_FILE = ROOT / "data" / "tiabtc-review-seed.sqlite"
HOST = "127.0.0.1"
PORT = int(os.environ.get("TIA_API_PORT", "8765"))
WEB_PORT = int(os.environ.get("TIA_WEB_PORT", "3000"))
API_VERSION = 33
VALID_STATUSES = {"unlearned", "learning", "learned"}

# Re-exported domain constants & shared state containers (kept as exact references for compatibility)
VALID_SYMBOLS = market_candle_store.VALID_SYMBOLS
VALID_INTERVALS = market_candle_store.VALID_INTERVALS
VALID_DRAWING_TYPES = drawing_store.VALID_DRAWING_TYPES
DRAWING_POINT_COUNTS = drawing_store.DRAWING_POINT_COUNTS
SYSTEM_DRAWING_PREFIX = drawing_store.SYSTEM_DRAWING_PREFIX
GLOBAL_DRAWING_SCOPE = drawing_store.GLOBAL_DRAWING_SCOPE
MAX_DRAWING_JSON_BYTES = drawing_store.MAX_DRAWING_JSON_BYTES
BITLANG_TRADE_ID_RE = drawing_store.BITLANG_TRADE_ID_RE

FETCH_FAILURE_COOLDOWN_SECONDS = market_candle_store.FETCH_FAILURE_COOLDOWN_SECONDS
TRAILING_REFRESH_COOLDOWN_SECONDS = market_candle_store.TRAILING_REFRESH_COOLDOWN_SECONDS
RANGE_REPAIR_COOLDOWN_SECONDS = market_candle_store.RANGE_REPAIR_COOLDOWN_SECONDS
MARKET_FETCH_LOCKS_GUARD = market_candle_store.MARKET_FETCH_LOCKS_GUARD
MARKET_FETCH_LOCKS = market_candle_store.MARKET_FETCH_LOCKS
MARKET_FETCH_FAILURES = market_candle_store.MARKET_FETCH_FAILURES
MARKET_TRAILING_REFRESH_AT = market_candle_store.MARKET_TRAILING_REFRESH_AT
MARKET_TRAILING_REFRESH_BOUNDARY = market_candle_store.MARKET_TRAILING_REFRESH_BOUNDARY
MARKET_TRAILING_REFRESHING = market_candle_store.MARKET_TRAILING_REFRESHING
MARKET_RANGE_REPAIR_AT = market_candle_store.MARKET_RANGE_REPAIR_AT

POSITION_REVIEW_VENUE = position_review_store.POSITION_REVIEW_VENUE
POSITION_REVIEW_VENUES = position_review_store.POSITION_REVIEW_VENUES
TAG_COLORS = position_review_store.TAG_COLORS
EXNESS_SETTING_KEYS = position_review_store.EXNESS_SETTING_KEYS
INCREMENTAL_SYNC_OVERLAP_MS = position_review_store.INCREMENTAL_SYNC_OVERLAP_MS
SyncInProgressError = position_review_store.SyncInProgressError

POSITION_REVIEW_BYBIT_CANDLE_SYMBOLS = venue_candle_store.POSITION_REVIEW_BYBIT_CANDLE_SYMBOLS
CACHE_AUDIT_MAX_RANGES = venue_candle_store.CACHE_AUDIT_MAX_RANGES
CACHE_AUDIT_MAX_CANDLES_PER_RANGE = venue_candle_store.CACHE_AUDIT_MAX_CANDLES_PER_RANGE
EXNESS_REFERENCE_SYMBOLS = venue_candle_store.EXNESS_REFERENCE_SYMBOLS
VENUE_MARKET_FETCH_LOCKS = venue_candle_store.VENUE_MARKET_FETCH_LOCKS
VENUE_MARKET_FETCH_FAILURES = venue_candle_store.VENUE_MARKET_FETCH_FAILURES
VENUE_POSITION_PROVIDERS = venue_candle_store.VENUE_POSITION_PROVIDERS
VENUE_POSITION_PROVIDERS_LOCK = venue_candle_store.VENUE_POSITION_PROVIDERS_LOCK

DATABASE_LOCK = threading.RLock()
STATE_LOCK = threading.RLock()
CREDENTIAL_LOCK = threading.Lock()
POSITION_SYNC_LOCK = threading.Lock()
VIDEO_REFRESH_LOCK = threading.Lock()

MARKET_DATA_PROVIDER = CcxtBybitMarketDataProvider()
RUN_DIR = ROOT / ".run"
CREDENTIAL_KEY_FILE = RUN_DIR / "credential-key"
SLOW_REQUEST_LOG_MS = 500


# ---------------------------------------------------------------------------
# Learning state persistence
# ---------------------------------------------------------------------------

def _load_state_unlocked():
    if not STATE_FILE.exists():
        return {"records": {}}
    try:
        data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        records = data.get("records", {})
        return {"records": records if isinstance(records, dict) else {}}
    except (OSError, json.JSONDecodeError):
        return {"records": {}}


def load_state():
    with STATE_LOCK:
        return _load_state_unlocked()


def _write_state_unlocked(state):
    temporary_file = STATE_FILE.with_suffix(".json.tmp")
    temporary_file.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temporary_file, STATE_FILE)


def _save_state_atomic(state):
    with STATE_LOCK:
        _write_state_unlocked(state)


def validate_learning_record(value):
    if not isinstance(value, dict):
        raise ValueError("记录必须是对象")
    status = value.get("status", "unlearned")
    note = value.get("note", "")
    updated_at = value.get("updatedAt") or datetime.now().astimezone().isoformat()
    if status not in VALID_STATUSES or not isinstance(note, str) or len(note) > 20000:
        raise ValueError("学习记录格式无效")
    if not isinstance(updated_at, str):
        raise ValueError("学习记录更新时间格式无效")
    try:
        parsed_updated_at = datetime.fromisoformat(updated_at.replace("Z", "+00:00"))
    except ValueError as error:
        raise ValueError("学习记录更新时间格式无效") from error
    if parsed_updated_at.utcoffset() is None:
        raise ValueError("学习记录更新时间必须包含时区")
    return {
        "bookmarked": bool(value.get("bookmarked")),
        "status": status,
        "note": note,
        "updatedAt": updated_at,
    }


def update_learning_state(video_id, value):
    if not video_id or "/" in video_id or len(video_id) > 100:
        raise ValueError("无效的视频 ID")
    record = None if value is None else validate_learning_record(value)
    # ThreadingHTTPServer can process updates for different videos at the same
    # time. Keep the read-modify-replace sequence atomic so one request cannot
    # overwrite another request's freshly saved record.
    with STATE_LOCK:
        state = _load_state_unlocked()
        if record is None:
            state["records"].pop(video_id, None)
        else:
            state["records"][video_id] = record
        _write_state_unlocked(state)


# ---------------------------------------------------------------------------
# Database & app settings
# ---------------------------------------------------------------------------

@contextmanager
def database():
    connection = sqlite3.connect(DATABASE_FILE, timeout=30)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA busy_timeout=30000")
    connection.execute("PRAGMA foreign_keys=ON")
    connection.execute("PRAGMA synchronous=NORMAL")
    try:
        with connection:
            yield connection
    finally:
        connection.close()


@contextmanager
def read_database():
    """Open a lock-free WAL read transaction for concurrent readers.

    Writers keep serializing through ``DATABASE_LOCK``; readers only need a
    consistent snapshot. ``BEGIN`` guarantees that every SELECT in the block
    observes the same snapshot even without holding the global lock.
    """
    connection = sqlite3.connect(DATABASE_FILE, timeout=30)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA busy_timeout=30000")
    try:
        connection.execute("PRAGMA query_only=ON")
        connection.execute("BEGIN")
        yield connection
    finally:
        connection.close()


CFD_PROVIDER = GateCfdMarketDataProvider()
CFD_CATALOG = GateCfdSymbolCatalog(CFD_PROVIDER, RUN_DIR / "cfd-symbols.json")
CFD_REPLAY = CfdReplayData(database, DATABASE_LOCK, CFD_PROVIDER, read_database=read_database)


def initialize_database():
    if DATABASE_FILE == DEFAULT_DATABASE_FILE and not DATABASE_FILE.exists() and SEED_DATABASE_FILE.exists():
        shutil.copy2(SEED_DATABASE_FILE, DATABASE_FILE)
    with DATABASE_LOCK, database() as connection:
        check_workspace_version(connection)
        connection.execute("PRAGMA journal_mode=WAL")
        connection.executescript(WORKSPACE_TABLES_SQL)
        migrate_workspace_schema(connection, GLOBAL_DRAWING_SCOPE)
        ensure_scanner_tables(connection)
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_chart_drawings_scope ON chart_drawings (symbol)"
        )
        CFD_CATALOG.remember(
            row[0]
            for row in connection.execute(
                "SELECT DISTINCT symbol FROM cfd_candles UNION SELECT DISTINCT symbol FROM cfd_drawings "
                "UNION SELECT DISTINCT symbol FROM review_sessions WHERE market='cfd'"
            )
        )
        proxy_row = connection.execute(
            "SELECT value FROM app_settings WHERE key = 'http_proxy'"
        ).fetchone()
        saved_proxy = proxy_row["value"] if proxy_row is not None else ""
        try:
            workspace_config.set_runtime_proxy(saved_proxy)
            MARKET_DATA_PROVIDER.apply_proxy(saved_proxy)
        except ValueError:
            workspace_config.set_runtime_proxy("")


def _app_setting(key, default=None):
    with read_database() as connection:
        row = connection.execute(
            "SELECT value FROM app_settings WHERE key = ?",
            (key,),
        ).fetchone()
    if row is None:
        return default
    return row["value"]


def _set_app_setting(key, value):
    with DATABASE_LOCK, database() as connection:
        connection.execute(
            "INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )


def get_offline_mode():
    with read_database() as connection:
        row = connection.execute("SELECT value FROM app_settings WHERE key = 'offline_mode'").fetchone()
    return row is None or str(row["value"]).lower() not in {"0", "false", "off"}


def set_offline_mode(value):
    if not isinstance(value, bool):
        raise ValueError("仅本地模式必须是布尔值")
    with DATABASE_LOCK, database() as connection:
        connection.execute(
            "INSERT INTO app_settings (key, value) VALUES ('offline_mode', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            ("true" if value else "false",),
        )
    return value


# ---------------------------------------------------------------------------
# Bybit market candles & perpetual symbol catalog (delegates to market_candle_store)
# ---------------------------------------------------------------------------

def validate_market_scope(symbol, interval, *, allow_catalog=False):
    return market_candle_store.validate_market_scope(
        symbol,
        interval,
        read_database=read_database,
        get_offline_mode=get_offline_mode,
        provider=MARKET_DATA_PROVIDER,
        allow_catalog=allow_catalog,
    )


def validate_review_market_scope(symbol, interval):
    validate_market_scope(symbol, interval, allow_catalog=True)


def missing_cached_ranges(symbol, interval, start_timestamp, end_timestamp):
    return market_candle_store.missing_cached_ranges(
        read_database, symbol, interval, start_timestamp, end_timestamp
    )


def cached_range_contains(symbol, interval, start_timestamp, end_timestamp):
    return market_candle_store.cached_range_contains(
        read_database, symbol, interval, start_timestamp, end_timestamp
    )


def fetch_market_candles(symbol, interval, start_timestamp, end_timestamp):
    return market_candle_store.fetch_market_candles(
        MARKET_DATA_PROVIDER, symbol, interval, start_timestamp, end_timestamp
    )


unrepaired_ranges = market_candle_store.unrepaired_ranges
remember_repaired_ranges = market_candle_store.remember_repaired_ranges
merge_market_cache_range = market_candle_store.merge_market_cache_range
market_fetch_lock = market_candle_store.market_fetch_lock
trailing_refresh_is_fresh = market_candle_store.trailing_refresh_is_fresh


def historical_missing_cached_ranges(symbol, interval, start_timestamp, end_timestamp):
    return market_candle_store.historical_missing_cached_ranges(
        read_database, symbol, interval, start_timestamp, end_timestamp
    )


def save_candles(symbol, interval, start_timestamp, end_timestamp, candles):
    return market_candle_store.save_candles(
        database, DATABASE_LOCK, symbol, interval, start_timestamp, end_timestamp, candles
    )


def fetch_and_save_candle_ranges(symbol, interval, ranges):
    return market_candle_store.fetch_and_save_candle_ranges(
        symbol,
        interval,
        ranges,
        fetch_candles=fetch_market_candles,
        save_candles_fn=save_candles,
    )


def list_candles(symbol, interval, start_timestamp, end_timestamp):
    return market_candle_store.list_candles(
        read_database, symbol, interval, start_timestamp, end_timestamp
    )


PA_SCANNER_SERVICE = PaScannerService(
    database=database,
    read_database=read_database,
    database_lock=DATABASE_LOCK,
    market_data_provider=MARKET_DATA_PROVIDER,
    get_offline_mode=get_offline_mode,
    interval_milliseconds=INTERVAL_MILLISECONDS,
    latest_closed_candle_timestamp=latest_closed_candle_timestamp,
    historical_missing_cached_ranges=historical_missing_cached_ranges,
    list_candles=list_candles,
    save_candles=save_candles,
)


def warm_up_market_provider():
    try:
        MARKET_DATA_PROVIDER.warm_up()
        print("[market] CCXT Bybit 市场信息预热完成", flush=True)
    except RuntimeError as error:
        print(f"[market] {error}", flush=True)
    warm_up_venue_market_providers()


def refresh_trailing_candles(symbol, interval, wait_for_lock=False, raise_on_error=False):
    return market_candle_store.refresh_trailing_candles(
        symbol,
        interval,
        fetch_candles=fetch_market_candles,
        save_candles_fn=save_candles,
        wait_for_lock=wait_for_lock,
        raise_on_error=raise_on_error,
    )


def schedule_trailing_refresh(symbol, interval, start_timestamp, end_timestamp):
    return market_candle_store.schedule_trailing_refresh(
        symbol,
        interval,
        start_timestamp,
        end_timestamp,
        needs_trailing_refresh=request_needs_trailing_refresh,
        refresh_trailing=refresh_trailing_candles,
    )


def load_candle_range(
    symbol,
    interval,
    start_timestamp,
    end_timestamp,
    offline=None,
    wait_for_refresh=False,
    require_complete=False,
):
    return market_candle_store.load_candle_range(
        symbol,
        interval,
        start_timestamp,
        end_timestamp,
        read_database=read_database,
        get_offline_mode=get_offline_mode,
        fetch_candles=fetch_market_candles,
        save_candles_fn=save_candles,
        list_candles_fn=list_candles,
        needs_trailing_refresh=request_needs_trailing_refresh,
        refresh_trailing=refresh_trailing_candles,
        offline=offline,
        wait_for_refresh=wait_for_refresh,
        require_complete=require_complete,
    )


def load_chart_candles(symbol, interval, anchor_timestamp):
    return market_candle_store.load_chart_candles(
        symbol,
        interval,
        anchor_timestamp,
        validate_review_market_scope=validate_review_market_scope,
        load_candle_range_fn=load_candle_range,
    )


def load_bitlang_trade_candles(symbol, interval, entry_timestamp, exit_timestamp):
    return market_candle_store.load_bitlang_trade_candles(
        symbol,
        interval,
        entry_timestamp,
        exit_timestamp,
        load_candle_range_fn=load_candle_range,
    )


def load_earlier_candles(symbol, interval, before_timestamp, limit):
    return market_candle_store.load_earlier_candles(
        symbol,
        interval,
        before_timestamp,
        limit,
        validate_review_market_scope=validate_review_market_scope,
        load_candle_range_fn=load_candle_range,
    )


def load_replay_candles(symbol, interval, cursor_timestamp, limit):
    return market_candle_store.load_replay_candles(
        symbol,
        interval,
        cursor_timestamp,
        limit,
        validate_review_market_scope=validate_review_market_scope,
        load_candle_range_fn=load_candle_range,
        list_candles_fn=list_candles,
    )


def load_later_candles(symbol, interval, after_timestamp, limit, cutoff_timestamp=None):
    return market_candle_store.load_later_candles(
        symbol,
        interval,
        after_timestamp,
        limit,
        cutoff_timestamp=cutoff_timestamp,
        validate_review_market_scope=validate_review_market_scope,
        load_candle_range_fn=load_candle_range,
    )


def get_all_symbols():
    return market_candle_store.get_all_symbols(read_database)


def search_perpetual_symbols(query_value, limit=20):
    return market_candle_store.search_perpetual_symbols(
        query_value,
        limit,
        read_database=read_database,
        get_offline_mode=get_offline_mode,
        provider=MARKET_DATA_PROVIDER,
    )


def add_custom_symbol(symbol_str):
    return market_candle_store.add_custom_symbol(
        symbol_str,
        database=database,
        database_lock=DATABASE_LOCK,
        fetch_candles=fetch_market_candles,
        save_candles_fn=save_candles,
    )


# ---------------------------------------------------------------------------
# Drawings & review sessions (delegates to drawing_store / ReviewSessionStore)
# ---------------------------------------------------------------------------

_validate_drawing_content = drawing_store.validate_drawing_content
_clean_bitlang_trade_id = drawing_store.clean_bitlang_trade_id
_ensure_position_drawing_scope_exists = drawing_store.ensure_position_drawing_scope_exists
_validate_bitlang_drawing_scope = drawing_store.validate_bitlang_drawing_scope


def validate_drawing(payload):
    return drawing_store.validate_chart_drawing(payload, validate_review_market_scope)


REVIEW_SESSIONS = ReviewSessionStore(
    database,
    DATABASE_LOCK,
    _validate_drawing_content,
    validate_review_market_scope,
    validate_cfd_scope,
    CFD_SYMBOLS.keys(),
    read_database_factory=read_database,
)

SIM_TRADING = SimTradingStore(database, read_database, DATABASE_LOCK)


def _review_session_path_parts(path):
    prefix = "/api/review-sessions/"
    if not path.startswith(prefix):
        return None
    parts = [unquote(part) for part in path[len(prefix):].split("/")]
    if not parts or any(not part or "/" in part for part in parts):
        return None
    return parts


def _sim_trading_path_parts(path):
    prefix = "/api/sim-trading/"
    if not path.startswith(prefix):
        return None
    parts = [unquote(part) for part in path[len(prefix):].split("/")]
    if not parts or any(not part or "/" in part for part in parts):
        return None
    return parts


def save_drawing(payload):
    return drawing_store.save_chart_drawing(
        database, DATABASE_LOCK, payload, validate_review_market_scope
    )


def replace_drawings(payload):
    return drawing_store.replace_chart_drawings(
        database, DATABASE_LOCK, payload, validate_review_market_scope
    )


def list_drawings(video_id, symbol, interval):
    return drawing_store.list_chart_drawings(
        read_database, video_id, symbol, interval, validate_review_market_scope
    )


def delete_drawings(query):
    return drawing_store.delete_chart_drawings(
        database, DATABASE_LOCK, query, validate_review_market_scope
    )


def _validate_position_drawing_scope(venue, position_id, symbol, interval):
    return drawing_store.validate_position_drawing_scope(
        venue, position_id, symbol, interval, default_venue=POSITION_REVIEW_VENUE
    )


def save_position_drawing(payload):
    return drawing_store.save_position_drawing(
        database, DATABASE_LOCK, payload, default_venue=POSITION_REVIEW_VENUE
    )


def list_position_drawings(venue, position_id, symbol, interval):
    return drawing_store.list_position_drawings(
        read_database, venue, position_id, symbol, interval, default_venue=POSITION_REVIEW_VENUE
    )


def replace_position_drawings(payload):
    return drawing_store.replace_position_drawings(
        database, DATABASE_LOCK, payload, default_venue=POSITION_REVIEW_VENUE
    )


def delete_position_drawings(query):
    return drawing_store.delete_position_drawings(
        database, DATABASE_LOCK, query, default_venue=POSITION_REVIEW_VENUE
    )


def save_bitlang_drawing(payload):
    return drawing_store.save_bitlang_drawing(database, DATABASE_LOCK, payload)


def list_bitlang_drawings(trade_id, symbol, interval):
    return drawing_store.list_bitlang_drawings(read_database, trade_id, symbol, interval)


def replace_bitlang_drawings(payload):
    return drawing_store.replace_bitlang_drawings(database, DATABASE_LOCK, payload)


def delete_bitlang_drawings(query):
    return drawing_store.delete_bitlang_drawings(database, DATABASE_LOCK, query)


# ---------------------------------------------------------------------------
# Legacy paper trades (retired from UI, historical records preserved)
# ---------------------------------------------------------------------------

def get_paper_trades(symbol=None):
    if symbol:
        validate_market_scope(symbol, "60")
    with read_database() as connection:
        if symbol:
            rows = connection.execute(
                "SELECT * FROM paper_trades WHERE symbol = ? ORDER BY created_at DESC",
                (symbol,),
            ).fetchall()
        else:
            rows = connection.execute(
                "SELECT * FROM paper_trades ORDER BY created_at DESC"
            ).fetchall()
    return [dict(row) for row in rows]


def save_paper_trade(payload):
    if not isinstance(payload, dict):
        raise ValueError("模拟订单数据格式无效")
    trade_id = str(payload.get("id", "")).strip() or f"trade_{int(time.time()*1000)}"
    video_id = str(payload.get("videoId", "__global__")).strip()
    symbol = str(payload.get("symbol", "")).strip().upper()
    interval = str(payload.get("interval", "60")).strip()
    direction = str(payload.get("direction", "LONG")).strip().upper()
    entry_price = float(payload.get("entryPrice", 0))
    tp_price = float(payload.get("tpPrice", 0))
    sl_price = float(payload.get("slPrice", 0))
    status = str(payload.get("status", "OPEN")).strip().upper()
    now = datetime.now().astimezone().isoformat()
    created_at = str(payload.get("createdAt") or now)
    closed_at = payload.get("closedAt")

    validate_market_scope(symbol, interval)
    if not re.match(r"^[A-Za-z0-9_-]{1,100}$", trade_id):
        raise ValueError("模拟订单 ID 无效")
    if not video_id or "/" in video_id or len(video_id) > 100:
        raise ValueError("视频 ID 无效")
    if direction not in {"LONG", "SHORT"}:
        raise ValueError("交易方向必须为 LONG 或 SHORT")
    if status not in {"OPEN", "WIN", "LOSS"}:
        raise ValueError("交易状态无效")
    if not all(math.isfinite(value) and value > 0 for value in (entry_price, tp_price, sl_price)):
        raise ValueError("开仓价、止盈价和止损价必须大于 0")
    if direction == "LONG" and not (tp_price > entry_price > sl_price):
        raise ValueError("做多订单必须满足：止盈价 > 开仓价 > 止损价")
    if direction == "SHORT" and not (tp_price < entry_price < sl_price):
        raise ValueError("做空订单必须满足：止盈价 < 开仓价 < 止损价")
    rr_ratio = round(abs(tp_price - entry_price) / abs(entry_price - sl_price), 2)
    if not math.isfinite(rr_ratio) or rr_ratio <= 0 or rr_ratio > 100:
        raise ValueError("盈亏比必须在 0–100 之间")
    pnl_r = 0 if status == "OPEN" else rr_ratio if status == "WIN" else -1.0
    try:
        created_datetime = datetime.fromisoformat(created_at.replace("Z", "+00:00"))
        if created_datetime.utcoffset() is None:
            raise ValueError("模拟订单时间必须包含时区")
        if closed_at:
            closed_at = str(closed_at)
            closed_datetime = datetime.fromisoformat(closed_at.replace("Z", "+00:00"))
            if closed_datetime.utcoffset() is None:
                raise ValueError("模拟订单时间必须包含时区")
    except ValueError as error:
        raise ValueError("模拟订单时间格式无效") from error
    if status == "OPEN":
        closed_at = None
    elif not closed_at:
        closed_at = now

    with DATABASE_LOCK, database() as connection:
        connection.execute(
            """INSERT INTO paper_trades
               (id, video_id, symbol, interval, direction, entry_price, tp_price, sl_price, rr_ratio, status, pnl_r, created_at, closed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 status = excluded.status, pnl_r = excluded.pnl_r, closed_at = excluded.closed_at""",
            (
                trade_id, video_id, symbol, interval, direction, entry_price,
                tp_price, sl_price, rr_ratio, status, pnl_r, created_at, closed_at,
            ),
        )
    return {
        "id": trade_id, "videoId": video_id, "symbol": symbol, "interval": interval,
        "direction": direction, "entryPrice": entry_price, "tpPrice": tp_price,
        "slPrice": sl_price, "rrRatio": rr_ratio, "status": status, "pnlR": pnl_r,
        "createdAt": created_at, "closedAt": closed_at,
    }


def delete_paper_trades(trade_id=None):
    if not trade_id:
        raise ValueError("删除模拟订单时必须提供订单 ID")
    if trade_id and not re.match(r"^[A-Za-z0-9_-]{1,100}$", trade_id):
        raise ValueError("模拟订单 ID 无效")
    with DATABASE_LOCK, database() as connection:
        connection.execute("DELETE FROM paper_trades WHERE id = ?", (trade_id,))
    return True


# ---------------------------------------------------------------------------
# Credentials, Exness & position review store (delegates to position_review_store)
# ---------------------------------------------------------------------------

def _fernet():
    return position_review_store.build_fernet(RUN_DIR, CREDENTIAL_KEY_FILE, CREDENTIAL_LOCK)


def _encrypt_secret(value):
    return position_review_store.encrypt_secret(_fernet, value)


def _decrypt_secret(value):
    return position_review_store.decrypt_secret(_fernet, value)


EXNESS_MARKET_PROVIDER = ExnessMarketDataProvider()


def _exness_settings():
    return position_review_store.read_exness_settings(read_database)


def get_exness_connection_state(settings=None):
    return position_review_store.get_exness_connection_state(read_database, settings=settings)


def load_exness_credentials():
    return position_review_store.load_exness_credentials(read_database, _decrypt_secret)


def save_exness_connection(payload):
    return position_review_store.save_exness_connection(
        payload,
        database=database,
        read_database=read_database,
        database_lock=DATABASE_LOCK,
        credential_lock=CREDENTIAL_LOCK,
        exness_market_provider=EXNESS_MARKET_PROVIDER,
        encrypt_fn=_encrypt_secret,
    )


def get_exness_supported_symbols(*, refresh=False, offline=False):
    state = get_exness_connection_state()
    if not state["configured"]:
        return False, frozenset()
    scope = state["marketKey"]
    if not offline:
        try:
            return True, EXNESS_MARKET_PROVIDER.fetch_instruments(
                load_exness_credentials(), force_refresh=refresh
            )
        except (RuntimeError, ValueError):
            pass
    cached = EXNESS_MARKET_PROVIDER.instruments_cache.get(scope)
    if cached:
        return True, cached[1]
    with read_database() as connection:
        rows = connection.execute(
            "SELECT DISTINCT symbol FROM exness_market_candles WHERE scope = ?",
            (scope,),
        ).fetchall()
    return True, frozenset(row["symbol"] for row in rows)


EXNESS_REPLAY = ExnessReplayData(
    database,
    DATABASE_LOCK,
    EXNESS_MARKET_PROVIDER,
    load_exness_credentials,
    read_database=read_database,
)


def bitget_credentials_configured():
    return position_review_store.bitget_credentials_configured(_app_setting)


def save_bitget_credentials(payload):
    return position_review_store.save_bitget_credentials(
        payload,
        database=database,
        database_lock=DATABASE_LOCK,
        credential_lock=CREDENTIAL_LOCK,
        encrypt_fn=_encrypt_secret,
        invalidate_provider=_invalidate_venue_provider,
    )


def load_bitget_credentials():
    return position_review_store.load_bitget_credentials(read_database, _decrypt_secret)


def gate_credentials_configured(venue="gate"):
    return position_review_store.gate_credentials_configured(_app_setting, venue=venue)


def save_gate_credentials(payload, venue="gate"):
    return position_review_store.save_gate_credentials(
        payload,
        venue=venue,
        database=database,
        database_lock=DATABASE_LOCK,
        credential_lock=CREDENTIAL_LOCK,
        encrypt_fn=_encrypt_secret,
        load_gate_credentials_fn=load_gate_credentials,
        invalidate_provider=_invalidate_venue_provider,
    )


def load_gate_credentials(venue="gate"):
    return position_review_store.load_gate_credentials(read_database, _decrypt_secret, venue=venue)


def save_position_review_credentials(payload):
    return position_review_store.save_position_review_credentials(
        payload,
        save_bitget_fn=save_bitget_credentials,
        save_gate_fn=save_gate_credentials,
    )


_upsert_exchange_position = position_review_store.upsert_exchange_position
_migrate_open_annotations = position_review_store.migrate_open_annotations
_upsert_position_fill = position_review_store.upsert_position_fill
_delete_unannotated_stale_open_positions = (
    position_review_store.delete_unannotated_stale_open_positions
)
_persist_venue_sync = position_review_store.persist_venue_sync
_read_position_tags = position_review_store.read_position_tags
_ensure_position_exists = position_review_store.ensure_position_exists
_read_position_review = position_review_store.read_position_review

EXNESS_IMPORTER = ExnessImporter(
    ROOT / "data" / "exness",
    database,
    DATABASE_LOCK,
    _upsert_exchange_position,
    enabled=lambda: not get_exness_connection_state()["configured"],
    read_database=read_database,
)
EXNESS_POSITION_SYNC = ExnessPositionSync(
    database,
    DATABASE_LOCK,
    EXNESS_MARKET_PROVIDER,
    load_exness_credentials,
    _upsert_exchange_position,
    read_database=read_database,
)


def _sync_position_review(venue=None, full=False):
    return position_review_store.sync_position_review_unlocked(
        venue=venue,
        full=full,
        database=database,
        database_lock=DATABASE_LOCK,
        get_app_setting=_app_setting,
        bitget_ready=bitget_credentials_configured(),
        gate_ready=gate_credentials_configured(),
        cfd_ready=gate_credentials_configured("gate-cfd"),
        exness_ready=get_exness_connection_state()["configured"],
        venue_position_provider_fn=venue_position_provider,
        load_gate_credentials_fn=load_gate_credentials,
        gate_cfd_provider_cls=GateCfdPositionProvider,
        exness_position_sync=EXNESS_POSITION_SYNC,
        get_state_fn=get_position_review_state,
    )


def sync_position_review(payload=None):
    payload = payload if isinstance(payload, dict) else {}
    venue = str(payload.get("venue") or "").strip().lower() or None
    if venue is not None and venue not in {"bitget", "gate", "gate-cfd", "exness"}:
        raise ValueError("不支持的同步平台")
    full = bool(payload.get("full", False))
    if not POSITION_SYNC_LOCK.acquire(blocking=False):
        raise SyncInProgressError("仓位同步正在进行，请稍后再试")
    try:
        return _sync_position_review(venue=venue, full=full)
    finally:
        POSITION_SYNC_LOCK.release()


def list_position_tags():
    return position_review_store.list_position_tags(read_database)


def create_position_tag(name):
    return position_review_store.create_position_tag(database, DATABASE_LOCK, name)


def delete_position_tag(tag_id):
    return position_review_store.delete_position_tag(database, DATABASE_LOCK, tag_id)


def save_position_note(payload):
    return position_review_store.save_position_note(database, DATABASE_LOCK, payload)


def save_position_tag_map(payload):
    return position_review_store.save_position_tag_map(database, DATABASE_LOCK, payload)


def list_position_review():
    return position_review_store.list_position_review(read_database)


def get_position_review_state():
    return position_review_store.get_position_review_state(read_database, EXNESS_IMPORTER)


# ---------------------------------------------------------------------------
# Bitlang trade review annotations (delegates to annotations_store)
# ---------------------------------------------------------------------------

def _read_bitlang_tags(connection):
    return annotations_store.read_tags(connection, "bitlang_trade_tags")


def get_bitlang_review_state():
    with read_database() as connection:
        notes_rows = connection.execute(
            "SELECT trade_id, note FROM bitlang_trade_notes"
        ).fetchall()
        tags = _read_bitlang_tags(connection)
        map_rows = connection.execute(
            "SELECT trade_id, tag_id FROM bitlang_trade_tag_map ORDER BY tag_id"
        ).fetchall()
    notes = {row["trade_id"]: row["note"] for row in notes_rows}
    tag_map = {}
    for row in map_rows:
        tag_map.setdefault(row["trade_id"], []).append(row["tag_id"])
    return {"notes": notes, "tags": tags, "tagMap": tag_map}


def save_bitlang_note(payload):
    trade_id = _clean_bitlang_trade_id(payload.get("tradeId"))
    note = payload.get("note") or ""
    return annotations_store.upsert_or_delete_note(
        database,
        DATABASE_LOCK,
        "bitlang_trade_notes",
        ("trade_id",),
        (trade_id,),
        note,
    )


def create_bitlang_tag(name):
    return annotations_store.create_tag(database, DATABASE_LOCK, "bitlang_trade_tags", name, TAG_COLORS)


def delete_bitlang_tag(tag_id):
    return annotations_store.delete_tag(
        database, DATABASE_LOCK, "bitlang_trade_tags", "bitlang_trade_tag_map", tag_id
    )


def save_bitlang_tag_map(payload):
    trade_id = _clean_bitlang_trade_id(payload.get("tradeId"))
    return annotations_store.replace_tag_map(
        database,
        DATABASE_LOCK,
        "bitlang_trade_tags",
        "bitlang_trade_tag_map",
        ("trade_id",),
        (trade_id,),
        payload.get("tagIds") or [],
    )


# ---------------------------------------------------------------------------
# Venue market candles & cache audit (delegates to venue_candle_store)
# ---------------------------------------------------------------------------

venue_market_fetch_lock = venue_candle_store.venue_market_fetch_lock
merge_venue_market_cache_range = venue_candle_store.merge_venue_market_cache_range
_invalidate_venue_provider = venue_candle_store.invalidate_venue_provider
_exness_reference_symbol = venue_candle_store.exness_reference_symbol
_exness_reference_batch = venue_candle_store.exness_reference_batch


def resolve_position_candle_venue(symbol, preferred_venue=None):
    return venue_candle_store.resolve_position_candle_venue(
        symbol, preferred_venue, market_data_provider=MARKET_DATA_PROVIDER
    )


def missing_venue_cached_ranges(venue, symbol, interval, start_timestamp, end_timestamp):
    return venue_candle_store.missing_venue_cached_ranges(
        read_database, venue, symbol, interval, start_timestamp, end_timestamp
    )


def save_venue_candles(venue, symbol, interval, start_timestamp, end_timestamp, candles):
    return venue_candle_store.save_venue_candles(
        database, DATABASE_LOCK, venue, symbol, interval, start_timestamp, end_timestamp, candles
    )


def list_venue_candles(venue, symbol, interval, start_timestamp, end_timestamp):
    return venue_candle_store.list_venue_candles(
        read_database, venue, symbol, interval, start_timestamp, end_timestamp
    )


def venue_position_provider(venue):
    return venue_candle_store.venue_position_provider(
        venue,
        load_gate_credentials_fn=load_gate_credentials,
        load_bitget_credentials_fn=load_bitget_credentials,
    )


def warm_up_venue_market_providers():
    return venue_candle_store.warm_up_venue_market_providers(
        gate_configured=gate_credentials_configured,
        bitget_configured=bitget_credentials_configured,
        venue_position_provider_fn=venue_position_provider,
    )


def _fallback_candle_provider(venue):
    return venue_position_provider(venue)


def load_venue_candle_range(venue, symbol, interval, start_timestamp, end_timestamp):
    return venue_candle_store.load_venue_candle_range(
        venue,
        symbol,
        interval,
        start_timestamp,
        end_timestamp,
        database=database,
        read_database=read_database,
        database_lock=DATABASE_LOCK,
        provider_factory=_fallback_candle_provider,
    )


def _exness_native_symbol(symbol):
    return venue_candle_store.exness_native_symbol(read_database, symbol)


def load_position_review_edge_candles(
    symbol, interval, preferred_venue, *, before=None, after=None, limit=500, retry=False
):
    return venue_candle_store.load_position_review_edge_candles(
        symbol,
        interval,
        preferred_venue,
        before=before,
        after=after,
        limit=limit,
        retry=retry,
        read_database=read_database,
        get_offline_mode=get_offline_mode,
        cfd_replay=CFD_REPLAY,
        exness_replay=EXNESS_REPLAY,
    )


def load_position_review_candles(
    symbol, interval, entry_timestamp, exit_timestamp, preferred_venue=None, *, retry=False
):
    return venue_candle_store.load_position_review_candles(
        symbol,
        interval,
        entry_timestamp,
        exit_timestamp,
        preferred_venue,
        retry=retry,
        read_database=read_database,
        get_offline_mode=get_offline_mode,
        market_data_provider=MARKET_DATA_PROVIDER,
        cfd_replay=CFD_REPLAY,
        exness_replay=EXNESS_REPLAY,
        load_candle_range_fn=load_candle_range,
        load_venue_candle_range_fn=load_venue_candle_range,
    )


def audit_venue_market_cache(sample_limit=200):
    return venue_candle_store.audit_venue_market_cache(read_database, sample_limit=sample_limit)


# ---------------------------------------------------------------------------
# Videos, workspace settings & storage administration
# ---------------------------------------------------------------------------

def refresh_learning_videos(payload=None):
    payload = payload if isinstance(payload, dict) else {}
    source_url = str(payload.get("sourceUrl") or "").strip() or None
    template = str(payload.get("template") or "").strip().lower() or None
    if template and template != "tia":
        raise ValueError("未知的示例模板")
    if not VIDEO_REFRESH_LOCK.acquire(blocking=False):
        raise SyncInProgressError("视频清单正在刷新，请稍后再试")
    try:
        result = video_catalog.refresh_video_catalog(
            ROOT,
            source_url=source_url,
            template=template,
        )
        response = {
            "ok": True,
            "total": result["total"],
            "added": result["added"],
            "removed": result.get("removed", 0),
            "replaced": bool(result.get("replaced")),
            "latestDate": result["latestDate"],
            "source": result.get("source"),
        }
        if result.get("warning"):
            response["warning"] = result["warning"]
        return response
    finally:
        VIDEO_REFRESH_LOCK.release()


def get_storage_summary():
    return storage_admin.get_storage_summary(DATABASE_FILE, read_database, STATE_FILE)


def export_workspace_backup():
    return storage_admin.export_user_backup(read_database, load_state, CREDENTIAL_KEY_FILE)


def _invalidate_all_exchange_providers():
    for venue in ("bitget", "gate", "gate-cfd"):
        _invalidate_venue_provider(venue)


def restore_workspace_backup(payload):
    return storage_admin.restore_user_backup(
        payload,
        database,
        DATABASE_LOCK,
        _encrypt_secret,
        load_learning_state=load_state,
        save_learning_state=_save_state_atomic,
        invalidate_providers=_invalidate_all_exchange_providers,
    )


def _clear_runtime_candle_caches(targets):
    if "bybit" in targets:
        MARKET_TRAILING_REFRESH_AT.clear()
        MARKET_TRAILING_REFRESH_BOUNDARY.clear()
        MARKET_RANGE_REPAIR_AT.clear()
    if "cfd" in targets:
        CFD_REPLAY.live_ranges.clear()
        CFD_REPLAY.confirmed_breaks.clear()
    if "exness" in targets:
        EXNESS_REPLAY.live_fetched_at.clear()


def cleanup_workspace_storage(payload):
    if not isinstance(payload, dict):
        raise ValueError("清理请求格式无效")
    targets = payload.get("targets")
    vacuum = bool(payload.get("vacuum", True))
    return storage_admin.cleanup_storage_caches(
        DATABASE_FILE,
        database,
        DATABASE_LOCK,
        targets,
        vacuum=vacuum,
        on_cleared=_clear_runtime_candle_caches,
    )


def get_workspace_settings():
    invites = workspace_config.resolve_invite_urls(
        ROOT,
        stored_gate=_app_setting("invite_gate_url", "") or "",
        stored_bitget=_app_setting("invite_bitget_url", "") or "",
    )
    stored_proxy = (_app_setting("http_proxy", "") or "").strip()
    return {
        "invites": invites,
        "videoSource": video_catalog.describe_catalog_source(ROOT),
        "proxy": {
            "url": stored_proxy,
            "effectiveUrl": workspace_config.effective_proxy_url(),
        },
    }


def save_invite_urls(payload):
    if not isinstance(payload, dict):
        raise ValueError("邀请链接格式无效")
    gate = workspace_config.normalize_invite_url(payload.get("gate"), "Gate")
    bitget = workspace_config.normalize_invite_url(payload.get("bitget"), "Bitget")
    _set_app_setting("invite_gate_url", gate)
    _set_app_setting("invite_bitget_url", bitget)
    return get_workspace_settings()


def save_proxy_setting(payload):
    if not isinstance(payload, dict):
        raise ValueError("代理配置格式无效")
    proxy_url = workspace_config.normalize_proxy_url(payload.get("url"))
    _set_app_setting("http_proxy", proxy_url)
    workspace_config.set_runtime_proxy(proxy_url)
    MARKET_DATA_PROVIDER.apply_proxy(proxy_url)
    _invalidate_all_exchange_providers()
    return get_workspace_settings()


def test_proxy_setting(payload=None):
    payload = payload if isinstance(payload, dict) else {}
    raw_url = payload.get("url")
    return workspace_config.test_proxy_connectivity(raw_url if raw_url is not None else None)


# ---------------------------------------------------------------------------
# HTTP routing & server entry point
# ---------------------------------------------------------------------------

class StudyHandler(BaseHTTPRequestHandler):
    def _request_operation(self):
        # The default access log includes the entire request line, including queries.
        try:
            path = urlparse(getattr(self, "path", "")).path
        except ValueError:
            path = ""
        return f"{self.command or '-'} {path or '-'}"

    def log_request(self, code="-", size="-"):
        if isinstance(code, HTTPStatus):
            code = code.value
        self.log_message("%s status=%s", self._request_operation(), code)

    def send_error(self, code, message=None, explain=None):
        # Parser errors can contain the raw request line and precede self.headers.
        self.close_connection = True
        error = {
            HTTPStatus.NOT_FOUND: "接口不存在",
            HTTPStatus.NOT_IMPLEMENTED: "不支持该请求方法",
            HTTPStatus.REQUEST_URI_TOO_LONG: "请求地址过长",
            HTTPStatus.REQUEST_HEADER_FIELDS_TOO_LARGE: "请求头过大",
            HTTPStatus.HTTP_VERSION_NOT_SUPPORTED: "不支持该 HTTP 版本",
        }.get(code, "请求格式无效")
        return self.send_json(code, {"error": error})

    def handle_one_request(self):
        self._request_started_at = time.perf_counter()
        return super().handle_one_request()

    def do_GET(self):
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        if parsed.path == "/api/strategy/vwap":
            from vwap_strategy.service import review
            try:
                result = review(query, get_offline_mode())
            except (ValueError, RuntimeError) as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
            except (OSError, IndexError, TypeError):
                return self.send_json(HTTPStatus.BAD_GATEWAY, {"error": "Binance 现货行情读取失败，请检查网络或代理后重试。"})
            return self.send_json(HTTPStatus.OK, result)
        if parsed.path == "/api/performance":
            return self.send_json(HTTPStatus.OK, performance_snapshot())
        if parsed.path == "/api/storage/summary":
            return self.send_json(HTTPStatus.OK, get_storage_summary())
        if parsed.path == "/api/storage/export":
            return self.send_json(HTTPStatus.OK, export_workspace_backup())
        if parsed.path == "/":
            self.send_response(HTTPStatus.TEMPORARY_REDIRECT)
            self.send_header("Location", f"http://127.0.0.1:{WEB_PORT}/")
            self.end_headers()
            return
        if parsed.path == "/api/health":
            return self.send_json(
                HTTPStatus.OK,
                {
                    "service": "tiabtc-learning-workspace",
                    "version": API_VERSION,
                    "capabilities": [
                        "learning",
                        "marketReplay",
                        "gateCfdReplay",
                        "bitlangTradeReview",
                        "oneMinuteCandles",
                        "resilientBybitFetch",
                        "ccxtBybitMarketData",
                        "gapAwareMarketCache",
                        "apiOnlyBackend",
                        "warmCcxtMarkets",
                        "perpetualSymbolSearch",
                        "positionReview",
                        "gateCfdPositionReview",
                        "affiliateInvites",
                        "genericVideoImport",
                        "reviewSessions",
                        "tradeCanvasDrawings",
                        "simTrading",
                    ],
                },
            )
        if parsed.path == "/api/sim-trading/state":
            return self.send_json(HTTPStatus.OK, SIM_TRADING.get_state())
        sim_parts = _sim_trading_path_parts(parsed.path)
        if sim_parts is not None and len(sim_parts) == 2 and sim_parts[0] == "records":
            try:
                return self.send_json(HTTPStatus.OK, SIM_TRADING.get_record(sim_parts[1]))
            except SimTradingNotFoundError as error:
                return self.send_json(HTTPStatus.NOT_FOUND, {"error": str(error)})
            except ValueError as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        if parsed.path == "/api/review-sessions":
            try:
                market = query.get("market", [None])[0]
                if market is None:
                    raise ValueError("必须指定复盘市场类型")
                return self.send_json(
                    HTTPStatus.OK,
                    {"sessions": REVIEW_SESSIONS.list_sessions(market)},
                )
            except ValueError as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        review_session_parts = _review_session_path_parts(parsed.path)
        if review_session_parts is not None:
            try:
                if len(review_session_parts) == 1:
                    return self.send_json(
                        HTTPStatus.OK,
                        REVIEW_SESSIONS.get_session(review_session_parts[0]),
                    )
                if len(review_session_parts) == 2 and review_session_parts[1] == "drawings":
                    return self.send_json(
                        HTTPStatus.OK,
                        {"drawings": REVIEW_SESSIONS.list_drawings(review_session_parts[0])},
                    )
            except ReviewSessionNotFoundError as error:
                return self.send_json(HTTPStatus.NOT_FOUND, {"error": str(error)})
        if parsed.path == "/api/cfd/symbols":
            refresh = query.get("refresh", [""])[0] == "1"
            offline = get_offline_mode()
            payload = CFD_CATALOG.get(refresh=refresh, offline=offline)
            exness_configured, exness_instruments = get_exness_supported_symbols(
                refresh=refresh, offline=offline
            )
            symbols = [
                {**item, "exnessSupported": item["symbol"] in exness_instruments}
                for item in payload["symbols"]
            ]
            return self.send_json(
                HTTPStatus.OK,
                {**payload, "exnessConfigured": exness_configured, "symbols": symbols},
            )
        if parsed.path == "/api/cfd/verify-gap":
            try:
                source = (query.get("source", ["gate"])[0] or "gate").strip().lower()
                if source not in {"gate", "exness"}:
                    raise ValueError("不支持的全球市场数据源")
                symbol = query.get("symbol", [""])[0]
                interval = query.get("interval", [""])[0]
                left = int(query.get("left", ["0"])[0])
                right = int(query.get("right", ["0"])[0])
                if source == "exness":
                    validate_cfd_scope(symbol, interval)
                    recovered = EXNESS_REPLAY.verify_gap(
                        symbol, interval, left, right, offline=get_offline_mode()
                    )
                else:
                    recovered = CFD_REPLAY.verify_gap(
                        symbol, interval, left, right, offline=get_offline_mode()
                    )
                return self.send_json(HTTPStatus.OK, {"candles": recovered, "confirmedBreak": not recovered})
            except ValueError as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
            except RuntimeError as error:
                return self.send_json(HTTPStatus.BAD_GATEWAY, {"error": str(error)})
        if parsed.path == "/api/cfd/candles":
            try:
                def optional_time(name):
                    value = query.get(name, [""])[0]
                    return int(value) if value else None
                source = (query.get("source", ["gate"])[0] or "gate").strip().lower()
                if source not in {"gate", "exness"}:
                    raise ValueError("不支持的全球市场数据源")
                symbol = query.get("symbol", [""])[0]
                interval = query.get("interval", [""])[0]
                kwargs = dict(
                    anchor=optional_time("anchor"), before=optional_time("before"),
                    after=optional_time("after"), replay_cursor=optional_time("replayCursor"),
                    cutoff=optional_time("cutoff"), limit=int(query.get("limit", ["500"])[0]),
                    offline=get_offline_mode(),
                )
                if source == "exness":
                    validate_cfd_scope(symbol, interval)
                    payload = EXNESS_REPLAY.load(symbol, interval, **kwargs)
                else:
                    payload = CFD_REPLAY.load(symbol, interval, **kwargs)
                return self.send_json(HTTPStatus.OK, payload)
            except ValueError as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
            except RuntimeError as error:
                return self.send_json(HTTPStatus.BAD_GATEWAY, {"error": str(error)})
        if parsed.path == "/api/cfd/drawings":
            try:
                drawings = CFD_REPLAY.list_drawings(
                    query.get("symbol", [""])[0], query.get("interval", [""])[0]
                )
                return self.send_json(HTTPStatus.OK, {"drawings": drawings})
            except ValueError as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        if parsed.path == "/api/symbols/search":
            try:
                limit = int(query.get("limit", ["20"])[0])
                return self.send_json(
                    HTTPStatus.OK,
                    search_perpetual_symbols(query.get("q", [""])[0], limit),
                )
            except ValueError as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        if parsed.path == "/api/symbols":
            self.send_json(HTTPStatus.OK, {"symbols": get_all_symbols()})
            return
        if parsed.path == "/api/paper-trades":
            try:
                symbol = query.get("symbol", [""])[0]
                return self.send_json(HTTPStatus.OK, {"trades": get_paper_trades(symbol)})
            except ValueError as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        if parsed.path == "/api/scanner/state":
            return self.send_json(HTTPStatus.OK, PA_SCANNER_SERVICE.get_scanner_state())
        if parsed.path == "/api/state":
            return self.send_json(HTTPStatus.OK, load_state())
        if parsed.path == "/api/chart/config":
            return self.send_json(
                HTTPStatus.OK,
                {"offlineMode": get_offline_mode()},
            )
        if parsed.path == "/api/settings":
            return self.send_json(HTTPStatus.OK, get_workspace_settings())
        if parsed.path == "/api/videos/source":
            return self.send_json(
                HTTPStatus.OK, video_catalog.describe_catalog_source(ROOT)
            )
        if parsed.path == "/api/bitlang-review":
            return self.send_json(HTTPStatus.OK, get_bitlang_review_state())
        if parsed.path == "/api/bitlang-review/drawings":
            try:
                drawings = list_bitlang_drawings(
                    query.get("tradeId", [""])[0],
                    query.get("symbol", [""])[0],
                    query.get("interval", [""])[0],
                )
                return self.send_json(HTTPStatus.OK, {"drawings": drawings})
            except ValueError as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        if parsed.path == "/api/bitlang/candles":
            try:
                symbol = query.get("symbol", [""])[0]
                interval = query.get("interval", [""])[0]
                entry = int(query.get("entry", ["0"])[0])
                exit_timestamp = int(query.get("exit", ["0"])[0])
                return self.send_json(
                    HTTPStatus.OK,
                    load_bitlang_trade_candles(
                        symbol,
                        interval,
                        entry,
                        exit_timestamp,
                    ),
                )
            except ValueError as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
            except RuntimeError as error:
                return self.send_json(HTTPStatus.BAD_GATEWAY, {"error": str(error)})
        if parsed.path == "/api/position-review/exness-import":
            return self.send_json(HTTPStatus.OK, EXNESS_IMPORTER.scan(force=False))
        if parsed.path == "/api/position-review/exness-connection":
            return self.send_json(HTTPStatus.OK, get_exness_connection_state())
        if parsed.path == "/api/position-review":
            return self.send_json(HTTPStatus.OK, get_position_review_state())
        if parsed.path == "/api/position-review/cache-audit":
            return self.send_json(HTTPStatus.OK, audit_venue_market_cache())
        if parsed.path == "/api/position-review/candles":
            try:
                symbol = query.get("symbol", [""])[0]
                interval = query.get("interval", [""])[0]
                entry = int(query.get("entry", ["0"])[0])
                exit_timestamp = int(query.get("exit", ["0"])[0])
                preferred_venue = query.get("venue", [""])[0]
                retry = query.get("retry", ["0"])[0] == "1"
                if preferred_venue in {"exness", "gate-cfd"} and ("before" in query or "after" in query):
                    return self.send_json(
                        HTTPStatus.OK,
                        load_position_review_edge_candles(
                            symbol,
                            interval,
                            preferred_venue,
                            before=int(query["before"][0]) if "before" in query else None,
                            after=int(query["after"][0]) if "after" in query else None,
                            limit=int(query.get("limit", ["500"])[0]),
                            retry=retry,
                        ),
                    )
                return self.send_json(
                    HTTPStatus.OK,
                    load_position_review_candles(
                        symbol,
                        interval,
                        entry,
                        exit_timestamp,
                        preferred_venue,
                        retry=retry,
                    ),
                )
            except ValueError as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
            except RuntimeError as error:
                return self.send_json(HTTPStatus.BAD_GATEWAY, {"error": str(error)})
        if parsed.path == "/api/position-review/drawings":
            try:
                drawings = list_position_drawings(
                    query.get("venue", [POSITION_REVIEW_VENUE])[0],
                    query.get("positionId", [""])[0],
                    query.get("symbol", [""])[0],
                    query.get("interval", [""])[0],
                )
                return self.send_json(HTTPStatus.OK, {"drawings": drawings})
            except ValueError as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        if parsed.path == "/api/chart/candles":
            try:
                symbol = query.get("symbol", [""])[0]
                interval = query.get("interval", [""])[0]
                before = query.get("before", [""])[0]
                after = query.get("after", [""])[0]
                replay_cursor = query.get("replayCursor", [""])[0]
                if before:
                    limit = int(query.get("limit", ["1000"])[0])
                    return self.send_json(
                        HTTPStatus.OK,
                        load_earlier_candles(symbol, interval, int(before), limit),
                    )
                if after:
                    limit = int(query.get("limit", ["1000"])[0])
                    cutoff = query.get("cutoff", [""])[0]
                    return self.send_json(
                        HTTPStatus.OK,
                        load_later_candles(
                            symbol,
                            interval,
                            int(after),
                            limit,
                            int(cutoff) if cutoff else None,
                        ),
                    )
                if replay_cursor:
                    limit = int(query.get("limit", ["1000"])[0])
                    return self.send_json(
                        HTTPStatus.OK,
                        load_replay_candles(symbol, interval, int(replay_cursor), limit),
                    )
                anchor = int(query.get("anchor", ["0"])[0])
                return self.send_json(HTTPStatus.OK, load_chart_candles(symbol, interval, anchor))
            except ValueError as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
            except RuntimeError as error:
                return self.send_json(HTTPStatus.BAD_GATEWAY, {"error": str(error)})
        if parsed.path == "/api/chart/drawings":
            try:
                drawings = list_drawings(
                    query.get("videoId", [""])[0],
                    query.get("symbol", [""])[0],
                    query.get("interval", [""])[0],
                )
                return self.send_json(HTTPStatus.OK, {"drawings": drawings})
            except ValueError as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        return self.send_error(HTTPStatus.NOT_FOUND)

    def do_POST(self):
        parsed = urlparse(self.path)
        try:
            max_body_bytes = 32 * 1024 * 1024 if parsed.path == "/api/storage/restore" else 4 * 1024 * 1024
            payload = self.read_json_body(max_bytes=max_body_bytes)
            if parsed.path == "/api/sim-trading/settings":
                return self.send_json(HTTPStatus.OK, SIM_TRADING.update_settings(payload))
            if parsed.path == "/api/sim-trading/orders":
                return self.send_json(HTTPStatus.OK, SIM_TRADING.place_order(payload))
            if parsed.path == "/api/sim-trading/settle":
                return self.send_json(HTTPStatus.OK, SIM_TRADING.settle(payload))
            if parsed.path == "/api/sim-trading/records":
                return self.send_json(HTTPStatus.CREATED, SIM_TRADING.save_record(payload))
            if parsed.path == "/api/sim-trading/reset":
                return self.send_json(HTTPStatus.OK, SIM_TRADING.reset_account())
            sim_parts = _sim_trading_path_parts(parsed.path)
            if sim_parts is not None and len(sim_parts) == 3:
                if sim_parts[0] == "orders" and sim_parts[2] == "cancel":
                    return self.send_json(HTTPStatus.OK, SIM_TRADING.cancel_order(sim_parts[1]))
                if sim_parts[0] == "orders" and sim_parts[2] == "modify":
                    return self.send_json(
                        HTTPStatus.OK,
                        SIM_TRADING.modify_order(sim_parts[1], payload),
                    )
                if sim_parts[0] == "positions" and sim_parts[2] == "modify":
                    return self.send_json(
                        HTTPStatus.OK,
                        SIM_TRADING.modify_position(sim_parts[1], payload),
                    )
                if sim_parts[0] == "positions" and sim_parts[2] == "close":
                    return self.send_json(
                        HTTPStatus.OK,
                        SIM_TRADING.close_position(sim_parts[1], payload),
                    )
            if parsed.path == "/api/review-sessions":
                return self.send_json(HTTPStatus.CREATED, REVIEW_SESSIONS.create_session(payload))
            review_session_parts = _review_session_path_parts(parsed.path)
            if (
                review_session_parts is not None
                and len(review_session_parts) == 2
                and review_session_parts[1] == "drawings"
            ):
                return self.send_json(
                    HTTPStatus.OK,
                    REVIEW_SESSIONS.save_drawing(review_session_parts[0], payload),
                )
            if parsed.path == "/api/symbols":
                return self.send_json(HTTPStatus.CREATED, add_custom_symbol(payload.get("symbol")))
            if parsed.path == "/api/paper-trades":
                return self.send_json(HTTPStatus.OK, save_paper_trade(payload))
            if parsed.path == "/api/chart/drawings":
                return self.send_json(HTTPStatus.OK, save_drawing(payload))
            if parsed.path == "/api/cfd/drawings":
                return self.send_json(HTTPStatus.OK, CFD_REPLAY.save_drawing(payload, _validate_drawing_content))
            if parsed.path == "/api/position-review/drawings":
                return self.send_json(HTTPStatus.OK, save_position_drawing(payload))
            if parsed.path == "/api/position-review/credentials":
                return self.send_json(
                    HTTPStatus.OK, save_position_review_credentials(payload)
                )
            if parsed.path == "/api/position-review/exness-connection":
                return self.send_json(HTTPStatus.OK, save_exness_connection(payload))
            if parsed.path == "/api/position-review/exness-import":
                return self.send_json(HTTPStatus.OK, EXNESS_IMPORTER.scan(force=True))
            if parsed.path == "/api/position-review/sync":
                return self.send_json(HTTPStatus.OK, sync_position_review(payload))
            if parsed.path == "/api/videos/refresh":
                return self.send_json(HTTPStatus.OK, refresh_learning_videos(payload))
            if parsed.path == "/api/settings/invites":
                return self.send_json(HTTPStatus.OK, save_invite_urls(payload))
            if parsed.path == "/api/settings/proxy":
                return self.send_json(HTTPStatus.OK, save_proxy_setting(payload))
            if parsed.path == "/api/settings/proxy/test":
                return self.send_json(HTTPStatus.OK, test_proxy_setting(payload))
            if parsed.path == "/api/storage/restore":
                return self.send_json(HTTPStatus.OK, restore_workspace_backup(payload))
            if parsed.path == "/api/storage/cleanup":
                return self.send_json(HTTPStatus.OK, cleanup_workspace_storage(payload))
            if parsed.path == "/api/position-review/notes":
                return self.send_json(HTTPStatus.OK, save_position_note(payload))
            if parsed.path == "/api/position-review/tags":
                return self.send_json(
                    HTTPStatus.CREATED,
                    create_position_tag(payload.get("name")),
                )
            if parsed.path == "/api/position-review/position-tags":
                return self.send_json(HTTPStatus.OK, save_position_tag_map(payload))
            if parsed.path == "/api/bitlang-review/notes":
                return self.send_json(HTTPStatus.OK, save_bitlang_note(payload))
            if parsed.path == "/api/bitlang-review/tags":
                return self.send_json(
                    HTTPStatus.CREATED,
                    create_bitlang_tag(payload.get("name")),
                )
            if parsed.path == "/api/bitlang-review/trade-tags":
                return self.send_json(HTTPStatus.OK, save_bitlang_tag_map(payload))
            if parsed.path == "/api/bitlang-review/drawings":
                return self.send_json(HTTPStatus.OK, save_bitlang_drawing(payload))
            if parsed.path == "/api/scanner/run":
                state = PA_SCANNER_SERVICE.start_async_scan(
                    timeframes=payload.get("timeframes"),
                    force_refresh_universe=bool(payload.get("forceRefreshUniverse")),
                    trigger_type="manual",
                )
                return self.send_json(HTTPStatus.ACCEPTED, state)
        except (SyncInProgressError, ScanAlreadyRunningError) as error:
            return self.send_json(HTTPStatus.CONFLICT, {"error": str(error)})
        except (ReviewSessionNotFoundError, SimTradingNotFoundError) as error:
            return self.send_json(HTTPStatus.NOT_FOUND, {"error": str(error)})
        except (ValueError, TypeError, OverflowError, AttributeError, json.JSONDecodeError) as error:
            return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        except sqlite3.IntegrityError as error:
            return self.send_json(HTTPStatus.BAD_REQUEST, {"error": f"数据完整性校验失败：{error}"})
        except RuntimeError as error:
            return self.send_json(HTTPStatus.BAD_GATEWAY, {"error": str(error)})
        return self.send_error(HTTPStatus.NOT_FOUND)

    def do_PUT(self):
        path = urlparse(self.path).path
        sim_parts = _sim_trading_path_parts(path)
        if sim_parts is not None and len(sim_parts) == 2 and sim_parts[0] == "records":
            try:
                payload = self.read_json_body()
                return self.send_json(
                    HTTPStatus.OK,
                    SIM_TRADING.update_record(sim_parts[1], payload),
                )
            except SimTradingNotFoundError as error:
                return self.send_json(HTTPStatus.NOT_FOUND, {"error": str(error)})
            except (ValueError, TypeError, OverflowError, AttributeError, json.JSONDecodeError) as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        review_session_parts = _review_session_path_parts(path)
        if review_session_parts is not None:
            try:
                payload = self.read_json_body()
                if len(review_session_parts) == 1:
                    return self.send_json(
                        HTTPStatus.OK,
                        REVIEW_SESSIONS.update_session(review_session_parts[0], payload),
                    )
                if len(review_session_parts) == 2 and review_session_parts[1] == "drawings":
                    return self.send_json(
                        HTTPStatus.OK,
                        {"drawings": REVIEW_SESSIONS.replace_drawings(review_session_parts[0], payload)},
                    )
            except ReviewSessionNotFoundError as error:
                return self.send_json(HTTPStatus.NOT_FOUND, {"error": str(error)})
            except (ValueError, TypeError, OverflowError, AttributeError, json.JSONDecodeError) as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        if path == "/api/cfd/drawings":
            try:
                payload = self.read_json_body()
                return self.send_json(
                    HTTPStatus.OK,
                    {"drawings": CFD_REPLAY.replace_drawings(payload, _validate_drawing_content)},
                )
            except (ValueError, TypeError, json.JSONDecodeError, AttributeError) as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        if path == "/api/chart/drawings":
            try:
                payload = self.read_json_body()
                return self.send_json(HTTPStatus.OK, {"drawings": replace_drawings(payload)})
            except (ValueError, json.JSONDecodeError, AttributeError) as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        if path == "/api/position-review/drawings":
            try:
                payload = self.read_json_body()
                return self.send_json(
                    HTTPStatus.OK,
                    {"drawings": replace_position_drawings(payload)},
                )
            except (ValueError, json.JSONDecodeError, AttributeError) as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        if path == "/api/bitlang-review/drawings":
            try:
                payload = self.read_json_body()
                return self.send_json(
                    HTTPStatus.OK,
                    {"drawings": replace_bitlang_drawings(payload)},
                )
            except (ValueError, json.JSONDecodeError, AttributeError) as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        if path == "/api/scanner/config":
            try:
                payload = self.read_json_body()
                if "autoEnabled" not in payload:
                    raise ValueError("缺少 autoEnabled 参数")
                return self.send_json(
                    HTTPStatus.OK,
                    PA_SCANNER_SERVICE.set_auto_enabled(payload["autoEnabled"]),
                )
            except (ValueError, TypeError, json.JSONDecodeError, AttributeError) as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        if path == "/api/chart/config":
            try:
                payload = self.read_json_body()
                if "offlineMode" in payload:
                    set_offline_mode(payload["offlineMode"])
                if "offlineMode" not in payload:
                    raise ValueError("没有可保存的图表配置")
                return self.send_json(
                    HTTPStatus.OK,
                    {"offlineMode": get_offline_mode()},
                )
            except (ValueError, json.JSONDecodeError, AttributeError) as error:
                return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        if not path.startswith("/api/state/"):
            return self.send_error(HTTPStatus.NOT_FOUND)
        video_id = unquote(path.removeprefix("/api/state/"))
        if not video_id or "/" in video_id or len(video_id) > 100:
            return self.send_json(HTTPStatus.BAD_REQUEST, {"error": "无效的视频 ID"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8")) if length else None
            update_learning_state(video_id, payload)
        except (OSError, ValueError, json.JSONDecodeError) as error:
            return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        return self.send_json(HTTPStatus.OK, {"ok": True})

    def do_DELETE(self):
        parsed = urlparse(self.path)
        try:
            query = parse_qs(parsed.query)
            sim_parts = _sim_trading_path_parts(parsed.path)
            if sim_parts is not None and len(sim_parts) == 2 and sim_parts[0] == "records":
                return self.send_json(HTTPStatus.OK, SIM_TRADING.delete_record(sim_parts[1]))
            review_session_parts = _review_session_path_parts(parsed.path)
            if (
                review_session_parts is not None
                and len(review_session_parts) == 2
                and review_session_parts[1] == "drawings"
            ):
                drawing_id = query.get("id", [None])[0]
                REVIEW_SESSIONS.delete_drawing(review_session_parts[0], drawing_id)
                return self.send_json(HTTPStatus.OK, {"ok": True})
            if parsed.path == "/api/cfd/drawings":
                CFD_REPLAY.delete_drawings(query)
                return self.send_json(HTTPStatus.OK, {"ok": True})
            if parsed.path == "/api/paper-trades":
                delete_paper_trades(query.get("id", [None])[0])
                return self.send_json(HTTPStatus.OK, {"ok": True})
            if parsed.path == "/api/position-review/tags":
                raw_id = query.get("id", [None])[0]
                delete_position_tag(int(raw_id))
                return self.send_json(HTTPStatus.OK, {"ok": True})
            if parsed.path == "/api/bitlang-review/tags":
                raw_id = query.get("id", [None])[0]
                delete_bitlang_tag(int(raw_id))
                return self.send_json(HTTPStatus.OK, {"ok": True})
            if parsed.path == "/api/position-review/drawings":
                delete_position_drawings(query)
                return self.send_json(HTTPStatus.OK, {"ok": True})
            if parsed.path == "/api/bitlang-review/drawings":
                delete_bitlang_drawings(query)
                return self.send_json(HTTPStatus.OK, {"ok": True})
            if parsed.path != "/api/chart/drawings":
                return self.send_error(HTTPStatus.NOT_FOUND)
            delete_drawings(query)
            return self.send_json(HTTPStatus.OK, {"ok": True})
        except (ValueError, TypeError) as error:
            return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        except (ReviewSessionNotFoundError, SimTradingNotFoundError) as error:
            return self.send_json(HTTPStatus.NOT_FOUND, {"error": str(error)})

    def read_json_body(self, max_bytes=4 * 1024 * 1024):
        length = int(self.headers.get("Content-Length", "0"))
        if length < 0 or length > max_bytes:
            raise ValueError(f"请求体大小超出限制（最大 {max_bytes // (1024 * 1024)} MB）")
        return json.loads(self.rfile.read(length).decode("utf-8")) if length else {}

    def send_json(self, status, payload):
        started_at = getattr(self, "_request_started_at", None)
        content = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        accept_encoding = getattr(self, "headers", {}).get("Accept-Encoding", "")
        compressed = "gzip" in accept_encoding and len(content) > 1024
        if compressed:
            content = gzip.compress(content, compresslevel=6)
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if compressed:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(content)
        self._record_request_duration(status, started_at)

    def _record_request_duration(self, status, started_at):
        if started_at is None:
            return
        duration_ms = (time.perf_counter() - started_at) * 1000
        if duration_ms < SLOW_REQUEST_LOG_MS:
            return
        operation = self._request_operation()
        record_request_duration(operation, duration_ms, int(status))
        print(f"[http] slow {operation} status={int(status)} {duration_ms:.0f}ms", flush=True)

    def log_message(self, format, *args):
        timestamp = datetime.now().astimezone().isoformat(timespec="seconds")
        print(f"[{timestamp}] {self.client_address[0]} - {format % args}", flush=True)


if __name__ == "__main__":
    initialize_database()
    EXNESS_IMPORTER.scan()
    threading.Thread(target=EXNESS_IMPORTER.watch, name="exness-file-import", daemon=True).start()
    PA_SCANNER_SERVICE.start_scheduler()
    if not get_offline_mode():
        threading.Thread(
            target=warm_up_market_provider,
            name="ccxt-market-warmup",
            daemon=True,
        ).start()
    print(f"学习页已启动：http://{HOST}:{PORT}/")
    print("按 Ctrl+C 停止服务。")
    server = ThreadingHTTPServer((HOST, PORT), StudyHandler)
    server.daemon_threads = True
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        PA_SCANNER_SERVICE.stop_scheduler()
        server.server_close()

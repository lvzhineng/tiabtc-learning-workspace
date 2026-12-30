"""SQLite tables for the current workspace features."""

REVIEW_SESSIONS_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS review_sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    market TEXT NOT NULL CHECK (market IN ('perpetual', 'cfd')),
    symbol TEXT NOT NULL,
    state_json TEXT NOT NULL,
    drawings_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_sessions_market_updated_at
    ON review_sessions (market, updated_at DESC);
"""

SIM_TRADING_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS sim_accounts (
    id TEXT PRIMARY KEY,
    initial_balance REAL NOT NULL DEFAULT 10000.0,
    balance REAL NOT NULL,
    fee_maker REAL NOT NULL DEFAULT 0.0002,
    fee_taker REAL NOT NULL DEFAULT 0.00055,
    default_leverage REAL NOT NULL DEFAULT 10.0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sim_positions (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    market TEXT NOT NULL CHECK(market IN ('perpetual','cfd')),
    quote_source TEXT NOT NULL DEFAULT '',
    symbol TEXT NOT NULL,
    side TEXT NOT NULL CHECK(side IN ('LONG','SHORT')),
    status TEXT NOT NULL CHECK(status IN ('OPEN','CLOSED','LIQUIDATED')),
    leverage REAL NOT NULL,
    margin REAL NOT NULL,
    initial_margin REAL NOT NULL,
    quantity REAL NOT NULL,
    initial_quantity REAL NOT NULL,
    entry_price REAL NOT NULL,
    exit_price REAL,
    tp_price REAL,
    sl_price REAL,
    liq_price REAL NOT NULL,
    open_fee REAL NOT NULL DEFAULT 0.0,
    close_fee REAL NOT NULL DEFAULT 0.0,
    realized_pnl REAL NOT NULL DEFAULT 0.0,
    risk_amount REAL,
    close_reason TEXT,
    note TEXT NOT NULL DEFAULT '',
    opened_at_ms INTEGER NOT NULL,
    closed_at_ms INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sim_positions_account_status_opened
    ON sim_positions (account_id, status, opened_at_ms DESC);
CREATE TABLE IF NOT EXISTS sim_orders (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    market TEXT NOT NULL CHECK(market IN ('perpetual','cfd')),
    quote_source TEXT NOT NULL DEFAULT '',
    symbol TEXT NOT NULL,
    side TEXT NOT NULL CHECK(side IN ('LONG','SHORT')),
    order_type TEXT NOT NULL DEFAULT 'LIMIT',
    status TEXT NOT NULL CHECK(status IN ('PENDING','FILLED','CANCELLED')),
    limit_price REAL NOT NULL,
    leverage REAL NOT NULL,
    margin REAL NOT NULL,
    quantity REAL NOT NULL,
    tp_price REAL,
    sl_price REAL,
    risk_amount REAL,
    created_at_ms INTEGER NOT NULL,
    filled_at_ms INTEGER,
    cancelled_at_ms INTEGER,
    position_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sim_orders_account_status_created
    ON sim_orders (account_id, status, created_at_ms DESC);
CREATE TABLE IF NOT EXISTS sim_equity_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    time_ms INTEGER NOT NULL,
    balance REAL NOT NULL,
    equity REAL NOT NULL,
    event_type TEXT NOT NULL,
    ref_id TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sim_equity_snapshots_account_id
    ON sim_equity_snapshots (account_id, id);
CREATE TABLE IF NOT EXISTS sim_saved_records (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    summary_note TEXT NOT NULL DEFAULT '',
    save_mode TEXT NOT NULL CHECK(save_mode IN ('archive_reset','snapshot')),
    markets_json TEXT NOT NULL,
    symbols_json TEXT NOT NULL,
    initial_balance REAL NOT NULL,
    final_equity REAL NOT NULL,
    realized_pnl REAL NOT NULL,
    return_pct REAL NOT NULL,
    total_fees REAL NOT NULL,
    trade_count INTEGER NOT NULL,
    win_count INTEGER NOT NULL,
    loss_count INTEGER NOT NULL,
    win_rate_pct REAL NOT NULL,
    profit_factor REAL,
    max_drawdown_pct REAL NOT NULL,
    context_json TEXT,
    trades_json TEXT NOT NULL,
    equity_curve_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sim_saved_records_created_at
    ON sim_saved_records (created_at DESC);
"""

WORKSPACE_TABLES_SQL = """
CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS market_candles (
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
CREATE TABLE IF NOT EXISTS market_cache_ranges (
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,
    start_timestamp INTEGER NOT NULL,
    end_timestamp INTEGER NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (symbol, interval, start_timestamp, end_timestamp)
);
CREATE TABLE IF NOT EXISTS cfd_candles (
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    open REAL NOT NULL,
    high REAL NOT NULL,
    low REAL NOT NULL,
    close REAL NOT NULL,
    PRIMARY KEY (symbol, interval, timestamp)
);
CREATE TABLE IF NOT EXISTS cfd_cache_ranges (
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,
    start_timestamp INTEGER NOT NULL,
    end_timestamp INTEGER NOT NULL,
    fetched_at REAL NOT NULL,
    cache_version INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (symbol, interval, start_timestamp, end_timestamp)
);
CREATE TABLE IF NOT EXISTS cfd_drawings (
    symbol TEXT NOT NULL,
    id TEXT NOT NULL,
    interval TEXT NOT NULL,
    tool_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (symbol, id)
);
CREATE TABLE IF NOT EXISTS chart_drawings (
    id TEXT PRIMARY KEY,
    video_id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,
    tool_type TEXT NOT NULL,
    tool_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS custom_symbols (
    symbol TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    added_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS paper_trades (
    id TEXT PRIMARY KEY,
    video_id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,
    direction TEXT NOT NULL,
    entry_price REAL NOT NULL,
    tp_price REAL NOT NULL,
    sl_price REAL NOT NULL,
    rr_ratio REAL NOT NULL,
    status TEXT NOT NULL,
    pnl_r REAL DEFAULT 0,
    created_at TEXT NOT NULL,
    closed_at TEXT
);
INSERT OR IGNORE INTO app_settings (key, value) VALUES ('offline_mode', 'true');
CREATE TABLE IF NOT EXISTS exchange_positions (
    venue TEXT NOT NULL,
    position_id TEXT NOT NULL,
    unified_symbol TEXT NOT NULL,
    chart_symbol TEXT NOT NULL,
    side TEXT NOT NULL,
    status TEXT NOT NULL,
    entry_price REAL,
    exit_price REAL,
    contracts REAL,
    contract_size REAL,
    leverage REAL,
    margin_mode TEXT,
    hedged INTEGER NOT NULL DEFAULT 0,
    realized_pnl REAL,
    net_pnl REAL,
    funding REAL,
    open_fee REAL,
    close_fee REAL,
    entry_time_ms INTEGER NOT NULL,
    exit_time_ms INTEGER,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (venue, position_id)
);
CREATE TABLE IF NOT EXISTS position_notes (
    venue TEXT NOT NULL,
    position_id TEXT NOT NULL,
    note TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (venue, position_id)
);
CREATE TABLE IF NOT EXISTS position_drawings (
    venue TEXT NOT NULL,
    position_id TEXT NOT NULL,
    id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,
    tool_type TEXT NOT NULL,
    tool_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (venue, position_id, id)
);
CREATE INDEX IF NOT EXISTS idx_position_drawings_scope
    ON position_drawings (venue, position_id, created_at);
CREATE TABLE IF NOT EXISTS position_tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    color TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS position_tag_map (
    venue TEXT NOT NULL,
    position_id TEXT NOT NULL,
    tag_id INTEGER NOT NULL,
    PRIMARY KEY (venue, position_id, tag_id),
    FOREIGN KEY (tag_id) REFERENCES position_tags(id)
);
CREATE TABLE IF NOT EXISTS position_fills (
    venue TEXT NOT NULL,
    exec_id TEXT NOT NULL,
    order_id TEXT,
    chart_symbol TEXT NOT NULL,
    unified_symbol TEXT,
    side TEXT NOT NULL,
    trade_side TEXT,
    price REAL,
    quantity REAL,
    pnl REAL,
    fee REAL,
    time_ms INTEGER NOT NULL,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (venue, exec_id)
);
CREATE INDEX IF NOT EXISTS idx_position_fills_symbol_time
    ON position_fills (venue, chart_symbol, time_ms);
CREATE TABLE IF NOT EXISTS exness_api_deals (
    scope TEXT NOT NULL,
    deal_id TEXT NOT NULL,
    position_id TEXT,
    event_time_ms INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (scope, deal_id)
);
CREATE INDEX IF NOT EXISTS idx_exness_api_deals_position
    ON exness_api_deals (scope, position_id, event_time_ms);
CREATE TABLE IF NOT EXISTS exness_api_positions (
    scope TEXT NOT NULL,
    native_position_id TEXT NOT NULL,
    position_id TEXT NOT NULL UNIQUE,
    currency TEXT,
    PRIMARY KEY (scope, native_position_id)
);
CREATE TABLE IF NOT EXISTS exness_import_files (
    path TEXT PRIMARY KEY,
    digest TEXT NOT NULL,
    imported_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS exness_trade_legs (
    id TEXT PRIMARY KEY,
    position_id TEXT NOT NULL,
    exit_time_ms INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    source_modified INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_exness_legs_position_time
    ON exness_trade_legs (position_id, exit_time_ms);
CREATE TABLE IF NOT EXISTS exness_market_candles (
    scope TEXT NOT NULL,
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    open REAL NOT NULL,
    high REAL NOT NULL,
    low REAL NOT NULL,
    close REAL NOT NULL,
    PRIMARY KEY (scope, symbol, interval, timestamp)
);
CREATE TABLE IF NOT EXISTS exness_market_cache_ranges (
    scope TEXT NOT NULL,
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,
    start_timestamp INTEGER NOT NULL,
    end_timestamp INTEGER NOT NULL,
    fetched_at REAL NOT NULL,
    PRIMARY KEY (scope, symbol, interval, start_timestamp, end_timestamp)
);
CREATE TABLE IF NOT EXISTS venue_market_candles (
    venue TEXT NOT NULL,
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    open REAL NOT NULL,
    high REAL NOT NULL,
    low REAL NOT NULL,
    close REAL NOT NULL,
    volume REAL NOT NULL,
    PRIMARY KEY (venue, symbol, interval, timestamp)
);
CREATE TABLE IF NOT EXISTS venue_market_cache_ranges (
    venue TEXT NOT NULL,
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,
    start_timestamp INTEGER NOT NULL,
    end_timestamp INTEGER NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (venue, symbol, interval, start_timestamp, end_timestamp)
);
CREATE TABLE IF NOT EXISTS bitlang_trade_notes (
    trade_id TEXT NOT NULL PRIMARY KEY,
    note TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bitlang_trade_tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    color TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bitlang_trade_tag_map (
    trade_id TEXT NOT NULL,
    tag_id INTEGER NOT NULL,
    PRIMARY KEY (trade_id, tag_id),
    FOREIGN KEY (tag_id) REFERENCES bitlang_trade_tags(id)
);
CREATE TABLE IF NOT EXISTS bitlang_trade_drawings (
    trade_id TEXT NOT NULL,
    id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,
    tool_type TEXT NOT NULL,
    tool_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (trade_id, id)
);
CREATE INDEX IF NOT EXISTS idx_bitlang_trade_drawings_scope
    ON bitlang_trade_drawings (trade_id, created_at);
CREATE INDEX IF NOT EXISTS idx_exchange_positions_entry
    ON exchange_positions (entry_time_ms DESC);
""" + REVIEW_SESSIONS_SCHEMA_SQL + SIM_TRADING_SCHEMA_SQL

WORKSPACE_SCHEMA_VERSION = 3


def _table_exists(connection, table):
    row = connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
        (table,),
    ).fetchone()
    return row is not None


def _column_names(connection, table):
    return {row[1] for row in connection.execute(f"PRAGMA table_info({table})").fetchall()}


def _ensure_column(connection, table, column, definition):
    if column not in _column_names(connection, table):
        connection.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def check_workspace_version(connection):
    """Reject newer databases before changing journal mode or running DDL."""
    current_version = int(connection.execute("PRAGMA user_version").fetchone()[0])
    if current_version > WORKSPACE_SCHEMA_VERSION:
        raise RuntimeError(
            "数据库版本高于当前程序支持的版本，请升级程序或使用已备份的数据库。"
        )
    return current_version


def migrate_workspace_schema(connection, global_drawing_scope):
    """Bring an existing workspace database up to the current schema version.

    Column checks stay idempotent because a partially restored/backed-up
    database can be missing a column even when ``user_version`` is current.
    ``user_version`` tracks data migrations that must run only once.
    """
    current_version = check_workspace_version(connection)
    # Legacy CFD ranges may contain bars captured before close. Keep the
    # candles, but verify requested windows before trusting coverage.
    _ensure_column(connection, "cfd_cache_ranges", "cache_version", "INTEGER NOT NULL DEFAULT 0")
    _ensure_column(connection, "position_fills", "order_id", "TEXT")
    _ensure_column(connection, "exchange_positions", "contract_size", "REAL")
    if _table_exists(connection, "sim_positions"):
        _ensure_column(connection, "sim_positions", "quote_source", "TEXT NOT NULL DEFAULT ''")
    if _table_exists(connection, "sim_orders"):
        _ensure_column(connection, "sim_orders", "quote_source", "TEXT NOT NULL DEFAULT ''")

    drawing_columns = _column_names(connection, "chart_drawings")
    expected_columns = {
        "id", "video_id", "symbol", "interval", "tool_type",
        "tool_json", "created_at", "updated_at",
    }
    if drawing_columns != expected_columns:
        raise RuntimeError(
            "chart_drawings 表结构与当前版本不兼容。为避免丢失画图数据，"
            "服务不会自动删表；请先备份数据库并执行显式迁移。"
        )
    if current_version < WORKSPACE_SCHEMA_VERSION:
        connection.execute(
            "UPDATE chart_drawings SET video_id = ? WHERE video_id <> ?",
            (global_drawing_scope, global_drawing_scope),
        )
        # PRAGMA does not accept bound parameters; the value is a constant.
        connection.execute(f"PRAGMA user_version = {WORKSPACE_SCHEMA_VERSION}")
    return current_version

"""Local storage diagnostics, user-asset backup/restore, and cache cleanup."""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken


BACKUP_FORMAT_VERSION = 1

SIM_ACCOUNT_TABLES = (
    "sim_accounts",
    "sim_positions",
    "sim_orders",
    "sim_equity_snapshots",
)

SIM_OPTIONAL_BACKUP_COLUMNS = {
    "sim_positions": frozenset({"quote_source"}),
    "sim_orders": frozenset({"quote_source"}),
}

ASSET_TABLES = (
    "app_settings",
    "custom_symbols",
    "chart_drawings",
    "cfd_drawings",
    "review_sessions",
    "exchange_positions",
    "position_notes",
    "position_drawings",
    "position_tags",
    "position_tag_map",
    "position_fills",
    "exness_api_deals",
    "exness_api_positions",
    "exness_import_files",
    "exness_trade_legs",
    "bitlang_trade_notes",
    "bitlang_trade_tags",
    "bitlang_trade_tag_map",
    "bitlang_trade_drawings",
    "paper_trades",
    *SIM_ACCOUNT_TABLES,
    "sim_saved_records",
)

CACHE_GROUPS = {
    "bybit": {
        "label": "Bybit 永续行情缓存",
        "candleTable": "market_candles",
        "rangeTable": "market_cache_ranges",
    },
    "cfd": {
        "label": "Gate CFD / 全球市场行情缓存",
        "candleTable": "cfd_candles",
        "rangeTable": "cfd_cache_ranges",
    },
    "venue": {
        "label": "Bitget / Gate 仓位回退行情缓存",
        "candleTable": "venue_market_candles",
        "rangeTable": "venue_market_cache_ranges",
    },
    "exness": {
        "label": "Exness 原生行情缓存",
        "candleTable": "exness_market_candles",
        "rangeTable": "exness_market_cache_ranges",
    },
}

RETIRED_FLOW_TABLES = (
    "market_oi_15m",
    "market_oi_15m_cache_ranges",
    "market_oi_1h",
    "market_oi_1h_cache_ranges",
    "market_oi_5m",
    "market_oi_cache_ranges",
    "market_cvd_5m",
    "market_cvd_days",
)


def _file_size(path: Path) -> int:
    try:
        return path.stat().st_size if path.is_file() else 0
    except OSError:
        return 0


def _existing_tables(connection) -> set[str]:
    rows = connection.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table'"
    ).fetchall()
    return {row[0] for row in rows}


def _table_count(connection, existing: set[str], table: str) -> int:
    if table not in existing:
        return 0
    return int(connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0])


def _table_columns(connection, table: str) -> list[str]:
    return [row[1] for row in connection.execute(f"PRAGMA table_info({table})").fetchall()]


def get_storage_summary(database_file: Path, read_database, state_file: Path | None = None) -> dict:
    db_path = Path(database_file)
    wal_path = Path(f"{db_path}-wal")
    shm_path = Path(f"{db_path}-shm")
    db_bytes = _file_size(db_path)
    wal_bytes = _file_size(wal_path) + _file_size(shm_path)

    with read_database() as connection:
        existing = _existing_tables(connection)
        page_size = int(connection.execute("PRAGMA page_size").fetchone()[0])
        freelist_count = int(connection.execute("PRAGMA freelist_count").fetchone()[0])

        caches = []
        total_candle_rows = 0
        for group_key, meta in CACHE_GROUPS.items():
            candle_rows = _table_count(connection, existing, meta["candleTable"])
            range_rows = _table_count(connection, existing, meta["rangeTable"])
            total_candle_rows += candle_rows
            caches.append(
                {
                    "key": group_key,
                    "label": meta["label"],
                    "candleRows": candle_rows,
                    "rangeRows": range_rows,
                }
            )

        retired_tables = [t for t in RETIRED_FLOW_TABLES if t in existing]
        retired_rows = sum(_table_count(connection, existing, t) for t in retired_tables)

        asset_counts = {
            "positions": _table_count(connection, existing, "exchange_positions"),
            "notes": (
                _table_count(connection, existing, "position_notes")
                + _table_count(connection, existing, "bitlang_trade_notes")
            ),
            "tags": (
                _table_count(connection, existing, "position_tags")
                + _table_count(connection, existing, "bitlang_trade_tags")
            ),
            "drawings": (
                _table_count(connection, existing, "chart_drawings")
                + _table_count(connection, existing, "cfd_drawings")
                + _table_count(connection, existing, "position_drawings")
                + _table_count(connection, existing, "bitlang_trade_drawings")
            ),
            "reviewSessions": _table_count(connection, existing, "review_sessions"),
            "simSavedRecords": _table_count(connection, existing, "sim_saved_records"),
        }

    learning_count = 0
    if state_file and Path(state_file).is_file():
        try:
            loaded = json.loads(Path(state_file).read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                records = loaded.get("records")
                learning_count = len(records) if isinstance(records, dict) else len(loaded)
        except (OSError, json.JSONDecodeError):
            pass
    asset_counts["learningItems"] = learning_count

    return {
        "databaseBytes": db_bytes,
        "walBytes": wal_bytes,
        "reclaimableBytes": page_size * freelist_count,
        "totalCandleRows": total_candle_rows,
        "caches": caches,
        "retiredFlow": {
            "tableCount": len(retired_tables),
            "tables": retired_tables,
            "rows": retired_rows,
        },
        "assets": asset_counts,
    }


def export_user_backup(
    read_database,
    load_learning_state,
    credential_key_file: Path | None = None,
) -> dict:
    tables_dump: dict[str, list[dict]] = {}
    with read_database() as connection:
        existing = _existing_tables(connection)
        for table in ASSET_TABLES:
            if table not in existing:
                tables_dump[table] = []
                continue
            rows = connection.execute(f"SELECT * FROM {table}").fetchall()
            tables_dump[table] = [dict(row) for row in rows]

    credential_key = None
    if credential_key_file and Path(credential_key_file).is_file():
        try:
            raw_key = Path(credential_key_file).read_bytes().strip()
            if raw_key:
                credential_key = raw_key.decode("ascii")
        except (OSError, UnicodeDecodeError):
            credential_key = None

    learning_state = load_learning_state() if callable(load_learning_state) else {}
    return {
        "format": "tiabtc-workspace-backup",
        "version": BACKUP_FORMAT_VERSION,
        "exportedAt": datetime.now(timezone.utc).isoformat(),
        "credentialKey": credential_key,
        "learningState": learning_state if isinstance(learning_state, dict) else {},
        "tables": tables_dump,
    }


def _reencrypt_setting_value(key: str, value: str, source_fernet, encrypt_secret):
    if not key.endswith("_enc"):
        return value, None
    if source_fernet is None:
        return None, f"备份包缺少解密密钥，已跳过加密配置 {key}"
    try:
        plaintext = source_fernet.decrypt(str(value).encode("ascii")).decode("utf-8")
    except (InvalidToken, ValueError, UnicodeDecodeError):
        return None, f"加密配置 {key} 无法解密，已跳过"
    return encrypt_secret(plaintext), None


def _upsert_generic_rows(connection, table: str, rows: list[dict]) -> int:
    if not rows:
        return 0
    columns = _table_columns(connection, table)
    if not columns:
        return 0
    optional_cols = SIM_OPTIONAL_BACKUP_COLUMNS.get(table, frozenset())
    placeholders = ", ".join("?" for _ in columns)
    col_list = ", ".join(columns)
    sql = f"INSERT OR REPLACE INTO {table} ({col_list}) VALUES ({placeholders})"
    count = 0
    for item in rows:
        if not isinstance(item, dict):
            continue
        if not all(col in item for col in columns):
            # Allow missing nullable/default columns in older backups.
            present = [col for col in columns if col in item]
            if not present:
                continue
            p_sql = f"INSERT OR REPLACE INTO {table} ({', '.join(present)}) VALUES ({', '.join('?' for _ in present)})"
            values = tuple(
                "" if col in optional_cols and item[col] is None else item[col]
                for col in present
            )
            connection.execute(p_sql, values)
        else:
            values = tuple(
                "" if col in optional_cols and item[col] is None else item[col]
                for col in columns
            )
            connection.execute(sql, values)
        count += 1
    return count


def _restore_tags_and_map(
    connection,
    tags_table: str,
    map_table: str,
    tags_rows: list[dict],
    map_rows: list[dict],
    entity_columns: tuple[str, ...],
) -> tuple[int, int]:
    id_map: dict[int, int] = {}
    tag_count = 0
    for item in tags_rows or []:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        color = str(item.get("color") or "#6b7280").strip()
        if not name:
            continue
        connection.execute(
            f"INSERT INTO {tags_table} (name, color) VALUES (?, ?) "
            f"ON CONFLICT(name) DO UPDATE SET color = excluded.color",
            (name, color),
        )
        row = connection.execute(
            f"SELECT id FROM {tags_table} WHERE name = ?", (name,)
        ).fetchone()
        if row is not None:
            old_id = item.get("id")
            if isinstance(old_id, int):
                id_map[old_id] = int(row["id"])
            tag_count += 1

    map_count = 0
    cols = ", ".join((*entity_columns, "tag_id"))
    placeholders = ", ".join("?" for _ in (*entity_columns, "tag_id"))
    for item in map_rows or []:
        if not isinstance(item, dict):
            continue
        old_tag_id = item.get("tag_id")
        new_tag_id = id_map.get(old_tag_id) if isinstance(old_tag_id, int) else None
        if new_tag_id is None:
            continue
        if any(item.get(col) is None for col in entity_columns):
            continue
        connection.execute(
            f"INSERT OR IGNORE INTO {map_table} ({cols}) VALUES ({placeholders})",
            (*(item[col] for col in entity_columns), new_tag_id),
        )
        map_count += 1
    return tag_count, map_count


def restore_user_backup(
    payload: dict,
    database,
    database_lock,
    encrypt_secret,
    load_learning_state=None,
    save_learning_state=None,
    invalidate_providers=None,
) -> dict:
    if not isinstance(payload, dict):
        raise ValueError("备份文件格式无效：根节点必须是对象")
    if payload.get("format") != "tiabtc-workspace-backup":
        raise ValueError("不是有效的 TiaBTC 工作台备份文件")
    version = payload.get("version")
    if version != BACKUP_FORMAT_VERSION:
        raise ValueError(f"不支持的备份版本：{version}")
    tables = payload.get("tables")
    if not isinstance(tables, dict):
        raise ValueError("备份文件缺少 tables 数据")

    source_fernet = None
    raw_cred_key = payload.get("credentialKey")
    if isinstance(raw_cred_key, str) and raw_cred_key.strip():
        try:
            source_fernet = Fernet(raw_cred_key.strip().encode("ascii"))
        except (ValueError, UnicodeEncodeError):
            source_fernet = None

    warnings: list[str] = []
    restored_counts: dict[str, int] = {}

    with database_lock, database() as connection:
        existing = _existing_tables(connection)

        # 1. app_settings (re-encrypt *_enc entries with local key)
        settings_rows = tables.get("app_settings") or []
        if isinstance(settings_rows, list) and "app_settings" in existing:
            restored_settings = 0
            for item in settings_rows:
                if not isinstance(item, dict):
                    continue
                key = str(item.get("key") or "").strip()
                if not key or "value" not in item:
                    continue
                value = str(item["value"])
                converted, warn = _reencrypt_setting_value(key, value, source_fernet, encrypt_secret)
                if warn:
                    warnings.append(warn)
                    continue
                connection.execute(
                    "INSERT INTO app_settings (key, value) VALUES (?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (key, converted),
                )
                restored_settings += 1
            restored_counts["app_settings"] = restored_settings

        # 2. Tags + maps with safe ID remapping
        if "position_tags" in existing and "position_tag_map" in existing:
            pt_cnt, ptm_cnt = _restore_tags_and_map(
                connection,
                "position_tags",
                "position_tag_map",
                tables.get("position_tags") or [],
                tables.get("position_tag_map") or [],
                ("venue", "position_id"),
            )
            restored_counts["position_tags"] = pt_cnt
            restored_counts["position_tag_map"] = ptm_cnt

        if "bitlang_trade_tags" in existing and "bitlang_trade_tag_map" in existing:
            bt_cnt, btm_cnt = _restore_tags_and_map(
                connection,
                "bitlang_trade_tags",
                "bitlang_trade_tag_map",
                tables.get("bitlang_trade_tags") or [],
                tables.get("bitlang_trade_tag_map") or [],
                ("trade_id",),
            )
            restored_counts["bitlang_trade_tags"] = bt_cnt
            restored_counts["bitlang_trade_tag_map"] = btm_cnt

        # The balance, positions, orders and equity history form a single ledger.
        # Merging by row ID could combine a backup balance with unrelated trades.
        if any(tables.get(table) for table in SIM_ACCOUNT_TABLES):
            complete = True
            for table in SIM_ACCOUNT_TABLES:
                rows = tables.get(table)
                if table not in existing or not isinstance(rows, list):
                    complete = False
                    break
                required = (
                    set(_table_columns(connection, table))
                    - SIM_OPTIONAL_BACKUP_COLUMNS.get(table, frozenset())
                )
                owner = "id" if table == "sim_accounts" else "account_id"
                if any(not isinstance(row, dict) or not required.issubset(row)
                       or row[owner] != "default" for row in rows):
                    complete = False
                    break
            if not complete or len(tables["sim_accounts"]) != 1 or not tables["sim_equity_snapshots"]:
                warnings.append("备份中的模拟账户数据不完整，已跳过本轮账户恢复")
            elif connection.execute(
                """SELECT 1 FROM sim_positions UNION ALL SELECT 1 FROM sim_orders
                   UNION ALL SELECT 1 FROM sim_equity_snapshots WHERE event_type != 'INIT'
                   LIMIT 1"""
            ).fetchone():
                warnings.append("本机模拟账户已有交易或委托，已保留本轮账户并合并已保存的模拟记录")
            else:
                # An empty account may already have a locally generated INIT point.
                connection.execute("DELETE FROM sim_equity_snapshots WHERE event_type = 'INIT' AND account_id = 'default'")
                for table in SIM_ACCOUNT_TABLES:
                    restored_counts[table] = _upsert_generic_rows(connection, table, tables[table])

        # 3. Remaining user asset tables, including independent simulation archives.
        skip_tables = {
            *SIM_ACCOUNT_TABLES,
            "app_settings",
            "position_tags",
            "position_tag_map",
            "bitlang_trade_tags",
            "bitlang_trade_tag_map",
        }
        for table in ASSET_TABLES:
            if table in skip_tables or table not in existing:
                continue
            rows = tables.get(table)
            if isinstance(rows, list):
                restored_counts[table] = _upsert_generic_rows(connection, table, rows)

    # 4. Merge learning-state.json (shape: {"records": {videoId: {...}}})
    learning_restored = 0
    incoming_learning = payload.get("learningState")
    if isinstance(incoming_learning, dict) and callable(load_learning_state) and callable(save_learning_state):
        incoming_records = (
            incoming_learning.get("records")
            if isinstance(incoming_learning.get("records"), dict)
            else incoming_learning
        )
        current_learning = load_learning_state()
        current_records = (
            current_learning.get("records")
            if isinstance(current_learning, dict) and isinstance(current_learning.get("records"), dict)
            else {}
        )
        merged_records = dict(current_records)
        for video_id, item in incoming_records.items():
            if not isinstance(video_id, str) or not isinstance(item, dict):
                continue
            existing_item = merged_records.get(video_id)
            if not isinstance(existing_item, dict):
                merged_records[video_id] = item
                learning_restored += 1
            else:
                inc_time = str(item.get("updatedAt") or "")
                cur_time = str(existing_item.get("updatedAt") or "")
                if inc_time >= cur_time:
                    merged_records[video_id] = item
                    learning_restored += 1
        save_learning_state({"records": merged_records})
    restored_counts["learningState"] = learning_restored

    if callable(invalidate_providers):
        invalidate_providers()

    return {
        "ok": True,
        "restored": restored_counts,
        "warnings": warnings,
    }


def cleanup_storage_caches(
    database_file: Path,
    database,
    database_lock,
    targets: list[str],
    vacuum: bool = True,
    on_cleared=None,
) -> dict:
    if not isinstance(targets, list) or not targets:
        raise ValueError("请选择至少一项要清理的缓存")
    valid_targets = set(CACHE_GROUPS.keys()) | {"retired_flow"}
    normalized = []
    for target in targets:
        key = str(target or "").strip()
        if key not in valid_targets:
            raise ValueError(f"不支持的清理目标：{key}")
        if key not in normalized:
            normalized.append(key)

    db_path = Path(database_file)
    before_bytes = _file_size(db_path) + _file_size(Path(f"{db_path}-wal"))
    deleted: dict[str, int] = {}

    with database_lock:
        with database() as connection:
            existing = _existing_tables(connection)
            for key in normalized:
                if key == "retired_flow":
                    removed = 0
                    for table in RETIRED_FLOW_TABLES:
                        if table in existing:
                            removed += _table_count(connection, existing, table)
                            connection.execute(f"DROP TABLE IF EXISTS {table}")
                    deleted["retired_flow"] = removed
                else:
                    meta = CACHE_GROUPS[key]
                    removed = 0
                    for table in (meta["candleTable"], meta["rangeTable"]):
                        if table in existing:
                            removed += _table_count(connection, existing, table)
                            connection.execute(f"DELETE FROM {table}")
                    deleted[key] = removed

        if vacuum:
            conn = sqlite3.connect(db_path, timeout=30, isolation_level=None)
            try:
                conn.execute("PRAGMA busy_timeout=30000")
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                conn.execute("VACUUM")
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            finally:
                conn.close()

    if callable(on_cleared):
        on_cleared(normalized)

    after_bytes = _file_size(db_path) + _file_size(Path(f"{db_path}-wal"))
    return {
        "ok": True,
        "targets": normalized,
        "deletedRows": deleted,
        "beforeBytes": before_bytes,
        "afterBytes": after_bytes,
        "freedBytes": max(0, before_bytes - after_bytes),
        "vacuumed": bool(vacuum),
    }

"""Position review credentials, persistence, multi-venue sync orchestration, and state assembly."""

from __future__ import annotations

import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

from cryptography.fernet import Fernet, InvalidToken

import annotations_store
from exness_market_provider import (
    market_scope,
    validate_credentials as validate_exness_credentials,
)
from exness_position_sync import enrich_positions as enrich_exness_positions
from position_review_reader import read_positions


POSITION_REVIEW_VENUE = "bitget"
POSITION_REVIEW_VENUES = ("bitget", "gate")
TAG_COLORS = ("#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#14b8a6")
EXNESS_SETTING_KEYS = (
    "exness_api_key_enc",
    "exness_secret_enc",
    "exness_account_id",
    "exness_gateway_host",
    "exness_currency",
)
INCREMENTAL_SYNC_OVERLAP_MS = 48 * 60 * 60 * 1000


class SyncInProgressError(RuntimeError):
    """Rejected a concurrent long-running mutation such as position sync."""


def build_fernet(run_dir, credential_key_file, credential_lock):
    with credential_lock:
        run_dir.mkdir(parents=True, exist_ok=True)
        if credential_key_file.exists():
            key = credential_key_file.read_bytes().strip()
        else:
            key = Fernet.generate_key()
            credential_key_file.write_bytes(key)
            try:
                os.chmod(credential_key_file, 0o600)
            except OSError:
                pass
    return Fernet(key)


def encrypt_secret(fernet_factory, value):
    return fernet_factory().encrypt(str(value).encode("utf-8")).decode("ascii")


def decrypt_secret(fernet_factory, value):
    try:
        return fernet_factory().decrypt(str(value).encode("ascii")).decode("utf-8")
    except (InvalidToken, ValueError) as error:
        raise RuntimeError("本地密钥无法解密，请重新保存对应交易所 API") from error


def read_exness_settings(read_database):
    with read_database() as connection:
        return {
            row["key"]: row["value"]
            for row in connection.execute(
                "SELECT key, value FROM app_settings WHERE key IN (?, ?, ?, ?, ?)",
                EXNESS_SETTING_KEYS,
            )
        }


def get_exness_connection_state(read_database, settings=None):
    settings = read_exness_settings(read_database) if settings is None else settings
    configured = all(settings.get(key) for key in EXNESS_SETTING_KEYS[:4])
    scope = (
        market_scope(
            {
                "accountId": settings["exness_account_id"],
                "gatewayHost": settings["exness_gateway_host"],
            }
        )
        if configured
        else None
    )
    return {
        "configured": configured,
        "currency": settings.get("exness_currency") or None,
        "marketKey": scope,
    }


def load_exness_credentials(read_database, decrypt_fn):
    settings = read_exness_settings(read_database)
    if not get_exness_connection_state(read_database, settings)["configured"]:
        raise RuntimeError("请先连接Exness账户，再同步交易或读取原生行情")
    try:
        return validate_exness_credentials(
            {
                "accountId": settings["exness_account_id"],
                "gatewayHost": settings["exness_gateway_host"],
                "apiKey": decrypt_fn(settings["exness_api_key_enc"]),
                "secret": decrypt_fn(settings["exness_secret_enc"]),
            }
        )
    except RuntimeError:
        raise RuntimeError("Exness本机密钥无法解密，请重新保存连接") from None


def save_exness_connection(
    payload,
    *,
    database,
    read_database,
    database_lock,
    credential_lock,
    exness_market_provider,
    encrypt_fn,
):
    credentials = validate_exness_credentials(payload)
    currency = exness_market_provider.verify(credentials)
    values = (
        ("exness_api_key_enc", encrypt_fn(credentials["apiKey"])),
        ("exness_secret_enc", encrypt_fn(credentials["secret"])),
        ("exness_account_id", credentials["accountId"]),
        ("exness_gateway_host", credentials["gatewayHost"]),
        ("exness_currency", currency or ""),
    )
    with credential_lock, database_lock, database() as connection:
        previous = dict(
            connection.execute(
                "SELECT key, value FROM app_settings WHERE key LIKE 'exness_%'"
            ).fetchall()
        )
        # Tag legacy snapshots before replacing credentials. A late sync from the
        # previous account also carries its own scope and cannot become B's balance.
        if "exness_balance_scope" not in previous:
            previous_scope = get_exness_connection_state(read_database, previous)["marketKey"] or ""
            connection.execute(
                "INSERT INTO app_settings (key, value) VALUES ('exness_balance_scope', ?)",
                (previous_scope,),
            )
        connection.executemany(
            "INSERT INTO app_settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            values,
        )
    return get_exness_connection_state(read_database, dict(values))


def bitget_credentials_configured(get_app_setting):
    return bool(
        get_app_setting("bitget_api_key_enc")
        and get_app_setting("bitget_api_secret_enc")
        and get_app_setting("bitget_api_passphrase_enc")
    )


def save_bitget_credentials(
    payload,
    *,
    database,
    database_lock,
    credential_lock,
    encrypt_fn,
    invalidate_provider,
):
    if not isinstance(payload, dict):
        raise ValueError("密钥格式无效")
    api_key = str(payload.get("apiKey") or "").strip()
    secret = str(payload.get("secret") or "").strip()
    passphrase = str(payload.get("passphrase") or "").strip()
    if not api_key or not secret or not passphrase:
        raise ValueError("需要 API Key、Secret 和 Passphrase")
    if len(api_key) > 200 or len(secret) > 200 or len(passphrase) > 200:
        raise ValueError("密钥长度超出限制")
    encrypted = (
        ("bitget_api_key_enc", encrypt_fn(api_key)),
        ("bitget_api_secret_enc", encrypt_fn(secret)),
        ("bitget_api_passphrase_enc", encrypt_fn(passphrase)),
    )
    with credential_lock, database_lock, database() as connection:
        connection.executemany(
            "INSERT INTO app_settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            encrypted,
        )
    invalidate_provider("bitget")
    return {"configured": True}


def load_bitget_credentials(read_database, decrypt_fn):
    with read_database() as connection:
        rows = connection.execute(
            "SELECT key, value FROM app_settings WHERE key IN (?, ?, ?)",
            (
                "bitget_api_key_enc",
                "bitget_api_secret_enc",
                "bitget_api_passphrase_enc",
            ),
        ).fetchall()
    values = {row["key"]: row["value"] for row in rows}
    api_key = values.get("bitget_api_key_enc")
    secret = values.get("bitget_api_secret_enc")
    passphrase = values.get("bitget_api_passphrase_enc")
    if not api_key or not secret or not passphrase:
        raise ValueError("尚未配置 Bitget 只读 API")
    try:
        return {
            "apiKey": decrypt_fn(api_key),
            "secret": decrypt_fn(secret),
            "password": decrypt_fn(passphrase),
        }
    except RuntimeError as error:
        raise RuntimeError("本地密钥无法解密，请重新保存 Bitget API") from error


def gate_credentials_configured(get_app_setting, venue="gate"):
    return bool(
        get_app_setting(f"{venue}_api_key_enc") and get_app_setting(f"{venue}_api_secret_enc")
    )


def save_gate_credentials(
    payload,
    venue="gate",
    *,
    database,
    database_lock,
    credential_lock,
    encrypt_fn,
    load_gate_credentials_fn,
    invalidate_provider,
):
    if not isinstance(payload, dict):
        raise ValueError("密钥格式无效")
    if venue == "gate-cfd" and payload.get("reuseGateCredentials") is True:
        payload = load_gate_credentials_fn("gate")
    api_key = str(payload.get("apiKey") or "").strip()
    secret = str(payload.get("secret") or "").strip()
    if not api_key or not secret:
        raise ValueError("需要 API Key 和 Secret")
    if len(api_key) > 200 or len(secret) > 200:
        raise ValueError("密钥长度超出限制")
    encrypted = (
        (f"{venue}_api_key_enc", encrypt_fn(api_key)),
        (f"{venue}_api_secret_enc", encrypt_fn(secret)),
    )
    with credential_lock, database_lock, database() as connection:
        connection.executemany(
            "INSERT INTO app_settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            encrypted,
        )
    invalidate_provider(venue)
    return {"configured": True, "venue": venue}


def load_gate_credentials(read_database, decrypt_fn, venue="gate"):
    with read_database() as connection:
        rows = connection.execute(
            "SELECT key, value FROM app_settings WHERE key IN (?, ?)",
            (f"{venue}_api_key_enc", f"{venue}_api_secret_enc"),
        ).fetchall()
    values = {row["key"]: row["value"] for row in rows}
    api_key = values.get(f"{venue}_api_key_enc")
    secret = values.get(f"{venue}_api_secret_enc")
    venue_label = "Gate CFD" if venue == "gate-cfd" else "Gate"
    if not api_key or not secret:
        raise ValueError(f"尚未配置 {venue_label} 只读 API")
    try:
        return {
            "apiKey": decrypt_fn(api_key),
            "secret": decrypt_fn(secret),
        }
    except RuntimeError as error:
        raise RuntimeError(f"本地密钥无法解密，请重新保存 {venue_label} API") from error


def save_position_review_credentials(payload, *, save_bitget_fn, save_gate_fn):
    if not isinstance(payload, dict):
        raise ValueError("密钥格式无效")
    venue = str(payload.get("venue") or POSITION_REVIEW_VENUE).strip().lower()
    if venue == "bitget":
        result = save_bitget_fn(payload)
        result["venue"] = "bitget"
        return result
    if venue == "gate":
        return save_gate_fn(payload)
    if venue == "gate-cfd":
        return save_gate_fn(payload, venue)
    raise ValueError("不支持的交易所")


def _later_timestamp(*values):
    latest = None
    for value in values:
        if not value:
            continue
        if latest is None or str(value) > str(latest):
            latest = value
    return latest


def upsert_exchange_position(connection, position, synced_at):
    connection.execute(
        """INSERT INTO exchange_positions (
               venue, position_id, unified_symbol, chart_symbol, side, status,
               entry_price, exit_price, contracts, contract_size, leverage, margin_mode, hedged,
               realized_pnl, net_pnl, funding, open_fee, close_fee,
               entry_time_ms, exit_time_ms, synced_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(venue, position_id) DO UPDATE SET
             unified_symbol = excluded.unified_symbol,
             chart_symbol = excluded.chart_symbol,
             side = excluded.side,
             status = excluded.status,
             entry_price = excluded.entry_price,
             exit_price = excluded.exit_price,
             contracts = excluded.contracts,
             contract_size = COALESCE(excluded.contract_size, contract_size),
             leverage = COALESCE(excluded.leverage, leverage),
             margin_mode = excluded.margin_mode,
             hedged = excluded.hedged,
             realized_pnl = excluded.realized_pnl,
             net_pnl = excluded.net_pnl,
             funding = excluded.funding,
             open_fee = excluded.open_fee,
             close_fee = excluded.close_fee,
             entry_time_ms = excluded.entry_time_ms,
             exit_time_ms = excluded.exit_time_ms,
             synced_at = excluded.synced_at""",
        (
            position["venue"],
            position["positionId"],
            position["unifiedSymbol"],
            position["chartSymbol"],
            position["side"],
            position["status"],
            position.get("entryPrice"),
            position.get("exitPrice"),
            position.get("contracts"),
            position.get("contractSize"),
            position.get("leverage"),
            position.get("marginMode"),
            1 if position.get("hedged") else 0,
            position.get("realizedPnl"),
            position.get("netPnl"),
            position.get("funding"),
            position.get("openFee"),
            position.get("closeFee"),
            position["entryTimeMs"],
            position.get("exitTimeMs"),
            synced_at,
        ),
    )


def migrate_open_annotations(connection, closed_position, closed_positions=None):
    rows = connection.execute(
        """SELECT position_id, leverage, entry_time_ms FROM exchange_positions
           WHERE venue = ? AND status IN ('open', 'stale') AND chart_symbol = ? AND side = ?
             AND ABS(entry_time_ms - ?) < 2000 AND position_id <> ?""",
        (
            closed_position["venue"],
            closed_position["chartSymbol"],
            closed_position["side"],
            closed_position["entryTimeMs"],
            closed_position["positionId"],
        ),
    ).fetchall()
    if len(rows) != 1:
        return False
    if closed_positions is not None:
        open_entry_time_ms = rows[0]["entry_time_ms"]
        matching_closed = [
            candidate
            for candidate in closed_positions
            if candidate.get("venue") == closed_position["venue"]
            and candidate.get("chartSymbol") == closed_position["chartSymbol"]
            and candidate.get("side") == closed_position["side"]
            and abs((candidate.get("entryTimeMs") or 0) - open_entry_time_ms) < 2000
        ]
        if (
            len(matching_closed) != 1
            or matching_closed[0].get("positionId") != closed_position["positionId"]
        ):
            return False

    row = rows[0]
    old_id = row["position_id"]
    if closed_position.get("leverage") is None and row["leverage"] is not None:
        closed_position["leverage"] = row["leverage"]
    connection.execute(
        """INSERT INTO position_notes (venue, position_id, note, updated_at)
           SELECT venue, ?, note, updated_at FROM position_notes
           WHERE venue = ? AND position_id = ?
           ON CONFLICT(venue, position_id) DO NOTHING""",
        (closed_position["positionId"], closed_position["venue"], old_id),
    )
    connection.execute(
        """INSERT INTO position_tag_map (venue, position_id, tag_id)
           SELECT venue, ?, tag_id FROM position_tag_map
           WHERE venue = ? AND position_id = ?
           ON CONFLICT(venue, position_id, tag_id) DO NOTHING""",
        (closed_position["positionId"], closed_position["venue"], old_id),
    )
    connection.execute(
        """INSERT INTO position_drawings (
               venue, position_id, id, symbol, interval, tool_type,
               tool_json, created_at, updated_at
           )
           SELECT venue, ?, id, symbol, interval, tool_type,
                  tool_json, created_at, updated_at
           FROM position_drawings
           WHERE venue = ? AND position_id = ?
           ON CONFLICT(venue, position_id, id) DO NOTHING""",
        (closed_position["positionId"], closed_position["venue"], old_id),
    )
    connection.execute(
        "DELETE FROM position_notes WHERE venue = ? AND position_id = ?",
        (closed_position["venue"], old_id),
    )
    connection.execute(
        "DELETE FROM position_tag_map WHERE venue = ? AND position_id = ?",
        (closed_position["venue"], old_id),
    )
    connection.execute(
        "DELETE FROM position_drawings WHERE venue = ? AND position_id = ?",
        (closed_position["venue"], old_id),
    )
    connection.execute(
        "DELETE FROM exchange_positions WHERE venue = ? AND position_id = ?",
        (closed_position["venue"], old_id),
    )
    return True


def upsert_position_fill(connection, fill, synced_at):
    connection.execute(
        """INSERT INTO position_fills (
               venue, exec_id, order_id, chart_symbol, unified_symbol, side,
               trade_side, price, quantity, pnl, fee, time_ms, synced_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(venue, exec_id) DO UPDATE SET
             order_id = excluded.order_id,
             chart_symbol = excluded.chart_symbol,
             unified_symbol = excluded.unified_symbol,
             side = excluded.side,
             trade_side = excluded.trade_side,
             price = excluded.price,
             quantity = excluded.quantity,
             pnl = excluded.pnl,
             fee = excluded.fee,
             time_ms = excluded.time_ms,
             synced_at = excluded.synced_at""",
        (
            fill.get("venue") or POSITION_REVIEW_VENUE,
            fill["execId"],
            fill.get("orderId"),
            fill["chartSymbol"],
            fill.get("unifiedSymbol"),
            fill["side"],
            fill.get("tradeSide"),
            fill.get("price"),
            fill.get("quantity"),
            fill.get("pnl"),
            fill.get("fee"),
            fill["timeMs"],
            synced_at,
        ),
    )


def delete_unannotated_stale_open_positions(connection, venue, active_position_ids):
    stale_open = connection.execute(
        """SELECT position_id FROM exchange_positions
           WHERE venue = ? AND status = 'open'""",
        (venue,),
    ).fetchall()
    for row in stale_open:
        position_id = row["position_id"]
        if position_id in active_position_ids:
            continue
        has_annotations = connection.execute(
            """SELECT
                 EXISTS(
                   SELECT 1 FROM position_notes
                   WHERE venue = ? AND position_id = ?
                 )
                 OR EXISTS(
                   SELECT 1 FROM position_tag_map
                   WHERE venue = ? AND position_id = ?
                 )
                 OR EXISTS(
                   SELECT 1 FROM position_drawings
                   WHERE venue = ? AND position_id = ?
                 )""",
            (
                venue,
                position_id,
                venue,
                position_id,
                venue,
                position_id,
            ),
        ).fetchone()[0]
        if has_annotations:
            connection.execute(
                """UPDATE exchange_positions SET status = 'stale'
                   WHERE venue = ? AND position_id = ?""",
                (venue, position_id),
            )
            continue
        connection.execute(
            "DELETE FROM exchange_positions WHERE venue = ? AND position_id = ?",
            (venue, position_id),
        )


def _incremental_since_ms(get_app_setting, venue, now_ms, max_days=90):
    raw = get_app_setting(f"{venue}_last_synced_at")
    if not raw:
        return None
    try:
        parsed = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        last_ms = int(parsed.timestamp() * 1000)
    except ValueError:
        return None
    floor_ms = now_ms - max_days * 24 * 60 * 60 * 1000
    candidate = max(floor_ms, last_ms - INCREMENTAL_SYNC_OVERLAP_MS)
    if candidate >= now_ms:
        return max(floor_ms, now_ms - INCREMENTAL_SYNC_OVERLAP_MS)
    return candidate


def _fetch_closed_and_fills(fetch_closed, fetch_fills, now_ms, since_override_ms=None):
    window_ms = 30 * 24 * 60 * 60 * 1000
    if since_override_ms is not None and since_override_ms < now_ms:
        windows = []
        cursor_end = now_ms
        while cursor_end > since_override_ms and len(windows) < 3:
            cursor_start = max(since_override_ms, cursor_end - window_ms)
            windows.append((cursor_start, cursor_end))
            cursor_end = cursor_start
    else:
        windows = [
            (now_ms - (index + 1) * window_ms, now_ms - index * window_ms)
            for index in range(3)
        ]

    closed = []
    seen_ids = set()
    for since_ms, until_ms in windows:
        for position in fetch_closed(since_ms, until_ms):
            if position["positionId"] in seen_ids:
                continue
            seen_ids.add(position["positionId"])
            closed.append(position)
    fills = []
    fills_ok = True
    fills_error = None
    try:
        for since_ms, until_ms in windows:
            fills.extend(fetch_fills(since_ms, until_ms))
    except RuntimeError as error:
        fills_ok = False
        fills_error = str(error)
        print(f"[position-review] 成交明细同步失败，保留已有成交：{error}", flush=True)
    return closed, fills, fills_ok, fills_error


def persist_venue_sync(
    connection,
    venue,
    closed,
    opened,
    fills,
    fills_ok,
    synced_at,
    balance_key,
    balance_total,
):
    open_ids = {item["positionId"] for item in opened}
    for position in closed:
        # CFD uses stable broker IDs; time matching could merge distinct MT5 positions.
        if venue != "gate-cfd":
            migrate_open_annotations(connection, position, closed)
        upsert_exchange_position(connection, position, synced_at)
    delete_unannotated_stale_open_positions(connection, venue, open_ids)
    for position in opened:
        upsert_exchange_position(connection, position, synced_at)
    if fills_ok:
        for fill in fills:
            upsert_position_fill(connection, fill, synced_at)
    connection.execute(
        "INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (f"{venue}_last_synced_at", synced_at),
    )
    connection.execute(
        "INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (balance_key, json.dumps(balance_total)),
    )


def _sync_venue_snapshot(provider, now_ms, since_override_ms=None):
    closed, fills, fills_ok, fills_error = _fetch_closed_and_fills(
        provider.fetch_closed_positions,
        provider.fetch_fills,
        now_ms,
        since_override_ms=since_override_ms,
    )
    opened = provider.fetch_open_positions()
    balance = provider.fetch_balance_usdt()
    return closed, opened, fills, fills_ok, balance, fills_error


def sync_position_review_unlocked(
    *,
    venue=None,
    full=False,
    database,
    database_lock,
    get_app_setting,
    bitget_ready,
    gate_ready,
    cfd_ready,
    exness_ready,
    venue_position_provider_fn,
    load_gate_credentials_fn,
    gate_cfd_provider_cls,
    exness_position_sync,
    get_state_fn,
):
    ready_map = {
        "bitget": bitget_ready,
        "gate": gate_ready,
        "gate-cfd": cfd_ready,
        "exness": exness_ready,
    }
    if venue is not None:
        if not ready_map.get(venue):
            raise ValueError(f"尚未配置 {venue} 只读 API")
        target_venues = [venue]
    else:
        target_venues = [name for name, ready in ready_map.items() if ready]
        if not target_venues:
            raise ValueError("尚未配置只读 API")

    now_ms = int(time.time() * 1000)
    snapshots = []
    sync_errors = []
    exness_snapshot = None

    def _run_venue(target):
        if target == "bitget":
            since_ms = None if full else _incremental_since_ms(get_app_setting, "bitget", now_ms, max_days=90)
            closed, opened, fills, fills_ok, balance, fills_error = _sync_venue_snapshot(
                venue_position_provider_fn("bitget"), now_ms, since_override_ms=since_ms
            )
            warning = (
                f"Bitget 成交明细同步失败（已保留旧明细）：{fills_error}"
                if not fills_ok and fills_error
                else None
            )
            return (
                "snapshot",
                {
                    "venue": "bitget",
                    "closed": closed,
                    "opened": opened,
                    "fills": fills,
                    "fillsOk": fills_ok,
                    "balance": balance,
                    "balanceKey": "bitget_usdt_total",
                },
                warning,
            )
        if target == "gate":
            since_ms = None if full else _incremental_since_ms(get_app_setting, "gate", now_ms, max_days=90)
            closed, opened, fills, fills_ok, balance, fills_error = _sync_venue_snapshot(
                venue_position_provider_fn("gate"), now_ms, since_override_ms=since_ms
            )
            warning = (
                f"Gate 成交明细同步失败（已保留旧明细）：{fills_error}"
                if not fills_ok and fills_error
                else None
            )
            return (
                "snapshot",
                {
                    "venue": "gate",
                    "closed": closed,
                    "opened": opened,
                    "fills": fills,
                    "fillsOk": fills_ok,
                    "balance": balance,
                    "balanceKey": "gate_usdt_total",
                },
                warning,
            )
        if target == "gate-cfd":
            provider = gate_cfd_provider_cls(load_gate_credentials_fn("gate-cfd"))
            since_ms = None if full else _incremental_since_ms(get_app_setting, "gate-cfd", now_ms, max_days=30)
            if since_ms is not None:
                try:
                    closed = provider.fetch_closed_positions(now_ms, begin_time_ms=since_ms)
                except TypeError:
                    closed = provider.fetch_closed_positions(now_ms)
            else:
                closed = provider.fetch_closed_positions(now_ms)
            opened = provider.fetch_open_positions()
            balance = provider.fetch_balance()
            return (
                "snapshot",
                {
                    "venue": "gate-cfd",
                    "closed": closed,
                    "opened": opened,
                    "fills": [],
                    "fillsOk": False,
                    "balance": balance,
                    "balanceKey": "gate-cfd_usd_total",
                },
                None,
            )
        return ("exness", exness_position_sync.fetch(now_ms), None)

    venue_labels = {
        "bitget": "Bitget",
        "gate": "Gate",
        "gate-cfd": "Gate CFD",
        "exness": "Exness",
    }

    if len(target_venues) == 1:
        only = target_venues[0]
        try:
            kind, data, warn = _run_venue(only)
            if warn:
                sync_errors.append(warn)
            if kind == "exness":
                exness_snapshot = data
            else:
                snapshots.append(data)
        except (RuntimeError, ValueError) as error:
            sync_errors.append(f"{venue_labels[only]}: {error}")
            print(f"[position-review] {venue_labels[only]} 同步失败：{error}", flush=True)
    else:
        with ThreadPoolExecutor(max_workers=len(target_venues)) as executor:
            futures = [(target, executor.submit(_run_venue, target)) for target in target_venues]
            for target, future in futures:
                try:
                    kind, data, warn = future.result()
                    if warn:
                        sync_errors.append(warn)
                    if kind == "exness":
                        exness_snapshot = data
                    else:
                        snapshots.append(data)
                except (RuntimeError, ValueError) as error:
                    sync_errors.append(f"{venue_labels[target]}: {error}")
                    print(f"[position-review] {venue_labels[target]} 同步失败：{error}", flush=True)

    if not snapshots and exness_snapshot is None and sync_errors:
        raise RuntimeError("；".join(sync_errors))
    synced_at = datetime.now().astimezone().isoformat()
    closed_count = 0
    open_count = 0
    with database_lock, database() as connection:
        if exness_snapshot is not None:
            exness_result = exness_position_sync.persist(connection, exness_snapshot, synced_at)
            closed_count += exness_result.get("closedCount", 0)
            open_count += exness_result.get("openCount", 0)
            if exness_result.get("warning"):
                sync_errors.append(exness_result["warning"])
        for snapshot in snapshots:
            persist_venue_sync(
                connection,
                snapshot["venue"],
                snapshot["closed"],
                snapshot["opened"],
                snapshot["fills"],
                snapshot["fillsOk"],
                synced_at,
                snapshot["balanceKey"],
                snapshot["balance"].get("total"),
            )
            closed_count += len(snapshot["closed"])
            open_count += len(snapshot["opened"])
        connection.execute(
            "INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            ("position_review_last_synced_at", synced_at),
        )
    warning = "；".join(sync_errors) if sync_errors else None
    return {
        **get_state_fn(),
        "closedCount": closed_count,
        "openCount": open_count,
        "warning": warning,
    }


def _combined_balance(balances):
    totals = [
        item.get("total")
        for item in balances or []
        if isinstance(item, dict) and item.get("total") is not None
    ]
    if not totals:
        return None
    return {"total": sum(totals)}


def read_position_tags(connection):
    return annotations_store.read_tags(connection, "position_tags")


def list_position_tags(read_database):
    with read_database() as connection:
        return read_position_tags(connection)


def create_position_tag(database, database_lock, name):
    return annotations_store.create_tag(database, database_lock, "position_tags", name, TAG_COLORS)


def delete_position_tag(database, database_lock, tag_id):
    return annotations_store.delete_tag(
        database, database_lock, "position_tags", "position_tag_map", tag_id
    )


def ensure_position_exists(connection, venue, position_id):
    exists = connection.execute(
        "SELECT 1 FROM exchange_positions WHERE venue = ? AND position_id = ?",
        (venue, position_id),
    ).fetchone()
    if exists is None:
        raise ValueError("仓位不存在")


def save_position_note(database, database_lock, payload):
    venue = str(payload.get("venue") or POSITION_REVIEW_VENUE)
    position_id = str(payload.get("positionId") or "").strip()
    note = payload.get("note") or ""
    if not position_id or len(position_id) > 80:
        raise ValueError("仓位 ID 无效")
    return annotations_store.upsert_or_delete_note(
        database,
        database_lock,
        "position_notes",
        ("venue", "position_id"),
        (venue, position_id),
        note,
        before_write=lambda conn: ensure_position_exists(conn, venue, position_id),
    )


def save_position_tag_map(database, database_lock, payload):
    venue = str(payload.get("venue") or POSITION_REVIEW_VENUE)
    position_id = str(payload.get("positionId") or "").strip()
    if not position_id:
        raise ValueError("仓位 ID 无效")
    return annotations_store.replace_tag_map(
        database,
        database_lock,
        "position_tags",
        "position_tag_map",
        ("venue", "position_id"),
        (venue, position_id),
        payload.get("tagIds") or [],
        before_write=lambda conn: ensure_position_exists(conn, venue, position_id),
    )


def read_position_review(connection):
    positions = read_positions(connection)
    enrich_exness_positions(connection, positions)
    return positions


def list_position_review(read_database):
    with read_database() as connection:
        return read_position_review(connection)


def get_position_review_state(read_database, exness_importer):
    import_status = exness_importer.status()
    with read_database() as connection:
        settings = {
            row["key"]: row["value"]
            for row in connection.execute(
                """SELECT key, value FROM app_settings
                   WHERE key IN (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) OR key LIKE 'exness_%'""",
                (
                    "bitget_api_key_enc",
                    "bitget_api_secret_enc",
                    "bitget_api_passphrase_enc",
                    "bitget_last_synced_at",
                    "bitget_usdt_total",
                    "gate_api_key_enc",
                    "gate_api_secret_enc",
                    "gate_last_synced_at",
                    "gate_usdt_total",
                    "position_review_last_synced_at",
                    "gate-cfd_api_key_enc",
                    "gate-cfd_api_secret_enc",
                    "gate-cfd_last_synced_at",
                    "gate-cfd_usd_total",
                ),
            ).fetchall()
        }
        positions = read_position_review(connection)
        tags = read_position_tags(connection)

    def _parse_usdt(raw):
        if raw in (None, ""):
            return None
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            return None

    bitget_configured = bool(
        settings.get("bitget_api_key_enc")
        and settings.get("bitget_api_secret_enc")
        and settings.get("bitget_api_passphrase_enc")
    )
    gate_configured = bool(
        settings.get("gate_api_key_enc") and settings.get("gate_api_secret_enc")
    )
    bitget_total = _parse_usdt(settings.get("bitget_usdt_total"))
    gate_total = _parse_usdt(settings.get("gate_usdt_total"))
    cfd_configured = bool(
        settings.get("gate-cfd_api_key_enc") and settings.get("gate-cfd_api_secret_enc")
    )
    cfd_total = _parse_usdt(settings.get("gate-cfd_usd_total"))
    exness_connection = get_exness_connection_state(read_database, settings)
    exness_balance_matches = bool(exness_connection["configured"]) and (
        "exness_balance_scope" not in settings
        or settings["exness_balance_scope"] == exness_connection["marketKey"]
    )
    exness_total = (
        _parse_usdt(settings.get("exness_balance_total")) if exness_balance_matches else None
    )
    combined = _combined_balance(
        [
            {"total": bitget_total} if bitget_total is not None else {},
            {"total": gate_total} if gate_total is not None else {},
        ]
    )
    return {
        "configured": bitget_configured or gate_configured or cfd_configured or exness_connection["configured"],
        "venues": {
            "bitget": bitget_configured,
            "gate": gate_configured,
            "gate-cfd": cfd_configured,
            "exness": exness_connection["configured"],
        },
        "syncedAt": _later_timestamp(
            settings.get("position_review_last_synced_at"),
            settings.get("bitget_last_synced_at"),
            settings.get("gate_last_synced_at"),
            settings.get("gate-cfd_last_synced_at"),
            settings.get("exness_last_synced_at") if exness_balance_matches else None,
        ),
        "syncedAtByVenue": {
            "bitget": settings.get("bitget_last_synced_at"),
            "gate": settings.get("gate_last_synced_at"),
            "gate-cfd": settings.get("gate-cfd_last_synced_at"),
            "exness": settings.get("exness_last_synced_at") if exness_balance_matches else None,
        },
        "balance": combined,
        "balances": {
            "bitget": {"total": bitget_total} if bitget_total is not None else None,
            "gate": {"total": gate_total} if gate_total is not None else None,
            "gate-cfd": {"total": cfd_total, "currency": "USD"} if cfd_total is not None else None,
            "exness": {"total": exness_total, "currency": settings.get("exness_balance_currency") or None}
            if exness_total is not None
            else None,
        },
        "positions": positions,
        "tags": tags,
        "exnessImport": import_status,
        "exnessMarket": exness_connection,
    }

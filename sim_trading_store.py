"""SQLite-backed 10,000 U simulated trading engine (Perpetual + Global Market CFD)."""

from __future__ import annotations

import json
import math
import re
import time
import uuid
from datetime import datetime, timezone


DEFAULT_ACCOUNT_ID = "default"
DEFAULT_INITIAL_BALANCE = 10000.0
DEFAULT_FEE_MAKER = 0.0002
DEFAULT_FEE_TAKER = 0.00055
DEFAULT_LEVERAGE = 10.0
MAINTENANCE_MARGIN_RATE = 0.005

SIM_MARKETS = {"perpetual", "cfd"}
SIM_MARKET_QUOTE_SOURCES = {
    "perpetual": {"bybit"},
    "cfd": {"gate", "exness"},
}
DEFAULT_QUOTE_SOURCE_BY_MARKET = {
    "perpetual": "bybit",
    "cfd": "gate",
}
SIM_SIDES = {"LONG", "SHORT"}
SIM_ORDER_TYPES = {"MARKET", "LIMIT", "STOP"}
SIM_SAVE_MODES = {"archive_reset", "snapshot"}
SIM_CLOSE_REASONS = {
    "MANUAL",
    "TP",
    "SL",
    "LIQUIDATION",
    "TP_SL_CONFLICT_SL",
    "ARCHIVE_CLOSE",
}

MAX_TITLE_LENGTH = 120
MAX_NOTE_LENGTH = 20000
MAX_CONTEXT_BYTES = 32_768
MAX_FEE_RATE = 0.05
MIN_LEVERAGE = 1.0
MAX_LEVERAGE = 100.0
BALANCE_EPSILON = 1e-9
SYMBOL_RE = re.compile(r"^[A-Z0-9][A-Z0-9._-]{0,63}$")


class SimTradingNotFoundError(LookupError):
    """Raised when a simulated order, position, or saved record does not exist."""


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _now_ms() -> int:
    return int(time.time() * 1000)


def _is_number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def compute_isolated_liq_price(side: str, entry_price: float, leverage: float) -> float:
    if side == "LONG":
        return entry_price * max(0.0001, 1.0 - (1.0 / leverage) + MAINTENANCE_MARGIN_RATE)
    if side == "SHORT":
        return entry_price * (1.0 + (1.0 / leverage) - MAINTENANCE_MARGIN_RATE)
    raise ValueError("交易方向必须为 LONG 或 SHORT")


def _validate_market(market) -> str:
    if not isinstance(market, str) or market not in SIM_MARKETS:
        raise ValueError("模拟交易市场必须为 perpetual 或 cfd")
    return market


def _validate_quote_source(market: str, value) -> str:
    if value is None or (isinstance(value, str) and not value.strip()):
        return DEFAULT_QUOTE_SOURCE_BY_MARKET[market]
    if not isinstance(value, str):
        raise ValueError("行情数据源必须是文本")
    cleaned = value.strip().lower()
    if cleaned not in SIM_MARKET_QUOTE_SOURCES[market]:
        if market == "perpetual":
            raise ValueError("永续合约模拟交易仅支持 bybit 行情源")
        raise ValueError("全球市场模拟交易仅支持 gate 或 exness 行情源")
    return cleaned


def _normalize_quote_source(market: str, raw_value) -> str:
    if isinstance(raw_value, str):
        cleaned = raw_value.strip().lower()
        if cleaned in SIM_MARKET_QUOTE_SOURCES.get(market, ()):
            return cleaned
    return DEFAULT_QUOTE_SOURCE_BY_MARKET.get(market, "bybit")


def _validate_symbol(symbol) -> str:
    if not isinstance(symbol, str):
        raise ValueError("交易品种无效")
    cleaned = symbol.strip().upper()
    if not cleaned or not SYMBOL_RE.fullmatch(cleaned):
        raise ValueError("交易品种格式无效")
    return cleaned


def _validate_side(side) -> str:
    if not isinstance(side, str) or side not in SIM_SIDES:
        raise ValueError("交易方向必须为 LONG 或 SHORT")
    return side


def _validate_positive_price(value, label: str) -> float:
    if not _is_number(value) or float(value) <= 0:
        raise ValueError(f"{label}必须是大于 0 的有效数字")
    return float(value)


def _validate_optional_price(value, label: str) -> float | None:
    if value is None:
        return None
    return _validate_positive_price(value, label)


def _validate_leverage(value) -> float:
    if not _is_number(value):
        raise ValueError("杠杆倍数必须是有效数字")
    lev = float(value)
    if lev < MIN_LEVERAGE or lev > MAX_LEVERAGE:
        raise ValueError(f"杠杆倍数必须在 {int(MIN_LEVERAGE)} 到 {int(MAX_LEVERAGE)} 之间")
    return lev


def _validate_fee_rate(value, label: str) -> float:
    if not _is_number(value):
        raise ValueError(f"{label}必须是有效数字")
    rate = float(value)
    if rate < 0 or rate > MAX_FEE_RATE:
        raise ValueError(f"{label}必须在 0 到 {MAX_FEE_RATE} 之间")
    return rate


def _validate_time_ms(value, default_now: bool = True) -> int:
    if value is None and default_now:
        return _now_ms()
    if not _is_number(value) or not 0 < value <= 8_640_000_000_000_000 or not float(value).is_integer():
        raise ValueError("时间戳必须是大于 0 的毫秒整数")
    return int(value)


def _validate_note(value, label: str = "备注") -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError(f"{label}必须是文本")
    if len(value) > MAX_NOTE_LENGTH:
        raise ValueError(f"{label}长度不能超过 {MAX_NOTE_LENGTH} 个字符")
    return value


def _validate_title(value) -> str:
    if not isinstance(value, str):
        raise ValueError("记录标题必须是文本")
    title = value.strip()
    if not title or len(title) > MAX_TITLE_LENGTH or any(ord(ch) < 32 for ch in title):
        raise ValueError(f"记录标题无效，长度需为 1 到 {MAX_TITLE_LENGTH} 个字符")
    return title


def _validate_close_reason(value, default: str = "MANUAL") -> str:
    if value is None:
        return default
    if not isinstance(value, str) or value not in SIM_CLOSE_REASONS:
        raise ValueError("平仓原因无效")
    return value


def _account_to_dict(row) -> dict:
    return {
        "id": row["id"],
        "initialBalance": float(row["initial_balance"]),
        "balance": float(row["balance"]),
        "feeMaker": float(row["fee_maker"]),
        "feeTaker": float(row["fee_taker"]),
        "defaultLeverage": float(row["default_leverage"]),
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _position_to_dict(row) -> dict:
    raw_quote_source = row["quote_source"] if "quote_source" in row.keys() else ""
    return {
        "id": row["id"],
        "accountId": row["account_id"],
        "market": row["market"],
        "quoteSource": _normalize_quote_source(row["market"], raw_quote_source),
        "symbol": row["symbol"],
        "side": row["side"],
        "status": row["status"],
        "leverage": float(row["leverage"]),
        "margin": float(row["margin"]),
        "initialMargin": float(row["initial_margin"]),
        "quantity": float(row["quantity"]),
        "initialQuantity": float(row["initial_quantity"]),
        "entryPrice": float(row["entry_price"]),
        "exitPrice": float(row["exit_price"]) if row["exit_price"] is not None else None,
        "tpPrice": float(row["tp_price"]) if row["tp_price"] is not None else None,
        "slPrice": float(row["sl_price"]) if row["sl_price"] is not None else None,
        "liqPrice": float(row["liq_price"]),
        "openFee": float(row["open_fee"]),
        "closeFee": float(row["close_fee"]),
        "realizedPnl": float(row["realized_pnl"]),
        "riskAmount": float(row["risk_amount"]) if row["risk_amount"] is not None else None,
        "closeReason": row["close_reason"],
        "note": row["note"],
        "openedAtMs": int(row["opened_at_ms"]),
        "closedAtMs": int(row["closed_at_ms"]) if row["closed_at_ms"] is not None else None,
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _order_to_dict(row) -> dict:
    raw_quote_source = row["quote_source"] if "quote_source" in row.keys() else ""
    return {
        "id": row["id"],
        "accountId": row["account_id"],
        "market": row["market"],
        "quoteSource": _normalize_quote_source(row["market"], raw_quote_source),
        "symbol": row["symbol"],
        "side": row["side"],
        "orderType": row["order_type"],
        "status": row["status"],
        "limitPrice": float(row["limit_price"]),
        "leverage": float(row["leverage"]),
        "margin": float(row["margin"]),
        "quantity": float(row["quantity"]),
        "tpPrice": float(row["tp_price"]) if row["tp_price"] is not None else None,
        "slPrice": float(row["sl_price"]) if row["sl_price"] is not None else None,
        "riskAmount": float(row["risk_amount"]) if row["risk_amount"] is not None else None,
        "createdAtMs": int(row["created_at_ms"]),
        "filledAtMs": int(row["filled_at_ms"]) if row["filled_at_ms"] is not None else None,
        "cancelledAtMs": int(row["cancelled_at_ms"]) if row["cancelled_at_ms"] is not None else None,
        "positionId": row["position_id"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def _snapshot_to_dict(row) -> dict:
    return {
        "id": int(row["id"]),
        "accountId": row["account_id"],
        "timeMs": int(row["time_ms"]),
        "balance": float(row["balance"]),
        "equity": float(row["equity"]),
        "eventType": row["event_type"],
        "refId": row["ref_id"],
        "createdAt": row["created_at"],
    }


def _saved_record_to_dict(row, *, include_details: bool = False) -> dict:
    context = json.loads(row["context_json"]) if row["context_json"] else None
    item = {
        "id": row["id"],
        "title": row["title"],
        "summaryNote": row["summary_note"],
        "saveMode": row["save_mode"],
        "markets": json.loads(row["markets_json"]),
        "symbols": json.loads(row["symbols_json"]),
        "initialBalance": float(row["initial_balance"]),
        "finalEquity": float(row["final_equity"]),
        "realizedPnl": float(row["realized_pnl"]),
        "returnPct": float(row["return_pct"]),
        "totalFees": float(row["total_fees"]),
        "tradeCount": int(row["trade_count"]),
        "winCount": int(row["win_count"]),
        "lossCount": int(row["loss_count"]),
        "winRatePct": float(row["win_rate_pct"]),
        "profitFactor": float(row["profit_factor"]) if row["profit_factor"] is not None else None,
        "maxDrawdownPct": float(row["max_drawdown_pct"]),
        "context": context,
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }
    if include_details:
        trades = json.loads(row["trades_json"])
        if isinstance(trades, list):
            normalized_trades = []
            for trade in trades:
                if isinstance(trade, dict) and "quoteSource" not in trade and "market" in trade:
                    normalized_trades.append(
                        {**trade, "quoteSource": _normalize_quote_source(trade["market"], "")}
                    )
                else:
                    normalized_trades.append(trade)
            item["trades"] = normalized_trades
        else:
            item["trades"] = trades
        item["equityCurve"] = json.loads(row["equity_curve_json"])
    return item


class SimTradingStore:
    """Persistent 10,000 U simulated trading store with isolated margin accounting."""

    def __init__(self, database_factory, read_database_factory, lock):
        self._database = database_factory
        self._read_database = read_database_factory or database_factory
        self._lock = lock

    def _ensure_default_account(self, connection):
        account = connection.execute(
            "SELECT * FROM sim_accounts WHERE id = ?",
            (DEFAULT_ACCOUNT_ID,),
        ).fetchone()
        now = _now_iso()
        if account is None:
            connection.execute(
                """INSERT INTO sim_accounts
                   (id, initial_balance, balance, fee_maker, fee_taker, default_leverage, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    DEFAULT_ACCOUNT_ID,
                    DEFAULT_INITIAL_BALANCE,
                    DEFAULT_INITIAL_BALANCE,
                    DEFAULT_FEE_MAKER,
                    DEFAULT_FEE_TAKER,
                    DEFAULT_LEVERAGE,
                    now,
                    now,
                ),
            )
            account = connection.execute(
                "SELECT * FROM sim_accounts WHERE id = ?",
                (DEFAULT_ACCOUNT_ID,),
            ).fetchone()
        snap = connection.execute(
            "SELECT id FROM sim_equity_snapshots WHERE account_id = ? LIMIT 1",
            (DEFAULT_ACCOUNT_ID,),
        ).fetchone()
        if snap is None:
            connection.execute(
                """INSERT INTO sim_equity_snapshots
                   (account_id, time_ms, balance, equity, event_type, ref_id, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (
                    DEFAULT_ACCOUNT_ID,
                    _now_ms(),
                    float(account["balance"]),
                    float(account["balance"]),
                    "INIT",
                    None,
                    now,
                ),
            )
        return account

    def _read_state_from_connection(self, connection) -> dict | None:
        account = connection.execute(
            "SELECT * FROM sim_accounts WHERE id = ?",
            (DEFAULT_ACCOUNT_ID,),
        ).fetchone()
        if account is None:
            return None
        snapshots = connection.execute(
            "SELECT * FROM sim_equity_snapshots WHERE account_id = ? ORDER BY id ASC",
            (DEFAULT_ACCOUNT_ID,),
        ).fetchall()
        if not snapshots:
            return None
        open_positions = connection.execute(
            """SELECT * FROM sim_positions
               WHERE account_id = ? AND status = 'OPEN'
               ORDER BY opened_at_ms DESC, created_at DESC""",
            (DEFAULT_ACCOUNT_ID,),
        ).fetchall()
        closed_positions = connection.execute(
            """SELECT * FROM sim_positions
               WHERE account_id = ? AND status IN ('CLOSED', 'LIQUIDATED')
               ORDER BY closed_at_ms DESC, opened_at_ms DESC, created_at DESC""",
            (DEFAULT_ACCOUNT_ID,),
        ).fetchall()
        pending_orders = connection.execute(
            """SELECT * FROM sim_orders
               WHERE account_id = ? AND status = 'PENDING'
               ORDER BY created_at_ms DESC, created_at DESC""",
            (DEFAULT_ACCOUNT_ID,),
        ).fetchall()
        saved_records = connection.execute(
            """SELECT id, title, summary_note, save_mode, markets_json, symbols_json,
                      initial_balance, final_equity, realized_pnl, return_pct, total_fees,
                      trade_count, win_count, loss_count, win_rate_pct, profit_factor,
                      max_drawdown_pct, context_json, created_at, updated_at
               FROM sim_saved_records
               ORDER BY created_at DESC, id DESC""",
        ).fetchall()
        return {
            "account": _account_to_dict(account),
            "openPositions": [_position_to_dict(row) for row in open_positions],
            "closedPositions": [_position_to_dict(row) for row in closed_positions],
            "pendingOrders": [_order_to_dict(row) for row in pending_orders],
            "equityCurve": [_snapshot_to_dict(row) for row in snapshots],
            "savedRecords": [_saved_record_to_dict(row, include_details=False) for row in saved_records],
        }

    def _available_balance(
        self,
        connection,
        account_balance: float,
        fee_maker: float,
        fee_taker: float,
    ) -> float:
        used_margin = float(
            connection.execute(
                "SELECT COALESCE(SUM(margin), 0.0) FROM sim_positions WHERE account_id = ? AND status = 'OPEN'",
                (DEFAULT_ACCOUNT_ID,),
            ).fetchone()[0]
        )
        pending_reserved = float(
            connection.execute(
                "SELECT COALESCE(SUM(margin + margin * leverage * "
                "CASE WHEN order_type = 'STOP' THEN ? ELSE ? END), 0.0) "
                "FROM sim_orders WHERE account_id = ? AND status = 'PENDING'",
                (fee_taker, fee_maker, DEFAULT_ACCOUNT_ID),
            ).fetchone()[0]
        )
        return account_balance - used_margin - pending_reserved

    def _record_snapshot(self, connection, time_ms: int, balance: float, equity: float, event_type: str, ref_id: str | None, now: str):
        connection.execute(
            """INSERT INTO sim_equity_snapshots
               (account_id, time_ms, balance, equity, event_type, ref_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (DEFAULT_ACCOUNT_ID, time_ms, balance, equity, event_type, ref_id, now),
        )

    def get_state(self) -> dict:
        with self._read_database() as connection:
            state = self._read_state_from_connection(connection)
            if state is not None:
                return state
        with self._lock, self._database() as connection:
            self._ensure_default_account(connection)
            return self._read_state_from_connection(connection)

    def update_settings(self, payload: dict) -> dict:
        if not isinstance(payload, dict) or not payload:
            raise ValueError("账户设置参数无效")
        allowed = {"feeMaker", "feeTaker", "defaultLeverage"}
        if set(payload) - allowed:
            raise ValueError("包含不支持的账户设置字段")
        with self._lock, self._database() as connection:
            account = self._ensure_default_account(connection)
            fee_maker = (
                _validate_fee_rate(payload["feeMaker"], "Maker 手续费率")
                if "feeMaker" in payload
                else float(account["fee_maker"])
            )
            fee_taker = (
                _validate_fee_rate(payload["feeTaker"], "Taker 手续费率")
                if "feeTaker" in payload
                else float(account["fee_taker"])
            )
            default_leverage = (
                _validate_leverage(payload["defaultLeverage"])
                if "defaultLeverage" in payload
                else float(account["default_leverage"])
            )
            now = _now_iso()
            connection.execute(
                """UPDATE sim_accounts
                   SET fee_maker = ?, fee_taker = ?, default_leverage = ?, updated_at = ?
                   WHERE id = ?""",
                (fee_maker, fee_taker, default_leverage, now, DEFAULT_ACCOUNT_ID),
            )
            updated = connection.execute(
                "SELECT * FROM sim_accounts WHERE id = ?",
                (DEFAULT_ACCOUNT_ID,),
            ).fetchone()
        return {"account": _account_to_dict(updated)}

    def place_order(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError("下单参数必须是对象")
        market = _validate_market(payload.get("market"))
        quote_source = _validate_quote_source(market, payload.get("quoteSource"))
        symbol = _validate_symbol(payload.get("symbol"))
        side = _validate_side(payload.get("side"))
        order_type = payload.get("orderType", "MARKET")
        if not isinstance(order_type, str) or order_type not in SIM_ORDER_TYPES:
            raise ValueError("订单类型必须为 MARKET、LIMIT 或 STOP")
        margin = _validate_positive_price(payload.get("margin"), "保证金")
        tp_price = _validate_optional_price(payload.get("tpPrice"), "止盈价")
        sl_price = _validate_optional_price(payload.get("slPrice"), "止损价")
        mark_price = _validate_optional_price(payload.get("markPrice"), "当前标记价格")
        risk_amount = _validate_optional_price(payload.get("riskAmount"), "风险金额")
        note = _validate_note(payload.get("note"))
        raw_time = payload.get("timeMs")
        if raw_time is None:
            raw_time = payload.get("openedAtMs") if order_type == "MARKET" else payload.get("createdAtMs")
        time_ms = _validate_time_ms(raw_time, default_now=True)

        if order_type == "MARKET":
            raw_price = payload.get("price")
            if raw_price is None:
                raw_price = payload.get("entryPrice")
            exec_price = _validate_positive_price(raw_price, "成交价格")
        elif order_type == "LIMIT":
            raw_price = payload.get("limitPrice")
            if raw_price is None:
                raw_price = payload.get("price")
            exec_price = _validate_positive_price(raw_price, "限价价格")
        else:
            raw_price = payload.get("triggerPrice")
            if raw_price is None:
                raw_price = payload.get("limitPrice")
            if raw_price is None:
                raw_price = payload.get("price")
            exec_price = _validate_positive_price(raw_price, "触发价格")

        if order_type == "STOP" and mark_price is not None:
            if side == "LONG" and exec_price <= mark_price:
                raise ValueError("做多突破价必须高于当前价")
            if side == "SHORT" and exec_price >= mark_price:
                raise ValueError("做空突破价必须低于当前价")

        # Validate TP / SL direction on new order relative to execution/limit/trigger price
        if tp_price is not None:
            if side == "LONG" and tp_price <= exec_price:
                raise ValueError("多单止盈价必须高于入场价")
            if side == "SHORT" and tp_price >= exec_price:
                raise ValueError("空单止盈价必须低于入场价")
        if sl_price is not None:
            if side == "LONG" and sl_price >= exec_price:
                raise ValueError("多单止损价必须低于入场价")
            if side == "SHORT" and sl_price <= exec_price:
                raise ValueError("空单止损价必须高于入场价")

        with self._lock, self._database() as connection:
            account = self._ensure_default_account(connection)
            leverage = (
                _validate_leverage(payload["leverage"])
                if payload.get("leverage") is not None
                else float(account["default_leverage"])
            )
            balance = float(account["balance"])
            fee_maker = float(account["fee_maker"])
            fee_taker = float(account["fee_taker"])
            available = self._available_balance(connection, balance, fee_maker, fee_taker)
            notional = margin * leverage
            quantity = _validate_positive_price(notional / exec_price, "下单数量")
            liq_price = _validate_positive_price(
                compute_isolated_liq_price(side, exec_price, leverage), "强平价"
            )
            if sl_price is not None and (sl_price <= liq_price if side == "LONG" else sl_price >= liq_price):
                raise ValueError("止损价必须在强平前触发，请调整止损或降低杠杆")
            now = _now_iso()

            if order_type == "MARKET":
                open_fee = notional * fee_taker
                if available + BALANCE_EPSILON < margin + open_fee:
                    raise ValueError("可用保证金不足（含开仓手续费）")
                new_balance = balance - open_fee
                pos_id = str(uuid.uuid4())
                connection.execute(
                    "UPDATE sim_accounts SET balance = ?, updated_at = ? WHERE id = ?",
                    (new_balance, now, DEFAULT_ACCOUNT_ID),
                )
                connection.execute(
                    """INSERT INTO sim_positions (
                           id, account_id, market, quote_source, symbol, side, status, leverage,
                           margin, initial_margin, quantity, initial_quantity,
                           entry_price, exit_price, tp_price, sl_price, liq_price,
                           open_fee, close_fee, realized_pnl, risk_amount,
                           close_reason, note, opened_at_ms, closed_at_ms, created_at, updated_at
                       ) VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0.0, ?, ?, NULL, ?, ?, NULL, ?, ?)""",
                    (
                        pos_id,
                        DEFAULT_ACCOUNT_ID,
                        market,
                        quote_source,
                        symbol,
                        side,
                        leverage,
                        margin,
                        margin,
                        quantity,
                        quantity,
                        exec_price,
                        tp_price,
                        sl_price,
                        liq_price,
                        open_fee,
                        -open_fee,
                        risk_amount,
                        note,
                        time_ms,
                        now,
                        now,
                    ),
                )
                self._record_snapshot(
                    connection, time_ms, new_balance, new_balance, "OPEN", pos_id, now
                )
                pos_row = connection.execute(
                    "SELECT * FROM sim_positions WHERE id = ?", (pos_id,)
                ).fetchone()
                state = self._read_state_from_connection(connection)
                return {"state": state, "position": _position_to_dict(pos_row)}

            # LIMIT / STOP order: reserve margin + open fee (maker for LIMIT, taker for STOP)
            reserved_open_fee = notional * (fee_taker if order_type == "STOP" else fee_maker)
            if available + BALANCE_EPSILON < margin + reserved_open_fee:
                raise ValueError("可用保证金不足（含开仓手续费）")
            order_id = str(uuid.uuid4())
            connection.execute(
                """INSERT INTO sim_orders (
                       id, account_id, market, quote_source, symbol, side, order_type, status,
                       limit_price, leverage, margin, quantity, tp_price, sl_price,
                       risk_amount, created_at_ms, filled_at_ms, cancelled_at_ms,
                       position_id, created_at, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)""",
                (
                    order_id,
                    DEFAULT_ACCOUNT_ID,
                    market,
                    quote_source,
                    symbol,
                    side,
                    order_type,
                    exec_price,
                    leverage,
                    margin,
                    quantity,
                    tp_price,
                    sl_price,
                    risk_amount,
                    time_ms,
                    now,
                    now,
                ),
            )
            order_row = connection.execute(
                "SELECT * FROM sim_orders WHERE id = ?", (order_id,)
            ).fetchone()
            state = self._read_state_from_connection(connection)
            return {"state": state, "order": _order_to_dict(order_row)}

    def cancel_order(self, order_id: str) -> dict:
        if not isinstance(order_id, str) or not order_id.strip():
            raise ValueError("挂单 ID 无效")
        with self._lock, self._database() as connection:
            self._ensure_default_account(connection)
            row = connection.execute(
                "SELECT * FROM sim_orders WHERE id = ? AND account_id = ?",
                (order_id, DEFAULT_ACCOUNT_ID),
            ).fetchone()
            if row is None:
                raise SimTradingNotFoundError("模拟挂单不存在")
            if row["status"] != "PENDING":
                raise ValueError("该挂单已成交或已撤销，无法撤销")
            now = _now_iso()
            connection.execute(
                """UPDATE sim_orders
                   SET status = 'CANCELLED', cancelled_at_ms = ?, updated_at = ?
                   WHERE id = ?""",
                (_now_ms(), now, order_id),
            )
            state = self._read_state_from_connection(connection)
        return {"state": state}

    def modify_order(self, order_id: str, payload: dict) -> dict:
        if not isinstance(order_id, str) or not order_id.strip():
            raise ValueError("挂单 ID 无效")
        if not isinstance(payload, dict) or not payload:
            raise ValueError("挂单修改参数无效")
        allowed = {"limitPrice", "triggerPrice", "tpPrice", "slPrice", "markPrice"}
        if set(payload) - allowed:
            raise ValueError("包含不支持的挂单修改字段")
        if not (set(payload) & {"limitPrice", "triggerPrice", "tpPrice", "slPrice"}):
            raise ValueError("挂单修改参数无效")

        with self._lock, self._database() as connection:
            account = self._ensure_default_account(connection)
            row = connection.execute(
                "SELECT * FROM sim_orders WHERE id = ? AND account_id = ?",
                (order_id, DEFAULT_ACCOUNT_ID),
            ).fetchone()
            if row is None:
                raise SimTradingNotFoundError("模拟挂单不存在")
            if row["status"] != "PENDING":
                raise ValueError("该挂单已成交或已撤销，无法修改")

            side = row["side"]
            order_type = row["order_type"]
            margin = float(row["margin"])
            leverage = float(row["leverage"])
            notional = margin * leverage
            price_label = "触发价格" if order_type == "STOP" else "限价价格"
            price_changed = "triggerPrice" in payload or "limitPrice" in payload
            if price_changed:
                raw_price = payload.get("triggerPrice")
                if raw_price is None:
                    raw_price = payload.get("limitPrice")
                new_limit_price = _validate_positive_price(raw_price, price_label)
                if (
                    "triggerPrice" in payload
                    and "limitPrice" in payload
                    and payload["triggerPrice"] is not None
                    and payload["limitPrice"] is not None
                ):
                    alt_price = _validate_positive_price(payload["limitPrice"], price_label)
                    if alt_price != new_limit_price:
                        raise ValueError("triggerPrice 与 limitPrice 不能不一致")
                new_quantity = _validate_positive_price(notional / new_limit_price, "下单数量")
            else:
                new_limit_price = float(row["limit_price"])
                new_quantity = float(row["quantity"])

            mark_price = (
                _validate_optional_price(payload["markPrice"], "当前标记价格")
                if "markPrice" in payload
                else None
            )
            if order_type == "STOP" and mark_price is not None:
                if side == "LONG" and new_limit_price <= mark_price:
                    raise ValueError("做多突破价必须高于当前价")
                if side == "SHORT" and new_limit_price >= mark_price:
                    raise ValueError("做空突破价必须低于当前价")

            new_tp = (
                _validate_optional_price(payload["tpPrice"], "止盈价")
                if "tpPrice" in payload
                else (float(row["tp_price"]) if row["tp_price"] is not None else None)
            )
            new_sl = (
                _validate_optional_price(payload["slPrice"], "止损价")
                if "slPrice" in payload
                else (float(row["sl_price"]) if row["sl_price"] is not None else None)
            )
            if new_tp is not None:
                if side == "LONG" and new_tp <= new_limit_price:
                    raise ValueError("多单止盈价必须高于入场价")
                if side == "SHORT" and new_tp >= new_limit_price:
                    raise ValueError("空单止盈价必须低于入场价")
            if new_sl is not None:
                if side == "LONG" and new_sl >= new_limit_price:
                    raise ValueError("多单止损价必须低于入场价")
                if side == "SHORT" and new_sl <= new_limit_price:
                    raise ValueError("空单止损价必须高于入场价")
            liq_price = _validate_positive_price(
                compute_isolated_liq_price(side, new_limit_price, leverage), "强平价"
            )
            if new_sl is not None and (new_sl <= liq_price if side == "LONG" else new_sl >= liq_price):
                raise ValueError("止损价必须在强平前触发，请调整止损或降低杠杆")

            fee_maker = float(account["fee_maker"])
            fee_taker = float(account["fee_taker"])
            open_fee_rate = fee_taker if order_type == "STOP" else fee_maker
            if new_sl is None:
                new_risk_amount = None
            elif price_changed or "slPrice" in payload:
                computed_risk = (
                    abs(new_limit_price - new_sl) * new_quantity
                    + new_quantity * (new_limit_price * open_fee_rate + new_sl * fee_taker)
                )
                new_risk_amount = (
                    computed_risk if math.isfinite(computed_risk) and computed_risk > 0 else None
                )
            else:
                new_risk_amount = (
                    float(row["risk_amount"]) if row["risk_amount"] is not None else None
                )

            now = _now_iso()
            connection.execute(
                """UPDATE sim_orders
                   SET limit_price = ?, quantity = ?, tp_price = ?, sl_price = ?, risk_amount = ?, updated_at = ?
                   WHERE id = ?""",
                (new_limit_price, new_quantity, new_tp, new_sl, new_risk_amount, now, order_id),
            )
            updated = connection.execute(
                "SELECT * FROM sim_orders WHERE id = ?",
                (order_id,),
            ).fetchone()
            state = self._read_state_from_connection(connection)
        return {"state": state, "order": _order_to_dict(updated)}

    def modify_position(self, position_id: str, payload: dict) -> dict:
        if not isinstance(position_id, str) or not position_id.strip():
            raise ValueError("仓位 ID 无效")
        if not isinstance(payload, dict) or not payload:
            raise ValueError("仓位修改参数无效")
        allowed = {"tpPrice", "slPrice", "note", "markPrice"}
        if set(payload) - allowed:
            raise ValueError("包含不支持的仓位修改字段")
        if not (set(payload) & {"tpPrice", "slPrice", "note"}):
            raise ValueError("仓位修改参数无效")

        with self._lock, self._database() as connection:
            self._ensure_default_account(connection)
            row = connection.execute(
                "SELECT * FROM sim_positions WHERE id = ? AND account_id = ?",
                (position_id, DEFAULT_ACCOUNT_ID),
            ).fetchone()
            if row is None:
                raise SimTradingNotFoundError("模拟仓位不存在")

            is_open = row["status"] == "OPEN"
            if not is_open and ("tpPrice" in payload or "slPrice" in payload):
                raise ValueError("已平仓位不可修改止盈或止损")

            mark_price = (
                _validate_optional_price(payload["markPrice"], "当前标记价格")
                if "markPrice" in payload
                else None
            )
            new_tp = (
                _validate_optional_price(payload["tpPrice"], "止盈价")
                if "tpPrice" in payload
                else (float(row["tp_price"]) if row["tp_price"] is not None else None)
            )
            new_sl = (
                _validate_optional_price(payload["slPrice"], "止损价")
                if "slPrice" in payload
                else (float(row["sl_price"]) if row["sl_price"] is not None else None)
            )
            if is_open and mark_price is not None:
                if "tpPrice" in payload and new_tp is not None:
                    if row["side"] == "LONG" and new_tp <= mark_price:
                        raise ValueError("多单止盈价必须高于当前价")
                    if row["side"] == "SHORT" and new_tp >= mark_price:
                        raise ValueError("空单止盈价必须低于当前价")
                if "slPrice" in payload and new_sl is not None:
                    if row["side"] == "LONG" and new_sl >= mark_price:
                        raise ValueError("多单止损价必须低于当前价")
                    if row["side"] == "SHORT" and new_sl <= mark_price:
                        raise ValueError("空单止损价必须高于当前价")

            if is_open and new_tp is not None and new_sl is not None:
                if row["side"] == "LONG" and new_tp <= new_sl:
                    raise ValueError("多单止盈价必须高于止损价")
                if row["side"] == "SHORT" and new_tp >= new_sl:
                    raise ValueError("空单止盈价必须低于止损价")

            if is_open and "slPrice" in payload and new_sl is not None and (
                new_sl <= row["liq_price"] if row["side"] == "LONG" else new_sl >= row["liq_price"]
            ):
                raise ValueError("止损价必须在强平前触发")
            new_note = _validate_note(payload["note"]) if "note" in payload else row["note"]
            now = _now_iso()
            connection.execute(
                """UPDATE sim_positions
                   SET tp_price = ?, sl_price = ?, note = ?, updated_at = ?
                   WHERE id = ?""",
                (new_tp, new_sl, new_note, now, position_id),
            )
            updated = connection.execute(
                "SELECT * FROM sim_positions WHERE id = ?",
                (position_id,),
            ).fetchone()
            state = self._read_state_from_connection(connection)
        return {"state": state, "position": _position_to_dict(updated)}

    def _check_position_time(self, connection, pos_row, time_ms):
        earliest = pos_row["opened_at_ms"]
        if pos_row["quantity"] < pos_row["initial_quantity"]:
            last_close = connection.execute(
                """SELECT MAX(time_ms) FROM sim_equity_snapshots
                   WHERE account_id = ? AND ref_id = ? AND event_type = 'PARTIAL_CLOSE'""",
                (DEFAULT_ACCOUNT_ID, pos_row["id"]),
            ).fetchone()[0]
            earliest = max(earliest, last_close or 0)
        if time_ms < earliest:
            raise ValueError(f"{pos_row['symbol']} 回放时间早于该仓位最近一次成交，请先推进回放")

    def _close_position_in_tx(
        self,
        connection,
        account,
        pos_row,
        exit_price: float,
        ratio: float,
        time_ms: int,
        close_reason: str,
    ):
        self._check_position_time(connection, pos_row, time_ms)
        # A gap beyond liquidation applies to the entire remaining isolated position,
        # including manual partial closes and automatic archive closes.
        if (exit_price <= pos_row["liq_price"] if pos_row["side"] == "LONG"
                else exit_price >= pos_row["liq_price"]):
            close_reason = "LIQUIDATION"
        elif close_reason == "LIQUIDATION":
            raise ValueError("平仓价格未达到强平价")
        is_full = ratio >= 0.999999 or close_reason == "LIQUIDATION"
        effective_ratio = 1.0 if is_full else ratio
        pos_qty = float(pos_row["quantity"])
        initial_qty = float(pos_row["initial_quantity"])
        pos_margin = float(pos_row["margin"])
        entry_price = float(pos_row["entry_price"])
        side = pos_row["side"]

        closed_qty = pos_qty * effective_ratio
        closed_margin = pos_margin * effective_ratio
        prev_closed_qty = max(0.0, initial_qty - pos_qty)
        new_closed_qty = prev_closed_qty + closed_qty
        prev_exit = float(pos_row["exit_price"]) if pos_row["exit_price"] is not None else 0.0
        weighted_exit = (
            (prev_exit * prev_closed_qty + exit_price * closed_qty) / new_closed_qty
            if new_closed_qty > 0
            else exit_price
        )

        if side == "LONG":
            gross_pnl = (exit_price - entry_price) * closed_qty
        else:
            gross_pnl = (entry_price - exit_price) * closed_qty

        current_balance = float(account["balance"])
        if close_reason == "LIQUIDATION":
            close_fee = 0.0
            effective_loss = min(closed_margin, max(0.0, current_balance))
            net_realized = -effective_loss
        else:
            close_fee = min(
                abs(exit_price * closed_qty) * float(account["fee_taker"]),
                max(0.0, closed_margin + gross_pnl),
            )
            net_realized = gross_pnl - close_fee

        new_balance = current_balance + net_realized
        if close_reason == "LIQUIDATION" and new_balance < 0.0:
            new_balance = 0.0
        new_close_fee = float(pos_row["close_fee"]) + close_fee
        new_realized_pnl = float(pos_row["realized_pnl"]) + net_realized
        if not all(map(math.isfinite, (weighted_exit, new_balance, new_close_fee, new_realized_pnl))):
            raise ValueError("平仓金额超出有效范围")
        now = _now_iso()

        connection.execute(
            "UPDATE sim_accounts SET balance = ?, updated_at = ? WHERE id = ?",
            (new_balance, now, DEFAULT_ACCOUNT_ID),
        )
        if is_full:
            new_status = "LIQUIDATED" if close_reason == "LIQUIDATION" else "CLOSED"
            connection.execute(
                """UPDATE sim_positions
                   SET status = ?, exit_price = ?, closed_at_ms = ?, close_reason = ?,
                       close_fee = ?, realized_pnl = ?, updated_at = ?
                   WHERE id = ?""",
                (
                    new_status,
                    weighted_exit,
                    time_ms,
                    close_reason,
                    new_close_fee,
                    new_realized_pnl,
                    now,
                    pos_row["id"],
                ),
            )
            event_type = close_reason
        else:
            remaining_qty = pos_qty - closed_qty
            remaining_margin = pos_margin - closed_margin
            connection.execute(
                """UPDATE sim_positions
                   SET quantity = ?, margin = ?, exit_price = ?, close_fee = ?, realized_pnl = ?, updated_at = ?
                   WHERE id = ?""",
                (
                    remaining_qty,
                    remaining_margin,
                    weighted_exit,
                    new_close_fee,
                    new_realized_pnl,
                    now,
                    pos_row["id"],
                ),
            )
            event_type = "PARTIAL_CLOSE"

        self._record_snapshot(
            connection, time_ms, new_balance, new_balance, event_type, pos_row["id"], now
        )
        updated_account = connection.execute(
            "SELECT * FROM sim_accounts WHERE id = ?", (DEFAULT_ACCOUNT_ID,)
        ).fetchone()
        updated_pos = connection.execute(
            "SELECT * FROM sim_positions WHERE id = ?", (pos_row["id"],)
        ).fetchone()
        return updated_account, updated_pos

    def close_position(self, position_id: str, payload: dict) -> dict:
        if not isinstance(position_id, str) or not position_id.strip():
            raise ValueError("仓位 ID 无效")
        if not isinstance(payload, dict):
            raise ValueError("平仓参数必须是对象")
        exit_price = _validate_positive_price(payload.get("exitPrice"), "平仓价格")
        raw_ratio = payload.get("ratio", 1.0)
        if not _is_number(raw_ratio) or float(raw_ratio) <= 0 or float(raw_ratio) > 1.0:
            raise ValueError("平仓比例必须在 (0, 1] 之间")
        ratio = float(raw_ratio)
        time_ms = _validate_time_ms(payload.get("timeMs"), default_now=True)
        close_reason = _validate_close_reason(payload.get("closeReason"), default="MANUAL")

        with self._lock, self._database() as connection:
            account = self._ensure_default_account(connection)
            pos_row = connection.execute(
                "SELECT * FROM sim_positions WHERE id = ? AND account_id = ?",
                (position_id, DEFAULT_ACCOUNT_ID),
            ).fetchone()
            if pos_row is None:
                raise SimTradingNotFoundError("模拟仓位不存在")
            if pos_row["status"] != "OPEN":
                raise ValueError("该仓位已平仓，无法重复平仓")
            _, updated_pos = self._close_position_in_tx(
                connection, account, pos_row, exit_price, ratio, time_ms, close_reason
            )
            state = self._read_state_from_connection(connection)
        return {"state": state, "position": _position_to_dict(updated_pos)}

    def settle(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError("撮合结算参数必须是对象")
        events = payload.get("events")
        if not isinstance(events, list):
            raise ValueError("events 必须是数组")

        with self._lock, self._database() as connection:
            account = self._ensure_default_account(connection)
            applied_count = 0
            order_to_position: dict[str, str] = {}

            inverted_tp_ids = []
            for event in events:
                if not isinstance(event, dict):
                    raise ValueError("撮合事件必须是对象")
                event_type = event.get("type")
                if event_type == "FILL_ORDER":
                    order_id = event.get("orderId")
                    if not isinstance(order_id, str) or not order_id.strip():
                        raise ValueError("FILL_ORDER 缺少有效的 orderId")
                    fill_price = _validate_positive_price(event.get("fillPrice"), "成交价")
                    time_ms = _validate_time_ms(event.get("timeMs"), default_now=False)

                    order_row = connection.execute(
                        "SELECT * FROM sim_orders WHERE id = ? AND account_id = ?",
                        (order_id, DEFAULT_ACCOUNT_ID),
                    ).fetchone()
                    if order_row is None or order_row["status"] != "PENDING":
                        continue
                    is_stop = order_row["order_type"] == "STOP"
                    if time_ms <= order_row["created_at_ms"]:
                        raise ValueError("突破单成交时间必须晚于挂单时间" if is_stop else "限价成交时间必须晚于挂单时间")
                    if is_stop:
                        if order_row["side"] == "LONG" and fill_price < order_row["limit_price"]:
                            raise ValueError("多单突破成交价不能低于触发价")
                        if order_row["side"] == "SHORT" and fill_price > order_row["limit_price"]:
                            raise ValueError("空单突破成交价不能高于触发价")
                    elif (fill_price > order_row["limit_price"] if order_row["side"] == "LONG"
                            else fill_price < order_row["limit_price"]):
                        raise ValueError("成交价格不能劣于委托限价")

                    margin = float(order_row["margin"])
                    leverage = float(order_row["leverage"])
                    notional = margin * leverage
                    quantity = _validate_positive_price(notional / fill_price, "成交数量")
                    open_fee = notional * float(account["fee_taker"] if is_stop else account["fee_maker"])
                    current_balance = float(account["balance"])
                    used_margin = float(
                        connection.execute(
                            "SELECT COALESCE(SUM(margin), 0.0) FROM sim_positions WHERE account_id = ? AND status = 'OPEN'",
                            (DEFAULT_ACCOUNT_ID,),
                        ).fetchone()[0]
                    )
                    now = _now_iso()
                    if current_balance + BALANCE_EPSILON < used_margin + margin + open_fee:
                        connection.execute(
                            """UPDATE sim_orders
                               SET status = 'CANCELLED', cancelled_at_ms = ?, updated_at = ?
                               WHERE id = ?""",
                            (time_ms, now, order_id),
                        )
                        continue
                    new_balance = max(0.0, current_balance - open_fee)
                    liq_price = _validate_positive_price(
                        compute_isolated_liq_price(order_row["side"], fill_price, leverage), "强平价"
                    )
                    pos_tp = (
                        float(order_row["tp_price"])
                        if order_row["tp_price"] is not None
                        else None
                    )
                    pos_sl = (
                        float(order_row["sl_price"])
                        if order_row["sl_price"] is not None
                        else None
                    )
                    pos_risk = (
                        float(order_row["risk_amount"])
                        if order_row["risk_amount"] is not None
                        else None
                    )
                    if pos_sl is not None and (
                        pos_sl <= liq_price
                        if order_row["side"] == "LONG"
                        else pos_sl >= liq_price
                    ):
                        pos_sl = None
                        pos_risk = None
                    elif pos_sl is not None and fill_price != float(order_row["limit_price"]):
                        open_fee_rate = float(account["fee_taker"] if is_stop else account["fee_maker"])
                        close_fee_rate = float(account["fee_taker"])
                        computed_risk = (
                            abs(fill_price - pos_sl) * quantity
                            + quantity * (fill_price * open_fee_rate + pos_sl * close_fee_rate)
                        )
                        pos_risk = (
                            computed_risk
                            if math.isfinite(computed_risk) and computed_risk > 0
                            else None
                        )
                    pos_id = str(uuid.uuid4())
                    if pos_tp is not None and (
                        pos_tp <= fill_price if order_row["side"] == "LONG" else pos_tp >= fill_price
                    ):
                        inverted_tp_ids.append((pos_id,))

                    connection.execute(
                        "UPDATE sim_accounts SET balance = ?, updated_at = ? WHERE id = ?",
                        (new_balance, now, DEFAULT_ACCOUNT_ID),
                    )
                    connection.execute(
                        """UPDATE sim_orders
                           SET status = 'FILLED', filled_at_ms = ?, position_id = ?, updated_at = ?
                           WHERE id = ?""",
                        (time_ms, pos_id, now, order_id),
                    )
                    raw_order_qs = order_row["quote_source"] if "quote_source" in order_row.keys() else ""
                    order_quote_source = _normalize_quote_source(order_row["market"], raw_order_qs)
                    connection.execute(
                        """INSERT INTO sim_positions (
                               id, account_id, market, quote_source, symbol, side, status, leverage,
                               margin, initial_margin, quantity, initial_quantity,
                               entry_price, exit_price, tp_price, sl_price, liq_price,
                               open_fee, close_fee, realized_pnl, risk_amount,
                               close_reason, note, opened_at_ms, closed_at_ms, created_at, updated_at
                           ) VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0.0, ?, ?, NULL, '', ?, NULL, ?, ?)""",
                        (
                            pos_id,
                            DEFAULT_ACCOUNT_ID,
                            order_row["market"],
                            order_quote_source,
                            order_row["symbol"],
                            order_row["side"],
                            leverage,
                            margin,
                            margin,
                            quantity,
                            quantity,
                            fill_price,
                            pos_tp,
                            pos_sl,
                            liq_price,
                            open_fee,
                            -open_fee,
                            pos_risk,
                            time_ms,
                            now,
                            now,
                        ),
                    )
                    self._record_snapshot(
                        connection,
                        time_ms,
                        new_balance,
                        new_balance,
                        "STOP_FILL" if is_stop else "LIMIT_FILL",
                        pos_id,
                        now,
                    )
                    account = connection.execute(
                        "SELECT * FROM sim_accounts WHERE id = ?", (DEFAULT_ACCOUNT_ID,)
                    ).fetchone()
                    order_to_position[order_id] = pos_id
                    applied_count += 1

                elif event_type == "CLOSE_POSITION":
                    raw_pos_id = event.get("positionId")
                    raw_order_id = event.get("orderId")
                    pos_id = None
                    if isinstance(raw_pos_id, str) and raw_pos_id.strip():
                        if raw_pos_id.startswith("order:"):
                            ref_order_id = raw_pos_id[len("order:"):]
                            pos_id = order_to_position.get(ref_order_id)
                            if pos_id is None and ref_order_id:
                                ord_row = connection.execute(
                                    "SELECT position_id FROM sim_orders WHERE id = ? AND account_id = ?",
                                    (ref_order_id, DEFAULT_ACCOUNT_ID),
                                ).fetchone()
                                if ord_row is not None and ord_row["position_id"]:
                                    pos_id = ord_row["position_id"]
                        else:
                            pos_id = order_to_position.get(raw_pos_id, raw_pos_id)
                    elif isinstance(raw_order_id, str) and raw_order_id.strip():
                        pos_id = order_to_position.get(raw_order_id)
                        if pos_id is None:
                            ord_row = connection.execute(
                                "SELECT position_id FROM sim_orders WHERE id = ? AND account_id = ?",
                                (raw_order_id, DEFAULT_ACCOUNT_ID),
                            ).fetchone()
                            if ord_row is not None and ord_row["position_id"]:
                                pos_id = ord_row["position_id"]
                    else:
                        raise ValueError("CLOSE_POSITION 缺少有效的 positionId")

                    exit_price = _validate_positive_price(event.get("exitPrice"), "平仓价")
                    time_ms = _validate_time_ms(event.get("timeMs"), default_now=False)
                    close_reason = _validate_close_reason(event.get("closeReason"), default="MANUAL")

                    if not pos_id:
                        continue
                    pos_row = connection.execute(
                        "SELECT * FROM sim_positions WHERE id = ? AND account_id = ?",
                        (pos_id, DEFAULT_ACCOUNT_ID),
                    ).fetchone()
                    if pos_row is None or pos_row["status"] != "OPEN":
                        continue

                    account, _ = self._close_position_in_tx(
                        connection, account, pos_row, exit_price, 1.0, time_ms, close_reason
                    )
                    applied_count += 1

                else:
                    raise ValueError(f"不支持的撮合事件类型：{event_type}")

            # Preserve the original target on actual same-batch exits. An
            # unrelated or skipped close must not leave an inverted live TP.
            if inverted_tp_ids:
                connection.executemany(
                    "UPDATE sim_positions SET tp_price = NULL WHERE id = ? AND status = 'OPEN'",
                    inverted_tp_ids,
                )
            state = self._read_state_from_connection(connection)
        return {"state": state, "appliedCount": applied_count}

    def save_record(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError("保存记录参数必须是对象")
        title = _validate_title(payload.get("title"))
        summary_note = _validate_note(payload.get("summaryNote", ""), label="复盘总结")
        save_mode = payload.get("saveMode")
        if not isinstance(save_mode, str) or save_mode not in SIM_SAVE_MODES:
            raise ValueError("保存模式必须为 archive_reset 或 snapshot")
        close_open_positions = payload.get("closeOpenPositions", False)
        if not isinstance(close_open_positions, bool):
            raise ValueError("自动结算选项必须为布尔值")
        mark_times = payload.get("markTimes", {})
        if not isinstance(mark_times, dict):
            raise ValueError("markTimes 必须是对象")
        mark_prices = payload.get("markPrices")
        if mark_prices is None:
            mark_prices = {}
        if not isinstance(mark_prices, dict):
            raise ValueError("markPrices 必须是对象")
        time_ms = _validate_time_ms(payload.get("timeMs"), default_now=True)
        context = payload.get("context")
        if context is not None:
            if not isinstance(context, dict):
                raise ValueError("context 必须是对象或 null")
            encoded_context = json.dumps(context, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            if len(encoded_context.encode("utf-8")) > MAX_CONTEXT_BYTES:
                raise ValueError("context 数据过大")
        else:
            encoded_context = None

        with self._lock, self._database() as connection:
            account = self._ensure_default_account(connection)
            open_positions = connection.execute(
                "SELECT * FROM sim_positions WHERE account_id = ? AND status = 'OPEN' ORDER BY opened_at_ms ASC",
                (DEFAULT_ACCOUNT_ID,),
            ).fetchall()
            pending_orders = connection.execute(
                "SELECT * FROM sim_orders WHERE account_id = ? AND status = 'PENDING'",
                (DEFAULT_ACCOUNT_ID,),
            ).fetchall()

            if save_mode == "archive_reset" and (open_positions or pending_orders) and not close_open_positions:
                raise ValueError("存在未平仓位或挂单，请先平仓或勾选自动结算后再归档重置")

            def _position_quote_keys(pos_row):
                raw_qs = pos_row["quote_source"] if "quote_source" in pos_row.keys() else ""
                qs = _normalize_quote_source(pos_row["market"], raw_qs)
                scoped = f"{pos_row['market']}:{qs}:{pos_row['symbol']}"
                legacy = f"{pos_row['market']}:{pos_row['symbol']}"
                return qs, scoped, legacy, qs in {"bybit", "gate"}

            def _lookup_mark(mapping: dict, scoped: str, legacy: str, allow_legacy: bool, default=None):
                if scoped in mapping:
                    return mapping[scoped]
                if allow_legacy and legacy in mapping:
                    return mapping[legacy]
                return default

            quotes = {}
            for pos in open_positions:
                _, scoped_key, legacy_key, allow_legacy = _position_quote_keys(pos)
                raw_mark = _lookup_mark(mark_prices, scoped_key, legacy_key, allow_legacy)
                if not _is_number(raw_mark) or raw_mark <= 0:
                    raise ValueError(f"缺少 {pos['symbol']} 的有效报价，请先打开对应品种回放")
                raw_time = _lookup_mark(mark_times, scoped_key, legacy_key, allow_legacy, time_ms)
                quote_time = _validate_time_ms(raw_time, default_now=False)
                quotes[scoped_key] = (float(raw_mark), quote_time)
                if save_mode == "snapshot":
                    self._check_position_time(connection, pos, quote_time)

            if save_mode == "archive_reset":
                for pos in open_positions:
                    _, scoped_key, _, _ = _position_quote_keys(pos)
                    exit_price, quote_time = quotes[scoped_key]
                    account, _ = self._close_position_in_tx(
                        connection, account, pos, exit_price, 1.0, quote_time, "ARCHIVE_CLOSE"
                    )

            account = connection.execute(
                "SELECT * FROM sim_accounts WHERE id = ?", (DEFAULT_ACCOUNT_ID,)
            ).fetchone()
            closed_rows = connection.execute(
                """SELECT * FROM sim_positions
                   WHERE account_id = ? AND status IN ('CLOSED', 'LIQUIDATED')
                   ORDER BY closed_at_ms DESC, opened_at_ms DESC, created_at DESC""",
                (DEFAULT_ACCOUNT_ID,),
            ).fetchall()
            remaining_open_rows = connection.execute(
                """SELECT * FROM sim_positions
                   WHERE account_id = ? AND status = 'OPEN'""",
                (DEFAULT_ACCOUNT_ID,),
            ).fetchall()
            snapshot_rows = connection.execute(
                "SELECT * FROM sim_equity_snapshots WHERE account_id = ? ORDER BY id ASC",
                (DEFAULT_ACCOUNT_ID,),
            ).fetchall()

            closed_trades = [_position_to_dict(row) for row in closed_rows]
            equity_curve = [_snapshot_to_dict(row) for row in snapshot_rows]

            initial_balance = float(account["initial_balance"])
            unrealized_pnl = 0.0
            for pos in remaining_open_rows:
                _, scoped_key, _, _ = _position_quote_keys(pos)
                mark, _ = quotes[scoped_key]
                qty = float(pos["quantity"])
                entry = float(pos["entry_price"])
                unrealized_pnl += (mark - entry) * qty if pos["side"] == "LONG" else (entry - mark) * qty

            final_equity = float(account["balance"]) + unrealized_pnl
            if not math.isfinite(final_equity):
                raise ValueError("快照净值超出有效范围")
            realized_pnl = float(account["balance"]) - initial_balance
            return_pct = ((final_equity - initial_balance) / initial_balance) * 100.0 if initial_balance > 0 else 0.0
            total_fees = sum(t["openFee"] + t["closeFee"] for t in closed_trades)
            total_fees += sum(row["open_fee"] + row["close_fee"] for row in remaining_open_rows)
            if remaining_open_rows:
                # Include the mark-to-market endpoint only in this saved copy.
                equity_curve.append({
                    "id": equity_curve[-1]["id"] + 1, "accountId": DEFAULT_ACCOUNT_ID,
                    "timeMs": time_ms, "balance": account["balance"], "equity": final_equity,
                    "eventType": "SNAPSHOT", "refId": None, "createdAt": _now_iso(),
                })
            trade_count = len(closed_trades)
            win_count = sum(1 for t in closed_trades if t["realizedPnl"] > 0)
            loss_count = sum(1 for t in closed_trades if t["realizedPnl"] < 0)
            win_rate_pct = (win_count / trade_count * 100.0) if trade_count > 0 else 0.0
            gross_profit = sum(t["realizedPnl"] for t in closed_trades if t["realizedPnl"] > 0)
            gross_loss = abs(sum(t["realizedPnl"] for t in closed_trades if t["realizedPnl"] < 0))
            profit_factor = (gross_profit / gross_loss) if gross_loss > 0 else None

            peak = initial_balance
            max_drawdown_pct = 0.0
            for eq in [initial_balance, *[pt["equity"] for pt in equity_curve], final_equity]:
                if eq > peak:
                    peak = eq
                if peak > 0:
                    dd = ((peak - eq) / peak) * 100.0
                    if dd > max_drawdown_pct:
                        max_drawdown_pct = dd

            markets = sorted({t["market"] for t in closed_trades} | {p["market"] for p in remaining_open_rows})
            symbols = sorted({t["symbol"] for t in closed_trades} | {p["symbol"] for p in remaining_open_rows})

            record_id = str(uuid.uuid4())
            now = _now_iso()
            connection.execute(
                """INSERT INTO sim_saved_records (
                       id, title, summary_note, save_mode, markets_json, symbols_json,
                       initial_balance, final_equity, realized_pnl, return_pct, total_fees,
                       trade_count, win_count, loss_count, win_rate_pct, profit_factor,
                       max_drawdown_pct, context_json, trades_json, equity_curve_json,
                       created_at, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    record_id,
                    title,
                    summary_note,
                    save_mode,
                    json.dumps(markets, ensure_ascii=False, separators=(",", ":")),
                    json.dumps(symbols, ensure_ascii=False, separators=(",", ":")),
                    initial_balance,
                    final_equity,
                    realized_pnl,
                    return_pct,
                    total_fees,
                    trade_count,
                    win_count,
                    loss_count,
                    win_rate_pct,
                    profit_factor,
                    max_drawdown_pct,
                    encoded_context,
                    json.dumps(closed_trades, ensure_ascii=False, separators=(",", ":")),
                    json.dumps(equity_curve, ensure_ascii=False, separators=(",", ":")),
                    now,
                    now,
                ),
            )

            if save_mode == "archive_reset":
                connection.execute(
                    "DELETE FROM sim_positions WHERE account_id = ?", (DEFAULT_ACCOUNT_ID,)
                )
                connection.execute(
                    "DELETE FROM sim_orders WHERE account_id = ?", (DEFAULT_ACCOUNT_ID,)
                )
                connection.execute(
                    "DELETE FROM sim_equity_snapshots WHERE account_id = ?", (DEFAULT_ACCOUNT_ID,)
                )
                connection.execute(
                    "UPDATE sim_accounts SET balance = initial_balance, updated_at = ? WHERE id = ?",
                    (now, DEFAULT_ACCOUNT_ID),
                )
                self._record_snapshot(
                    connection, time_ms, initial_balance, initial_balance, "INIT", None, now
                )

            record_row = connection.execute(
                "SELECT * FROM sim_saved_records WHERE id = ?", (record_id,)
            ).fetchone()
            state = self._read_state_from_connection(connection)
        return {
            "state": state,
            "record": _saved_record_to_dict(record_row, include_details=True),
        }

    def get_record(self, record_id: str) -> dict:
        if not isinstance(record_id, str) or not record_id.strip():
            raise ValueError("记录 ID 无效")
        with self._read_database() as connection:
            row = connection.execute(
                "SELECT * FROM sim_saved_records WHERE id = ?", (record_id,)
            ).fetchone()
        if row is None:
            raise SimTradingNotFoundError("模拟交易记录不存在")
        return _saved_record_to_dict(row, include_details=True)

    def update_record(self, record_id: str, payload: dict) -> dict:
        if not isinstance(record_id, str) or not record_id.strip():
            raise ValueError("记录 ID 无效")
        if not isinstance(payload, dict) or not payload:
            raise ValueError("记录更新参数无效")
        allowed = {"title", "summaryNote"}
        if set(payload) - allowed:
            raise ValueError("包含不支持的记录更新字段")
        with self._lock, self._database() as connection:
            row = connection.execute(
                "SELECT * FROM sim_saved_records WHERE id = ?", (record_id,)
            ).fetchone()
            if row is None:
                raise SimTradingNotFoundError("模拟交易记录不存在")
            title = _validate_title(payload["title"]) if "title" in payload else row["title"]
            summary_note = (
                _validate_note(payload["summaryNote"], label="复盘总结")
                if "summaryNote" in payload
                else row["summary_note"]
            )
            now = _now_iso()
            connection.execute(
                "UPDATE sim_saved_records SET title = ?, summary_note = ?, updated_at = ? WHERE id = ?",
                (title, summary_note, now, record_id),
            )
            updated = connection.execute(
                "SELECT * FROM sim_saved_records WHERE id = ?", (record_id,)
            ).fetchone()
        return {"record": _saved_record_to_dict(updated, include_details=True)}

    def delete_record(self, record_id: str) -> dict:
        if not isinstance(record_id, str) or not record_id.strip():
            raise ValueError("记录 ID 无效")
        with self._lock, self._database() as connection:
            cursor = connection.execute(
                "DELETE FROM sim_saved_records WHERE id = ?", (record_id,)
            )
            if cursor.rowcount == 0:
                raise SimTradingNotFoundError("模拟交易记录不存在")
        return {"deleted": True}

    def reset_account(self) -> dict:
        with self._lock, self._database() as connection:
            account = self._ensure_default_account(connection)
            initial_balance = float(account["initial_balance"])
            now = _now_iso()
            connection.execute(
                "DELETE FROM sim_positions WHERE account_id = ?", (DEFAULT_ACCOUNT_ID,)
            )
            connection.execute(
                "DELETE FROM sim_orders WHERE account_id = ?", (DEFAULT_ACCOUNT_ID,)
            )
            connection.execute(
                "DELETE FROM sim_equity_snapshots WHERE account_id = ?", (DEFAULT_ACCOUNT_ID,)
            )
            connection.execute(
                "UPDATE sim_accounts SET balance = initial_balance, updated_at = ? WHERE id = ?",
                (now, DEFAULT_ACCOUNT_ID),
            )
            self._record_snapshot(
                connection, _now_ms(), initial_balance, initial_balance, "INIT", None, now
            )
            state = self._read_state_from_connection(connection)
        return {"state": state}

"""Drawing validation and SQLite persistence for chart, position, and bitlang scopes."""

from __future__ import annotations

import json
import math
import re
from datetime import datetime

from gate_cfd_provider import validate_cfd_position_scope
from market_cache import INTERVAL_MILLISECONDS


VALID_INTERVALS = set(INTERVAL_MILLISECONDS)
VALID_DRAWING_TYPES = {
    "TrendLine", "HorizontalLine", "HorizontalRay", "VerticalLine", "FibRetracement", "Ray",
    "ExtendedLine", "Arrow", "Rectangle", "ParallelChannel", "ShortPosition", "LongPosition",
    "DatePriceRange", "Path", "TextAnnotation", "FixedRangeVolumeProfile", "ArrowMarkUp",
    "ArrowMarkDown", "Brush", "RotatedRectangle", "TradeCanvas",
}
DRAWING_POINT_COUNTS = {
    "TrendLine": 2, "HorizontalLine": 1, "HorizontalRay": 1, "VerticalLine": 1,
    "FibRetracement": 2, "Ray": 2,
    "ExtendedLine": 2, "Arrow": 2, "Rectangle": 2, "ParallelChannel": 3,
    "ShortPosition": 3, "LongPosition": 3, "DatePriceRange": 2, "Path": (2, 500),
    "TextAnnotation": 1, "FixedRangeVolumeProfile": 2, "ArrowMarkUp": 1,
    "ArrowMarkDown": 1, "Brush": (2, 1000), "RotatedRectangle": 3, "TradeCanvas": (1, 5000),
}
SYSTEM_DRAWING_PREFIX = "__system__:"
GLOBAL_DRAWING_SCOPE = "__global__"
MAX_DRAWING_JSON_BYTES = 200_000
BITLANG_TRADE_ID_RE = re.compile(r"^[0-9a-f]{64}$")


def validate_drawing_content(payload):
    if not isinstance(payload, dict):
        raise ValueError("画图记录必须是对象")
    drawing_id = str(payload.get("id", "")).strip()
    tool_type = str(payload.get("toolType", ""))
    if not drawing_id or len(drawing_id) > 100 or drawing_id.startswith(SYSTEM_DRAWING_PREFIX):
        raise ValueError("画图 ID 无效")
    if tool_type not in VALID_DRAWING_TYPES:
        raise ValueError("画图类型无效")
    points = payload.get("points")
    expected = DRAWING_POINT_COUNTS[tool_type]
    valid_point_count = (
        isinstance(points, list)
        and (
            expected[0] <= len(points) <= expected[1]
            if isinstance(expected, tuple)
            else len(points) == expected
        )
    )
    if not valid_point_count:
        raise ValueError("画图控制点数量无效")
    options = payload.get("options")
    if not isinstance(options, dict):
        raise ValueError("画图选项无效")
    anchored = indicator_pane = False
    if tool_type == "TradeCanvas":
        native = options.get("tradeCanvas")
        if (
            not isinstance(native, dict)
            or not isinstance(native.get("type"), str)
            or not 0 < len(native["type"]) <= 100
            or not isinstance(native.get("style"), dict)
        ):
            raise ValueError("TradeCanvas 画图选项无效")
        anchored = native["type"] in ("anchoredText", "anchoredNote")
        indicator_pane = isinstance(native.get("paneId"), str) and bool(native["paneId"])
    normalized_points = []
    for point in points:
        if not isinstance(point, dict):
            raise ValueError("画图控制点无效")
        try:
            timestamp = float(point.get("timestamp"))
            price = float(point.get("price"))
        except (TypeError, ValueError):
            raise ValueError("画图控制点无效") from None
        if not math.isfinite(timestamp) or not math.isfinite(price):
            raise ValueError("画图控制点无效")
        if anchored:
            if not (0 <= timestamp <= 1 and 0 <= price <= 1):
                raise ValueError("画图相对坐标无效")
        elif timestamp <= 0 or (price <= 0 and not indicator_pane):
            raise ValueError("画图控制点无效")
        normalized_points.append({"timestamp": timestamp, "price": price})
    drawing = {
        "id": drawing_id,
        "toolType": tool_type,
        "points": normalized_points,
        "options": options,
    }
    try:
        encoded = json.dumps(
            drawing, ensure_ascii=False, separators=(",", ":"), allow_nan=False
        )
    except (TypeError, ValueError):
        raise ValueError("画图选项无效") from None
    if len(encoded.encode("utf-8")) > MAX_DRAWING_JSON_BYTES:
        raise ValueError("画图记录过大")
    return drawing, encoded


def validate_chart_drawing(payload, validate_review_market_scope):
    if not isinstance(payload, dict):
        raise ValueError("画图记录必须是对象")
    video_id = str(payload.get("videoId", "")).strip()
    symbol = str(payload.get("symbol", ""))
    interval = str(payload.get("interval", ""))
    validate_review_market_scope(symbol, interval)
    if not video_id or "/" in video_id or len(video_id) > 100:
        raise ValueError("视频 ID 无效")
    drawing, encoded = validate_drawing_content(payload)
    return video_id, symbol, interval, drawing, encoded


def clean_bitlang_trade_id(value):
    cleaned = str(value or "").strip().lower()
    if not BITLANG_TRADE_ID_RE.fullmatch(cleaned):
        raise ValueError("交易 ID 无效")
    return cleaned


def validate_position_drawing_scope(venue, position_id, symbol, interval, default_venue="bitget"):
    cleaned_venue = str(venue or default_venue).strip().lower()
    cleaned_position_id = str(position_id or "").strip()
    cleaned_symbol = str(symbol or "").strip().upper()
    cleaned_interval = str(interval or "").strip()
    if not cleaned_venue or len(cleaned_venue) > 30:
        raise ValueError("交易所无效")
    if not cleaned_position_id or len(cleaned_position_id) > 80:
        raise ValueError("仓位 ID 无效")
    if cleaned_venue in {"gate-cfd", "exness"}:
        validate_cfd_position_scope(cleaned_symbol, cleaned_interval)
    elif not re.match(r"^[A-Z0-9]{3,20}USDT$", cleaned_symbol):
        raise ValueError("仓位合约格式无效")
    if cleaned_interval not in VALID_INTERVALS:
        raise ValueError("不支持该 K 线周期")
    return cleaned_venue, cleaned_position_id, cleaned_symbol, cleaned_interval


def ensure_position_drawing_scope_exists(connection, venue, position_id, symbol):
    row = connection.execute(
        """SELECT chart_symbol FROM exchange_positions
           WHERE venue = ? AND position_id = ?""",
        (venue, position_id),
    ).fetchone()
    if row is None:
        raise ValueError("仓位不存在")
    if row["chart_symbol"] != symbol:
        raise ValueError("仓位合约不匹配")


def validate_bitlang_drawing_scope(trade_id, symbol, interval):
    cleaned_trade_id = clean_bitlang_trade_id(trade_id)
    cleaned_symbol = str(symbol or "").strip().upper()
    cleaned_interval = str(interval or "").strip()
    if not re.match(r"^[A-Z0-9]{3,20}USDT$", cleaned_symbol):
        raise ValueError("交易合约格式无效")
    if cleaned_interval not in VALID_INTERVALS:
        raise ValueError("不支持该 K 线周期")
    return cleaned_trade_id, cleaned_symbol, cleaned_interval


def save_scoped_drawing(
    database,
    database_lock,
    table: str,
    scope_columns: tuple[str, ...],
    scope_values: tuple,
    conflict_columns: tuple[str, ...],
    extra_columns: tuple[str, ...],
    extra_values: tuple,
    drawing: dict,
    encoded: str,
    interval: str,
    before_write=None,
) -> dict:
    now = datetime.now().astimezone().isoformat()
    where_cols = (*scope_columns, "id")
    where_sql = " AND ".join(f"{col} = ?" for col in where_cols)
    all_cols = (*scope_columns, "id", *extra_columns, "interval", "tool_type", "tool_json", "created_at", "updated_at")
    placeholders = ", ".join("?" for _ in all_cols)
    conflict_sql = ", ".join(conflict_columns)
    update_cols = (*extra_columns, "interval", "tool_type", "tool_json", "updated_at")
    if set(scope_columns) - set(conflict_columns):
        update_cols = (*(c for c in scope_columns if c not in conflict_columns), *update_cols)
    update_sql = ", ".join(f"{col} = excluded.{col}" for col in update_cols)

    with database_lock, database() as connection:
        if callable(before_write):
            before_write(connection)
        existing = connection.execute(
            f"SELECT created_at FROM {table} WHERE {where_sql}",
            (*scope_values, drawing["id"]),
        ).fetchone()
        created_at = existing["created_at"] if existing else now
        connection.execute(
            f"INSERT INTO {table} ({', '.join(all_cols)}) VALUES ({placeholders}) "
            f"ON CONFLICT({conflict_sql}) DO UPDATE SET {update_sql}",
            (*scope_values, drawing["id"], *extra_values, interval, drawing["toolType"], encoded, created_at, now),
        )
    return {**drawing, "interval": interval}


def list_scoped_drawings(
    read_database,
    table: str,
    filter_columns: tuple[str, ...],
    filter_values: tuple,
    before_read=None,
) -> list[dict]:
    where_sql = " AND ".join(f"{col} = ?" for col in filter_columns)
    with read_database() as connection:
        if callable(before_read):
            before_read(connection)
        rows = connection.execute(
            f"SELECT interval, tool_json FROM {table} WHERE {where_sql} ORDER BY created_at ASC",
            filter_values,
        ).fetchall()
    return [
        {**json.loads(row["tool_json"]), "interval": row["interval"]}
        for row in rows
    ]


def replace_scoped_drawings(
    database,
    database_lock,
    table: str,
    scope_columns: tuple[str, ...],
    scope_values: tuple,
    insert_columns: tuple[str, ...],
    row_builder,
    validated: list,
    before_write=None,
) -> list[dict]:
    now = datetime.now().astimezone().isoformat()
    where_sql = " AND ".join(f"{col} = ?" for col in scope_columns)
    placeholders = ", ".join("?" for _ in insert_columns)
    with database_lock, database() as connection:
        if callable(before_write):
            before_write(connection)
        created_times = {
            row["id"]: row["created_at"]
            for row in connection.execute(
                f"SELECT id, created_at FROM {table} WHERE {where_sql}",
                scope_values,
            ).fetchall()
        }
        connection.execute(
            f"DELETE FROM {table} WHERE {where_sql}",
            scope_values,
        )
        connection.executemany(
            f"INSERT INTO {table} ({', '.join(insert_columns)}) VALUES ({placeholders})",
            [row_builder(item, created_times, now) for item in validated],
        )
    return [{**item[1], "interval": item[0]} for item in validated]


def delete_scoped_drawings(
    database,
    database_lock,
    table: str,
    scope_columns: tuple[str, ...],
    scope_values: tuple,
    drawing_id: str = "",
    before_write=None,
) -> None:
    where_sql = " AND ".join(f"{col} = ?" for col in scope_columns)
    with database_lock, database() as connection:
        if callable(before_write):
            before_write(connection)
        if drawing_id:
            connection.execute(
                f"DELETE FROM {table} WHERE {where_sql} AND id = ?",
                (*scope_values, drawing_id),
            )
            return
        connection.execute(
            f"DELETE FROM {table} WHERE {where_sql}",
            scope_values,
        )


def save_chart_drawing(database, database_lock, payload, validate_review_market_scope):
    _video_id, symbol, interval, drawing, encoded = validate_chart_drawing(
        payload, validate_review_market_scope
    )
    return save_scoped_drawing(
        database,
        database_lock,
        "chart_drawings",
        (),
        (),
        ("id",),
        ("video_id", "symbol"),
        (GLOBAL_DRAWING_SCOPE, symbol),
        drawing,
        encoded,
        interval,
    )


def replace_chart_drawings(database, database_lock, payload, validate_review_market_scope):
    if not isinstance(payload, dict):
        raise ValueError("画图批量记录必须是对象")
    video_id = str(payload.get("videoId", "")).strip()
    symbol = str(payload.get("symbol", ""))
    interval = str(payload.get("interval", ""))
    drawings = payload.get("drawings")
    validate_review_market_scope(symbol, interval)
    if not video_id or "/" in video_id or len(video_id) > 100:
        raise ValueError("视频 ID 无效")
    if not isinstance(drawings, list) or len(drawings) > 500:
        raise ValueError("画图批量记录无效")
    validated = []
    seen_ids = set()
    for drawing in drawings:
        drawing_interval = str(drawing.get("interval", interval))
        drawing_payload = {
            **drawing,
            "videoId": video_id,
            "symbol": symbol,
            "interval": drawing_interval,
        }
        _item_video, item_symbol, item_interval, normalized, encoded = validate_chart_drawing(
            drawing_payload, validate_review_market_scope
        )
        if normalized["id"] in seen_ids:
            raise ValueError("画图 ID 重复")
        seen_ids.add(normalized["id"])
        validated.append((item_interval, normalized, encoded, item_symbol))

    return replace_scoped_drawings(
        database,
        database_lock,
        "chart_drawings",
        ("symbol",),
        (symbol,),
        ("id", "video_id", "symbol", "interval", "tool_type", "tool_json", "created_at", "updated_at"),
        lambda item, created_times, now: (
            item[1]["id"], GLOBAL_DRAWING_SCOPE, item[3], item[0],
            item[1]["toolType"], item[2], created_times.get(item[1]["id"], now), now,
        ),
        validated,
    )


def list_chart_drawings(read_database, video_id, symbol, interval, validate_review_market_scope):
    validate_review_market_scope(symbol, interval)
    if not video_id or "/" in video_id or len(video_id) > 100:
        raise ValueError("视频 ID 无效")
    return list_scoped_drawings(
        read_database, "chart_drawings", ("symbol",), (symbol,)
    )


def delete_chart_drawings(database, database_lock, query, validate_review_market_scope):
    drawing_id = query.get("id", [""])[0]
    video_id = query.get("videoId", [""])[0]
    symbol = query.get("symbol", [""])[0]
    interval = query.get("interval", [""])[0]
    validate_review_market_scope(symbol, interval)
    if not video_id or "/" in video_id or len(video_id) > 100:
        raise ValueError("缺少视频 ID")
    delete_scoped_drawings(
        database, database_lock, "chart_drawings", ("symbol",), (symbol,), drawing_id
    )


def save_position_drawing(database, database_lock, payload, default_venue="bitget"):
    if not isinstance(payload, dict):
        raise ValueError("画图记录必须是对象")
    venue, position_id, symbol, interval = validate_position_drawing_scope(
        payload.get("venue"),
        payload.get("positionId"),
        payload.get("symbol"),
        payload.get("interval"),
        default_venue=default_venue,
    )
    drawing, encoded = validate_drawing_content(payload)
    return save_scoped_drawing(
        database,
        database_lock,
        "position_drawings",
        ("venue", "position_id"),
        (venue, position_id),
        ("venue", "position_id", "id"),
        ("symbol",),
        (symbol,),
        drawing,
        encoded,
        interval,
        before_write=lambda conn: ensure_position_drawing_scope_exists(conn, venue, position_id, symbol),
    )


def list_position_drawings(read_database, venue, position_id, symbol, interval, default_venue="bitget"):
    venue, position_id, symbol, _interval = validate_position_drawing_scope(
        venue, position_id, symbol, interval, default_venue=default_venue
    )
    return list_scoped_drawings(
        read_database,
        "position_drawings",
        ("venue", "position_id", "symbol"),
        (venue, position_id, symbol),
        before_read=lambda conn: ensure_position_drawing_scope_exists(conn, venue, position_id, symbol),
    )


def replace_position_drawings(database, database_lock, payload, default_venue="bitget"):
    if not isinstance(payload, dict):
        raise ValueError("画图批量记录必须是对象")
    venue, position_id, symbol, interval = validate_position_drawing_scope(
        payload.get("venue"),
        payload.get("positionId"),
        payload.get("symbol"),
        payload.get("interval"),
        default_venue=default_venue,
    )
    drawings = payload.get("drawings")
    if not isinstance(drawings, list) or len(drawings) > 500:
        raise ValueError("画图批量记录无效")
    validated = []
    seen_ids = set()
    for item in drawings:
        if not isinstance(item, dict):
            raise ValueError("画图记录必须是对象")
        item_interval = str(item.get("interval", interval))
        if item_interval not in VALID_INTERVALS:
            raise ValueError("不支持该 K 线周期")
        drawing, encoded = validate_drawing_content(item)
        if drawing["id"] in seen_ids:
            raise ValueError("画图 ID 重复")
        seen_ids.add(drawing["id"])
        validated.append((item_interval, drawing, encoded))

    return replace_scoped_drawings(
        database,
        database_lock,
        "position_drawings",
        ("venue", "position_id"),
        (venue, position_id),
        ("venue", "position_id", "id", "symbol", "interval", "tool_type", "tool_json", "created_at", "updated_at"),
        lambda item, created_times, now: (
            venue, position_id, item[1]["id"], symbol, item[0],
            item[1]["toolType"], item[2], created_times.get(item[1]["id"], now), now,
        ),
        validated,
        before_write=lambda conn: ensure_position_drawing_scope_exists(conn, venue, position_id, symbol),
    )


def delete_position_drawings(database, database_lock, query, default_venue="bitget"):
    drawing_id = str(query.get("id", [""])[0]).strip()
    venue, position_id, symbol, _interval = validate_position_drawing_scope(
        query.get("venue", [default_venue])[0],
        query.get("positionId", [""])[0],
        query.get("symbol", [""])[0],
        query.get("interval", [""])[0],
        default_venue=default_venue,
    )
    if drawing_id and (
        len(drawing_id) > 100 or drawing_id.startswith(SYSTEM_DRAWING_PREFIX)
    ):
        raise ValueError("画图 ID 无效")
    delete_scoped_drawings(
        database,
        database_lock,
        "position_drawings",
        ("venue", "position_id"),
        (venue, position_id),
        drawing_id,
        before_write=lambda conn: ensure_position_drawing_scope_exists(conn, venue, position_id, symbol),
    )


def save_bitlang_drawing(database, database_lock, payload):
    if not isinstance(payload, dict):
        raise ValueError("画图记录必须是对象")
    trade_id, symbol, interval = validate_bitlang_drawing_scope(
        payload.get("tradeId"),
        payload.get("symbol"),
        payload.get("interval"),
    )
    drawing, encoded = validate_drawing_content(payload)
    return save_scoped_drawing(
        database,
        database_lock,
        "bitlang_trade_drawings",
        ("trade_id",),
        (trade_id,),
        ("trade_id", "id"),
        ("symbol",),
        (symbol,),
        drawing,
        encoded,
        interval,
    )


def list_bitlang_drawings(read_database, trade_id, symbol, interval):
    trade_id, symbol, _interval = validate_bitlang_drawing_scope(
        trade_id, symbol, interval
    )
    return list_scoped_drawings(
        read_database,
        "bitlang_trade_drawings",
        ("trade_id", "symbol"),
        (trade_id, symbol),
    )


def replace_bitlang_drawings(database, database_lock, payload):
    if not isinstance(payload, dict):
        raise ValueError("画图批量记录必须是对象")
    trade_id, symbol, interval = validate_bitlang_drawing_scope(
        payload.get("tradeId"),
        payload.get("symbol"),
        payload.get("interval"),
    )
    drawings = payload.get("drawings")
    if not isinstance(drawings, list) or len(drawings) > 500:
        raise ValueError("画图批量记录无效")
    validated = []
    seen_ids = set()
    for item in drawings:
        if not isinstance(item, dict):
            raise ValueError("画图记录必须是对象")
        item_interval = str(item.get("interval", interval))
        if item_interval not in VALID_INTERVALS:
            raise ValueError("不支持该 K 线周期")
        drawing, encoded = validate_drawing_content(item)
        if drawing["id"] in seen_ids:
            raise ValueError("画图 ID 重复")
        seen_ids.add(drawing["id"])
        validated.append((item_interval, drawing, encoded))

    return replace_scoped_drawings(
        database,
        database_lock,
        "bitlang_trade_drawings",
        ("trade_id",),
        (trade_id,),
        ("trade_id", "id", "symbol", "interval", "tool_type", "tool_json", "created_at", "updated_at"),
        lambda item, created_times, now: (
            trade_id, item[1]["id"], symbol, item[0],
            item[1]["toolType"], item[2], created_times.get(item[1]["id"], now), now,
        ),
        validated,
    )


def delete_bitlang_drawings(database, database_lock, query):
    drawing_id = str(query.get("id", [""])[0]).strip()
    trade_id, _symbol, _interval = validate_bitlang_drawing_scope(
        query.get("tradeId", [""])[0],
        query.get("symbol", [""])[0],
        query.get("interval", [""])[0],
    )
    if drawing_id and (
        len(drawing_id) > 100 or drawing_id.startswith(SYSTEM_DRAWING_PREFIX)
    ):
        raise ValueError("画图 ID 无效")
    delete_scoped_drawings(
        database, database_lock, "bitlang_trade_drawings", ("trade_id",), (trade_id,), drawing_id
    )

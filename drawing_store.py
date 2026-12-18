"""Shared SQLite persistence for scoped chart, position, and bitlang drawings."""

from __future__ import annotations

import json
from datetime import datetime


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

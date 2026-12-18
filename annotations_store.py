"""Shared SQLite persistence for position review and bitlang trade notes/tags."""

from __future__ import annotations

import sqlite3
from datetime import datetime


def read_tags(connection, tags_table: str) -> list[dict]:
    rows = connection.execute(
        f"SELECT id, name, color FROM {tags_table} ORDER BY name COLLATE NOCASE"
    ).fetchall()
    return [{"id": row["id"], "name": row["name"], "color": row["color"]} for row in rows]


def create_tag(database, database_lock, tags_table: str, name, tag_colors: tuple[str, ...]) -> dict:
    cleaned = str(name or "").strip()
    if not cleaned or len(cleaned) > 32:
        raise ValueError("标签名称为 1–32 个字符")
    color = tag_colors[sum(ord(char) for char in cleaned) % len(tag_colors)]
    with database_lock, database() as connection:
        try:
            connection.execute(
                f"INSERT INTO {tags_table} (name, color) VALUES (?, ?)",
                (cleaned, color),
            )
        except sqlite3.IntegrityError as error:
            raise ValueError("标签已存在") from error
        row = connection.execute(
            f"SELECT id, name, color FROM {tags_table} WHERE name = ?",
            (cleaned,),
        ).fetchone()
    return {"id": row["id"], "name": row["name"], "color": row["color"]}


def delete_tag(database, database_lock, tags_table: str, map_table: str, tag_id) -> dict:
    try:
        cleaned_id = int(tag_id)
    except (TypeError, ValueError):
        raise ValueError("标签 ID 无效")
    if cleaned_id <= 0:
        raise ValueError("标签 ID 无效")
    with database_lock, database() as connection:
        connection.execute(
            f"DELETE FROM {map_table} WHERE tag_id = ?",
            (cleaned_id,),
        )
        connection.execute(
            f"DELETE FROM {tags_table} WHERE id = ?",
            (cleaned_id,),
        )
    return {"ok": True}


def clean_tag_ids(tag_ids) -> list[int]:
    if not isinstance(tag_ids, list) or len(tag_ids) > 20:
        raise ValueError("标签数量无效")
    cleaned_ids = []
    seen_ids = set()
    for item in tag_ids:
        tag_id = int(item)
        if tag_id <= 0:
            raise ValueError("标签无效")
        if tag_id in seen_ids:
            continue
        seen_ids.add(tag_id)
        cleaned_ids.append(tag_id)
    return cleaned_ids


def upsert_or_delete_note(
    database,
    database_lock,
    notes_table: str,
    key_columns: tuple[str, ...],
    key_values: tuple,
    note,
    before_write=None,
) -> dict:
    if not isinstance(note, str) or len(note) > 20000:
        raise ValueError("备注过长")
    updated_at = datetime.now().astimezone().isoformat()
    where_sql = " AND ".join(f"{col} = ?" for col in key_columns)
    cols_sql = ", ".join((*key_columns, "note", "updated_at"))
    placeholders = ", ".join("?" for _ in (*key_columns, "note", "updated_at"))
    conflict_sql = ", ".join(key_columns)
    with database_lock, database() as connection:
        if callable(before_write):
            before_write(connection)
        if note.strip():
            connection.execute(
                f"INSERT INTO {notes_table} ({cols_sql}) VALUES ({placeholders}) "
                f"ON CONFLICT({conflict_sql}) DO UPDATE SET "
                "note = excluded.note, updated_at = excluded.updated_at",
                (*key_values, note, updated_at),
            )
        else:
            connection.execute(
                f"DELETE FROM {notes_table} WHERE {where_sql}",
                key_values,
            )
    return {"ok": True, "updatedAt": updated_at}


def replace_tag_map(
    database,
    database_lock,
    tags_table: str,
    map_table: str,
    key_columns: tuple[str, ...],
    key_values: tuple,
    tag_ids,
    before_write=None,
) -> dict:
    cleaned_ids = clean_tag_ids(tag_ids)
    where_sql = " AND ".join(f"{col} = ?" for col in key_columns)
    insert_cols = ", ".join((*key_columns, "tag_id"))
    insert_placeholders = ", ".join("?" for _ in (*key_columns, "tag_id"))
    with database_lock, database() as connection:
        if callable(before_write):
            before_write(connection)
        connection.execute(
            f"DELETE FROM {map_table} WHERE {where_sql}",
            key_values,
        )
        for tag_id in cleaned_ids:
            tag_exists = connection.execute(
                f"SELECT 1 FROM {tags_table} WHERE id = ?",
                (tag_id,),
            ).fetchone()
            if tag_exists is None:
                raise ValueError("标签不存在")
            connection.execute(
                f"INSERT INTO {map_table} ({insert_cols}) VALUES ({insert_placeholders})",
                (*key_values, tag_id),
            )
    return {"ok": True, "tagIds": cleaned_ids}

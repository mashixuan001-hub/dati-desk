# -*- coding: utf-8 -*-
"""
云端 / 本地双模数据库适配层

- 本地（不配 DATABASE_URL）：走标准库 sqlite3，行为与原来完全一致
- 云端（配 DATABASE_URL）：走 PostgreSQL，把 sqlite 的写法自动翻译过去

目的：业务代码（app.py）一行都不用为云端改写，
      只把 connect() 换成这里的 connect()，SQL 继续按 sqlite 语法写。
"""

import os
import re
import sqlite3

DATABASE_URL = (os.environ.get("DATABASE_URL") or "").strip()

# ---------------------------------------------------------------- 行对象
class Row(dict):
    """既能 row["name"]，也能 row[0]，兼容 sqlite3.Row 的两种取法。"""

    def __getitem__(self, key):
        if isinstance(key, int):
            return tuple(self.values())[key]
        return dict.__getitem__(self, key)


# ---------------------------------------------------------------- SQL 翻译
_RE_PRAGMA = re.compile(r"^\s*PRAGMA\s", re.I)
_RE_DATE_NOW = re.compile(r"date\(\s*'now'\s*,\s*'localtime'\s*\)", re.I)
_RE_DATE_COL = re.compile(r"date\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\)", re.I)
_RE_AUTOINC = re.compile(r"INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT", re.I)
_RE_INSERT = re.compile(r"^\s*INSERT\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)", re.I)
_RE_RETURNING = re.compile(r"\bRETURNING\b", re.I)


def _translate(sql: str, has_id=None):
    """sqlite 语法 -> postgres 语法；返回 None 表示这条语句直接跳过。

    has_id(table) 用来判断这张表有没有 id 列：只有有 id 的插入
    才补 RETURNING id（settings 这种纯键值表没有 id）。
    """
    if _RE_PRAGMA.match(sql):
        return None
    out = _RE_DATE_NOW.sub("CURRENT_DATE", sql)
    out = _RE_DATE_COL.sub(r"(\1)::date", out)
    out = _RE_AUTOINC.sub("BIGSERIAL PRIMARY KEY", out)
    # 图片字节列：sqlite 的 BLOB 对应 postgres 的 BYTEA
    out = re.sub(r"\bBLOB\b", "BYTEA", out)
    out = out.replace("?", "%s")
    m = _RE_INSERT.match(sql)
    if m and not _RE_RETURNING.search(out):
        if has_id is None or has_id(m.group(1)):
            out = out.rstrip().rstrip(";") + " RETURNING id"
    return out


# ---------------------------------------------------------------- 游标
class PgCursor:
    def __init__(self, raw, lastid=None):
        self._raw = raw
        self._lastid = lastid

    @property
    def lastrowid(self):
        return self._lastid

    def fetchone(self):
        r = self._raw.fetchone()
        return Row(r) if r else None

    def fetchall(self):
        return [Row(r) for r in self._raw.fetchall()]

    def __iter__(self):
        return (Row(r) for r in self._raw)


# ---------------------------------------------------------------- 连接
class PgConnection:
    def __init__(self, dsn: str):
        import psycopg2
        import psycopg2.extras
        self._psycopg2 = psycopg2
        self._raw = psycopg2.connect(dsn)
        self._extras = psycopg2.extras
        self._id_cache = {}
        with self._raw.cursor() as c:
            # 统一按北京时间做“今天”的判断
            try:
                c.execute("SET TIME ZONE 'Asia/Shanghai'")
            except Exception:
                pass
        self._raw.commit()

    def _has_id(self, table: str) -> bool:
        """这张表有没有 id 列（决定 INSERT 要不要补 RETURNING id）。"""
        if table in self._id_cache:
            return self._id_cache[table]
        ok = False
        try:
            cur = self._raw.cursor()
            cur.execute(
                "SELECT 1 FROM information_schema.columns "
                "WHERE table_name=%s AND column_name='id' LIMIT 1", (table,))
            ok = cur.fetchone() is not None
            cur.close()
            self._raw.commit()
        except Exception:
            try:
                self._raw.rollback()
            except Exception:
                pass
        self._id_cache[table] = ok
        return ok

    def execute(self, sql: str, params=()):
        text = _translate(sql, self._has_id)
        if text is None:
            return PgCursor(_Empty())
        cur = self._raw.cursor(cursor_factory=self._extras.RealDictCursor)
        cur.execute(text, tuple(params))
        lastid = None
        if _RE_INSERT.match(sql) and _RE_RETURNING.search(text):
            try:
                row = cur.fetchone()
                if row:
                    lastid = row.get("id")
                    return PgCursor(_Empty(), lastid)
            except Exception:
                pass
        return PgCursor(cur, lastid)

    def cursor(self):
        return self._raw.cursor(cursor_factory=self._extras.RealDictCursor)

    def commit(self):
        self._raw.commit()

    def rollback(self):
        self._raw.rollback()

    def close(self):
        try:
            self._raw.commit()
        except Exception:
            pass
        self._raw.close()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        if exc_type is None:
            self._raw.commit()
        else:
            self._raw.rollback()
        return False


class _Empty:
    def fetchone(self):
        return None

    def fetchall(self):
        return []

    def __iter__(self):
        return iter(())


# ---------------------------------------------------------------- 统一入口
def is_pg() -> bool:
    return bool(DATABASE_URL)


def connect(db_path):
    """sqlite 模式传入 db 文件路径；云端模式忽略它。"""
    if is_pg():
        return PgConnection(DATABASE_URL)
    conn = sqlite3.connect(db_path, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    return conn

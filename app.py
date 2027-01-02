#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
答疑分题台 —— 学生答疑批量派单与跟踪系统
纯 Python 标准库实现（无需 pip 安装任何依赖）
启动后电脑本机和同一 Wi-Fi 下的手机都能访问
"""

import atexit
import base64
import json
import mimetypes
import os
import re
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import webbrowser
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import urllib.parse

import dbcompat

# 云端（Render）容器是 UTC，统一按北京时间算“今天”
os.environ.setdefault("TZ", "Asia/Shanghai")
try:
    time.tzset()
except Exception:
    pass

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
UPLOAD_DIR = ROOT / "uploads"
WEB_DIR = ROOT / "web"
DB_PATH = DATA_DIR / "tickets.db"
PUBLIC_URL_FILE = DATA_DIR / "public_url.txt"
PID_FILE = DATA_DIR / "tunnel.pid"

CLOUD = dbcompat.is_pg()
# 云端由平台注入 PORT，且只能绑定这一个端口；本地固定 8123 并允许顺延
PORT = int(os.environ.get("PORT") or 8123) if CLOUD else 8123
MAX_BODY = 60 * 1024 * 1024

DEFAULT_SUBJECTS = ["语文", "数学", "英语", "物理", "化学", "政治", "历史"]
DEFAULT_TEACHERS = [
    ("张老师", ["物理"]),
    ("李梦媛", ["数学"]),
    ("孙明珠", ["数学", "化学"]),
    ("纪荣林", ["物理", "化学"]),
    ("王老师", ["物理"]),
]
URGENCIES = ["普通", "较急", "紧急"]

_db_lock = threading.Lock()


# ---------------------------------------------------------------- 基础工具
def now_str() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def connect():
    return dbcompat.connect(DB_PATH)


def init_db() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    conn = connect()
    try:
        with conn:
            conn.execute("""
                CREATE TABLE IF NOT EXISTS teachers (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL UNIQUE,
                    subjects TEXT NOT NULL DEFAULT '[]',
                    active INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL
                )""")
            conn.execute("""
                CREATE TABLE IF NOT EXISTS tickets (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    code TEXT NOT NULL,
                    student TEXT NOT NULL,
                    subject TEXT NOT NULL,
                    urgency TEXT NOT NULL DEFAULT '普通',
                    remark TEXT DEFAULT '',
                    submitter TEXT DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'pending',
                    teacher_id INTEGER,
                    teacher_name TEXT,
                    created_at TEXT NOT NULL,
                    claimed_at TEXT,
                    finished_at TEXT,
                    confirmed_at TEXT,
                    answer_note TEXT
                )""")
            conn.execute("""
                CREATE TABLE IF NOT EXISTS images (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ticket_id INTEGER NOT NULL,
                    filename TEXT NOT NULL,
                    kind TEXT NOT NULL DEFAULT 'question',
                    created_at TEXT NOT NULL,
                    blob BLOB
                )""")
            conn.execute("""
                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                )""")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_images_ticket ON images(ticket_id)")

            if not conn.execute("SELECT 1 FROM settings WHERE key='subjects'").fetchone():
                conn.execute("INSERT INTO settings(key,value) VALUES(?,?)",
                             ("subjects", json.dumps(DEFAULT_SUBJECTS, ensure_ascii=False)))
            if not conn.execute("SELECT 1 FROM teachers LIMIT 1").fetchone():
                for name, subs in DEFAULT_TEACHERS:
                    conn.execute(
                        "INSERT INTO teachers(name,subjects,created_at) VALUES(?,?,?)",
                        (name, json.dumps(subs, ensure_ascii=False), now_str()))

            # 科目固定为初中七科，每次启动对齐；历史库里多出来的科目一并清掉
            row = conn.execute("SELECT value FROM settings WHERE key='subjects'").fetchone()
            if not row or json.loads(row["value"]) != DEFAULT_SUBJECTS:
                conn.execute("INSERT INTO settings(key,value) VALUES('subjects',?) "
                             "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                             (json.dumps(DEFAULT_SUBJECTS, ensure_ascii=False),))
                for t in list(conn.execute("SELECT id,subjects FROM teachers")):
                    try:
                        old = json.loads(t["subjects"])
                    except Exception:
                        old = []
                    kept = [s for s in old if s in DEFAULT_SUBJECTS]
                    if kept != old:
                        conn.execute("UPDATE teachers SET subjects=? WHERE id=?",
                                     (json.dumps(kept, ensure_ascii=False), t["id"]))
    finally:
        conn.close()
    _migrate_images()


def _table_cols(conn, table: str) -> set:
    cols = set()
    if CLOUD:
        for r in conn.execute(
                "SELECT column_name FROM information_schema.columns WHERE table_name=?", (table,)):
            cols.add(r["column_name"])
    else:
        for r in conn.execute(f"PRAGMA table_info({table})"):
            cols.add(r[1])
    return cols


def _migrate_images() -> None:
    """老库补列：images.blob（图片入库存云端持久）、tickets.confirmed_at（出题人确认完成）。"""
    conn = connect()
    try:
        cols = _table_cols(conn, "images")
        if cols and "blob" not in cols:
            conn.execute("ALTER TABLE images ADD COLUMN blob BLOB")
        tcols = _table_cols(conn, "tickets")
        if tcols and "confirmed_at" not in tcols:
            conn.execute("ALTER TABLE tickets ADD COLUMN confirmed_at TEXT")
        conn.commit()
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
    finally:
        conn.close()


def get_subjects() -> list:
    conn = connect()
    try:
        row = conn.execute("SELECT value FROM settings WHERE key='subjects'").fetchone()
        return json.loads(row["value"]) if row else DEFAULT_SUBJECTS
    finally:
        conn.close()


def get_share_key(conn) -> str:
    """分享二维码里的短口令：重置后旧二维码就进不来了。"""
    row = conn.execute("SELECT value FROM settings WHERE key='share_key'").fetchone()
    if row and row["value"]:
        return row["value"]
    key = os.urandom(3).hex()
    try:
        conn.execute("INSERT INTO settings(key,value) VALUES('share_key',?)", (key,))
        conn.commit()
    except Exception:
        pass
    return key


def reset_share_key(conn) -> str:
    key = os.urandom(3).hex()
    conn.execute("DELETE FROM settings WHERE key='share_key'")
    conn.execute("INSERT INTO settings(key,value) VALUES('share_key',?)", (key,))
    conn.commit()
    return key


def load_image_bytes(data_url: str, kind: str, ticket_id: int):
    """把前端压缩后的 base64 图片转成字节；返回 (文件名, 字节)。

    字节同时进数据库（云端没有持久磁盘，靠这里保住图片），
    本地额外落一份到 uploads 方便直接翻看。
    """
    m = re.match(r"^data:image/([a-zA-Z0-9+]+);base64,(.*)$", data_url or "", re.S)
    if m:
        ext = {"jpeg": "jpg", "jpg": "jpg", "png": "png", "webp": "webp"}.get(m.group(1).lower(), "jpg")
        raw = base64.b64decode(m.group(2))
    else:
        ext, raw = "jpg", base64.b64decode(data_url)
    fname = f"{ticket_id}_{kind}_{int(datetime.now().timestamp() * 1000)}_{os.urandom(3).hex()}.{ext}"
    try:
        UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
        (UPLOAD_DIR / fname).write_bytes(raw)
    except Exception:
        pass  # 云端临时盘不落文件也没关系，字节已在库里
    return fname, raw


# ---------------------------------------------------------------- 业务接口
def api_config(conn, host: str = "") -> dict:
    teachers = [dict(r) for r in conn.execute(
        "SELECT id,name,subjects FROM teachers WHERE active=1 ORDER BY id")]
    for t in teachers:
        try:
            t["subjects"] = json.loads(t["subjects"])
        except Exception:
            t["subjects"] = []
    return {
        "subjects": get_subjects(),
        "urgencies": URGENCIES,
        "teachers": teachers,
        "serverTime": now_str(),
        "publicUrl": public_url(host),
        "shareKey": get_share_key(conn),
        "lanUrl": "" if CLOUD else f"http://{lan_ip()}:{PORT}",
    }


def ticket_rows(conn, where: str = "", params: tuple = ()) -> list:
    sql = f"""
        SELECT t.*,
          (SELECT COUNT(*) FROM images i WHERE i.ticket_id=t.id AND i.kind='question') AS q_count,
          (SELECT COUNT(*) FROM images i WHERE i.ticket_id=t.id AND i.kind='answer') AS a_count
        FROM tickets t {where}
        ORDER BY
          CASE t.status WHEN 'pending' THEN 0 WHEN 'claimed' THEN 1 WHEN 'review' THEN 2 ELSE 3 END,
          CASE t.urgency WHEN '紧急' THEN 0 WHEN '较急' THEN 1 ELSE 2 END,
          t.id DESC
        LIMIT 400
    """
    out = []
    for r in conn.execute(sql, params):
        d = dict(r)
        d["images"] = [i["filename"] for i in conn.execute(
            "SELECT filename FROM images WHERE ticket_id=? AND kind='question' ORDER BY id", (d["id"],))]
        d["answer_images"] = [i["filename"] for i in conn.execute(
            "SELECT filename FROM images WHERE ticket_id=? AND kind='answer' ORDER BY id", (d["id"],))]
        out.append(d)
    return out


def api_tickets(conn, query: dict) -> dict:
    status = (query.get("status") or ["all"])[0]
    subject = (query.get("subject") or [""])[0]
    teacher = (query.get("teacher") or [""])[0]
    submitter = (query.get("submitter") or [""])[0]
    only_id = (query.get("id") or [""])[0]

    conds, params = [], []
    if only_id:
        conds.append("t.id=?")
        params.append(int(only_id))
    if status and status != "all":
        if status == "open":
            conds.append("t.status IN ('pending','claimed','review')")
        elif status == "todo":
            conds.append("t.status IN ('pending','claimed')")
        else:
            conds.append("t.status=?")
            params.append(status)
    if subject and subject != "全部":
        conds.append("t.subject=?")
        params.append(subject)
    if teacher:
        conds.append("t.teacher_id=?")
        params.append(int(teacher))
    if submitter:
        conds.append("t.submitter=?")
        params.append(submitter)

    where = ("WHERE " + " AND ".join(conds)) if conds else ""
    return {"tickets": ticket_rows(conn, where, tuple(params))}


def api_stats(conn) -> dict:
    def one(sql, params=()):
        r = conn.execute(sql, params).fetchone()
        return r[0] if r and r[0] is not None else 0

    total = one("SELECT COUNT(*) FROM tickets")
    pending = one("SELECT COUNT(*) FROM tickets WHERE status='pending'")
    claimed = one("SELECT COUNT(*) FROM tickets WHERE status='claimed'")
    review = one("SELECT COUNT(*) FROM tickets WHERE status='review'")
    done = one("SELECT COUNT(*) FROM tickets WHERE status='done'")
    today_done = one("SELECT COUNT(*) FROM tickets WHERE status='done' AND "
                     "date(COALESCE(confirmed_at, finished_at))=date('now','localtime')")
    today_new = one("SELECT COUNT(*) FROM tickets WHERE date(created_at)=date('now','localtime')")
    q_total = one("SELECT COUNT(*) FROM images WHERE kind='question'")

    teachers = []
    for t in conn.execute("SELECT id,name,subjects FROM teachers WHERE active=1 ORDER BY id"):
        subs = []
        try:
            subs = json.loads(t["subjects"])
        except Exception:
            pass
        c = {}
        for st in ("pending", "claimed", "review", "done"):
            c[st] = one("SELECT COUNT(*) FROM tickets WHERE teacher_id=? AND status=?", (t["id"], st))
        c["open"] = c["claimed"]
        c["total"] = c["pending"] + c["claimed"] + c["review"] + c["done"]
        c["today_done"] = one(
            "SELECT COUNT(*) FROM tickets WHERE teacher_id=? AND status='done' AND "
            "date(COALESCE(confirmed_at, finished_at))=date('now','localtime')",
            (t["id"],))
        teachers.append({"id": t["id"], "name": t["name"], "subjects": subs, **c})

    unassigned = pending

    subjects = []
    for s in get_subjects():
        subjects.append({
            "name": s,
            "pending": one("SELECT COUNT(*) FROM tickets WHERE subject=? AND status='pending'", (s,)),
            "claimed": one("SELECT COUNT(*) FROM tickets WHERE subject=? AND status='claimed'", (s,)),
            "review": one("SELECT COUNT(*) FROM tickets WHERE subject=? AND status='review'", (s,)),
            "done": one("SELECT COUNT(*) FROM tickets WHERE subject=? AND status='done'", (s,)),
        })

    return {
        "summary": {
            "total": total, "pending": pending, "claimed": claimed, "review": review, "done": done,
            "unassigned": unassigned, "today_done": today_done, "today_new": today_new,
            "images": q_total,
            "open": pending + claimed + review,
        },
        "teachers": teachers,
        "subjects": subjects,
        "serverTime": now_str(),
    }


def create_ticket(conn, body: dict) -> dict:
    student = (body.get("student") or "").strip()
    subject = (body.get("subject") or "").strip()
    if not student:
        raise ValueError("请填写学生姓名")
    if not subject:
        raise ValueError("请选择科目")
    imgs = body.get("images") or []
    remark = (body.get("remark") or "").strip()
    if not imgs and not remark:
        raise ValueError("请上传一张题目图片，或在备注里写一句题目内容")

    urgency = body.get("urgency") or "普通"
    if urgency not in URGENCIES:
        urgency = "普通"

    with _db_lock, conn:
        day = datetime.now().strftime("%Y%m%d")
        n = conn.execute("SELECT COUNT(*) FROM tickets WHERE code LIKE ?", (f"RD{day}-%",)).fetchone()[0] + 1
        code = f"RD{day}-{n:03d}"
        cur = conn.execute(
            """INSERT INTO tickets(code,student,subject,urgency,remark,submitter,status,created_at)
               VALUES(?,?,?,?,?,?, 'pending', ?)""",
            (code, student, subject, urgency, remark,
             (body.get("submitter") or "").strip(), now_str()))
        tid = cur.lastrowid
        for data_url in imgs[:30]:
            fname, raw = load_image_bytes(data_url, "question", tid)
            conn.execute("INSERT INTO images(ticket_id,filename,kind,created_at,blob) VALUES(?,?,?,?,?)",
                         (tid, fname, "question", now_str(), raw))
    return {"id": tid, "code": code}


def claim_ticket(conn, body: dict) -> dict:
    tid = int(body.get("id"))
    teacher_id = int(body.get("teacher_id"))
    with _db_lock, conn:
        t = conn.execute("SELECT * FROM tickets WHERE id=?", (tid,)).fetchone()
        if not t:
            raise ValueError("答疑单不存在")
        if t["status"] == "done":
            raise ValueError("该答疑单已完成")
        if t["status"] == "claimed" and t["teacher_id"]:
            raise ValueError("该答疑单已被其他老师认领")
        tr = conn.execute("SELECT name FROM teachers WHERE id=?", (teacher_id,)).fetchone()
        if not tr:
            raise ValueError("老师不存在")
        conn.execute("UPDATE tickets SET status='claimed',teacher_id=?,teacher_name=?,claimed_at=? WHERE id=?",
                     (teacher_id, tr["name"], now_str(), tid))
    return {"ok": True, "teacher": tr["name"]}


def finish_ticket(conn, body: dict) -> dict:
    """老师讲完点「已完成」：不是终点，进入「待出题人确认」。"""
    tid = int(body.get("id"))
    with _db_lock, conn:
        t = conn.execute("SELECT * FROM tickets WHERE id=?", (tid,)).fetchone()
        if not t:
            raise ValueError("答疑单不存在")
        if t["status"] == "pending":
            raise ValueError("这单还没人认领，先认领再标记完成")
        if t["status"] == "done":
            raise ValueError("这一单出题人已经确认完成了，不用再点")
        conn.execute("UPDATE tickets SET status='review', finished_at=?, confirmed_at=NULL, "
                     "answer_note=? WHERE id=?",
                     (now_str(), (body.get("note") or "").strip(), tid))
        for data_url in (body.get("images") or [])[:20]:
            fname, raw = load_image_bytes(data_url, "answer", tid)
            conn.execute("INSERT INTO images(ticket_id,filename,kind,created_at,blob) VALUES(?,?,?,?,?)",
                         (tid, fname, "answer", now_str(), raw))
    return {"ok": True, "status": "review"}


def confirm_ticket(conn, body: dict) -> dict:
    """出题人点「确认完成」：到这里才算真正完成。"""
    tid = int(body.get("id"))
    with _db_lock, conn:
        t = conn.execute("SELECT status FROM tickets WHERE id=?", (tid,)).fetchone()
        if not t:
            raise ValueError("答疑单不存在")
        if t["status"] == "done":
            return {"ok": True, "already": True}
        if t["status"] != "review":
            raise ValueError("这一单老师还没交回，暂时不能确认")
        conn.execute("UPDATE tickets SET status='done', confirmed_at=? WHERE id=?", (now_str(), tid))
    return {"ok": True}


def reject_ticket(conn, body: dict) -> dict:
    """出题人看完不满意：退给同一位老师重讲，或者退回公共池换人。"""
    tid = int(body.get("id"))
    back = (body.get("back") or "claimed")
    with _db_lock, conn:
        t = conn.execute("SELECT status FROM tickets WHERE id=?", (tid,)).fetchone()
        if not t:
            raise ValueError("答疑单不存在")
        if t["status"] != "review":
            raise ValueError("只有等确认的单才能退回")
        if back == "pool":
            conn.execute("""UPDATE tickets SET status='pending', teacher_id=NULL, teacher_name=NULL,
                            claimed_at=NULL, finished_at=NULL, confirmed_at=NULL WHERE id=?""", (tid,))
        else:
            conn.execute("UPDATE tickets SET status='claimed', finished_at=NULL, "
                         "confirmed_at=NULL WHERE id=?", (tid,))
    return {"ok": True, "status": "pending" if back == "pool" else "claimed"}


def handback_ticket(conn, body: dict) -> dict:
    """退回公共池，等别的老师认领"""
    tid = int(body.get("id"))
    with _db_lock, conn:
        t = conn.execute("SELECT status FROM tickets WHERE id=?", (tid,)).fetchone()
        if not t:
            raise ValueError("答疑单不存在")
        if t["status"] != "claimed":
            raise ValueError("只有已认领的单才能退回")
        conn.execute("""UPDATE tickets SET status='pending', teacher_id=NULL, teacher_name=NULL,
                        claimed_at=NULL WHERE id=?""", (tid,))
    return {"ok": True}


def assign_ticket(conn, body: dict) -> dict:
    """管理员直接指派"""
    tid = int(body.get("id"))
    teacher_id = int(body.get("teacher_id"))
    with _db_lock, conn:
        tr = conn.execute("SELECT name FROM teachers WHERE id=?", (teacher_id,)).fetchone()
        if not tr:
            raise ValueError("老师不存在")
        conn.execute("""UPDATE tickets SET status='claimed',teacher_id=?,teacher_name=?,
                        claimed_at=COALESCE(claimed_at, ?) WHERE id=?""",
                     (teacher_id, tr["name"], now_str(), tid))
    return {"ok": True}


def reopen_ticket(conn, body: dict) -> dict:
    tid = int(body.get("id"))
    with _db_lock, conn:
        conn.execute("UPDATE tickets SET status='claimed', finished_at=NULL, confirmed_at=NULL "
                     "WHERE id=? AND status='done'", (tid,))
    return {"ok": True}


def save_teacher(conn, body: dict) -> dict:
    action = body.get("action") or "add"
    with _db_lock, conn:
        if action == "delete":
            conn.execute("UPDATE teachers SET active=0 WHERE id=?", (int(body.get("id")),))
            return {"ok": True}
        name = (body.get("name") or "").strip()
        subs = body.get("subjects") or []
        if action == "update":
            tid = int(body.get("id"))
            if name:
                conn.execute("UPDATE teachers SET name=?, subjects=? WHERE id=?",
                             (name, json.dumps(subs, ensure_ascii=False), tid))
            else:
                conn.execute("UPDATE teachers SET subjects=? WHERE id=?",
                             (json.dumps(subs, ensure_ascii=False), tid))
            return {"ok": True}
        if not name:
            raise ValueError("请填写老师姓名")
        exists = conn.execute("SELECT id FROM teachers WHERE name=?", (name,)).fetchone()
        if exists:
            conn.execute("UPDATE teachers SET active=1, subjects=? WHERE id=?",
                         (json.dumps(subs, ensure_ascii=False), exists["id"]))
            return {"ok": True, "id": exists["id"]}
        cur = conn.execute("INSERT INTO teachers(name,subjects,created_at) VALUES(?,?,?)",
                           (name, json.dumps(subs, ensure_ascii=False), now_str()))
    return {"ok": True, "id": cur.lastrowid}


def export_csv(conn) -> str:
    rows = ticket_rows(conn)
    head = ["编号", "学生", "科目", "紧急程度", "状态", "负责老师", "题目图片数",
            "提交时间", "认领时间", "老师交回时间", "出题人确认时间", "备注", "答疑说明", "发题人"]
    st = {"pending": "待认领", "claimed": "答疑中", "review": "待出题人确认", "done": "已完成"}
    lines = [",".join(head)]
    for r in rows:
        vals = [r["code"], r["student"], r["subject"], r["urgency"], st.get(r["status"], r["status"]),
                r["teacher_name"] or "", str(r["q_count"]), r["created_at"], r["claimed_at"] or "",
                r["finished_at"] or "", r["confirmed_at"] or "",
                (r["remark"] or "").replace(",", "，").replace("\n", " "),
                (r["answer_note"] or "").replace(",", "，").replace("\n", " "), r["submitter"] or ""]
        lines.append(",".join('"%s"' % str(v).replace('"', '""') for v in vals))
    return "\ufeff" + "\r\n".join(lines)


# ---------------------------------------------------------------- HTTP 服务
class Handler(BaseHTTPRequestHandler):
    server_version = "DoubtDesk/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    # -- 响应工具
    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _file(self, path: Path, download_name: str = ""):
        if not path.is_file():
            return self._json({"error": "文件不存在"}, 404)
        data = path.read_bytes()
        ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if download_name:
            self.send_header("Content-Disposition",
                             "attachment; filename*=UTF-8''" + urllib.parse.quote(download_name))
        # 图片可以缓存，页面本身必须每次取最新，避免改了页面还看到旧的
        if path.parent == UPLOAD_DIR:
            self.send_header("Cache-Control", "max-age=600")
        else:
            self.send_header("Cache-Control", "no-store, must-revalidate")
        self.end_headers()
        self.wfile.write(data)

    def _bytes(self, data: bytes, filename: str):
        ctype = mimetypes.guess_type(filename)[0] or "image/jpeg"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "max-age=600")
        self.end_headers()
        self.wfile.write(data)

    def _image(self, filename: str):
        """图片优先从数据库取（云端靠这个），取不到再回落到本地文件。"""
        filename = os.path.basename(filename)
        try:
            conn = connect()
            try:
                row = conn.execute("SELECT blob FROM images WHERE filename=?", (filename,)).fetchone()
            finally:
                conn.close()
            if row:
                blob = row["blob"]
                if isinstance(blob, memoryview):
                    blob = bytes(blob)
                if blob:
                    return self._bytes(blob, filename)
        except Exception:
            pass
        return self._file(UPLOAD_DIR / filename)

    def _body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        if length > MAX_BODY:
            raise ValueError("提交内容过大，请减少图片数量")
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8") or "{}")

    # -- GET
    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        query = urllib.parse.parse_qs(parsed.query)
        try:
            if path.startswith("/api/"):
                conn = connect()
                try:
                    if path == "/api/config":
                        return self._json(api_config(conn, self.headers.get("Host", "")))
                    if path == "/api/tickets":
                        return self._json(api_tickets(conn, query))
                    if path == "/api/stats":
                        return self._json(api_stats(conn))
                    if path == "/api/submitters":
                        names = [r[0] for r in conn.execute(
                            "SELECT DISTINCT submitter FROM tickets WHERE submitter<>'' ORDER BY id DESC LIMIT 30")]
                        return self._json({"names": names})
                    if path == "/api/students":
                        names = [r[0] for r in conn.execute(
                            "SELECT DISTINCT student FROM tickets ORDER BY id DESC LIMIT 200")]
                        return self._json({"names": names})
                finally:
                    conn.close()
                if path == "/api/export.csv":
                    conn = connect()
                    try:
                        data = export_csv(conn).encode("utf-8")
                    finally:
                        conn.close()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/csv; charset=utf-8")
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Content-Disposition",
                                     "attachment; filename*=UTF-8''" +
                                     urllib.parse.quote(f"答疑明细_{datetime.now():%Y%m%d}.csv"))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                return self._json({"error": "接口不存在"}, 404)

            if path.startswith("/uploads/"):
                return self._image(path)

            if path in ("/", "/index.html"):
                return self._file(WEB_DIR / "index.html")

            candidate = WEB_DIR / os.path.basename(path)
            if candidate.is_file():
                return self._file(candidate)
            return self._file(WEB_DIR / "index.html")
        except Exception as e:  # noqa: BLE001
            return self._json({"error": str(e)}, 500)

    # -- POST
    def do_POST(self):
        path = urllib.parse.unquote(urllib.parse.urlparse(self.path).path)
        try:
            body = self._body()
        except Exception as e:  # noqa: BLE001
            return self._json({"error": f"请求解析失败：{e}"}, 400)

        try:
            conn = connect()
            try:
                if path == "/api/tickets":
                    return self._json(create_ticket(conn, body))
                if path == "/api/tickets/claim":
                    return self._json(claim_ticket(conn, body))
                if path == "/api/tickets/finish":
                    return self._json(finish_ticket(conn, body))
                if path == "/api/tickets/confirm":
                    return self._json(confirm_ticket(conn, body))
                if path == "/api/tickets/reject":
                    return self._json(reject_ticket(conn, body))
                if path == "/api/tickets/handback":
                    return self._json(handback_ticket(conn, body))
                if path == "/api/tickets/assign":
                    return self._json(assign_ticket(conn, body))
                if path == "/api/tickets/reopen":
                    return self._json(reopen_ticket(conn, body))
                if path == "/api/teachers":
                    return self._json(save_teacher(conn, body))
                if path == "/api/share/reset":
                    return self._json({"shareKey": reset_share_key(conn)})
            finally:
                conn.close()
            return self._json({"error": "接口不存在"}, 404)
        except ValueError as e:
            return self._json({"error": str(e)}, 400)
        except Exception as e:  # noqa: BLE001
            return self._json({"error": f"服务端错误：{e}"}, 500)


def public_url(host: str = "") -> str:
    """当前公网网址。

    云端部署时就是本站自己的域名（谁访问都能用）；
    本地则是隧道建立后写进来的临时网址，没建好就是空。
    """
    if CLOUD and host:
        return "https://" + host.split(":")[0]
    try:
        return PUBLIC_URL_FILE.read_text(encoding="utf-8").strip()
    except Exception:
        return ""


def lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


TUNNEL_PROC = None
_TUNNEL_STOP = threading.Event()
URL_PATTERN = re.compile(
    r"https://[A-Za-z0-9][A-Za-z0-9.\-]*\.(?:serveousercontent\.com|serveo\.net|lhr\.life|trycloudflare\.com)")


def _ssh_alive(pid: int) -> bool:
    """这个隧道进程身上是否还有 ESTABLISHED 的网络连接。"""
    try:
        out = subprocess.run(["netstat", "-ano"], capture_output=True, text=True,
                             timeout=10).stdout
        tail = f" {pid}"
        for line in out.splitlines():
            if "ESTABLISHED" in line and line.rstrip().endswith(tail):
                return True
    except Exception:
        pass
    return False


def _tunnel_command(port: int):
    """优先用 cloudflared（无提示页），不在则回退 SSH 隧道到 serveo。"""
    cf = ROOT / "cloudflared.exe"
    if cf.exists():
        return [str(cf), "tunnel", "--url", f"http://127.0.0.1:{port}", "--no-autoupdate"]
    return [
        "ssh",
        "-o", "StrictHostKeyChecking=no",
        "-o", "UserKnownHostsFile=NUL",
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=15",
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3",
        "-o", "ExitOnForwardFailure=yes",
        "-R", f"80:127.0.0.1:{port}",
        "serveo.net",
    ]


def start_tunnel(port: int, open_browser: bool = False) -> bool:
    """公网隧道把本机 127.0.0.1:port 映射成 https 网址，掉线自动重连。"""
    global TUNNEL_PROC
    args = _tunnel_command(port)
    flags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW

    def manager():
        first = True
        while not _TUNNEL_STOP.is_set():
            try:
                TUNNEL_PROC = subprocess.Popen(
                    args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                    text=True, encoding="utf-8", errors="replace", bufsize=1,
                    creationflags=flags)
            except Exception as e:  # noqa: BLE001
                print(f"  公网通道未启动（{e}），仅本机/局域网可用")
                return
            try:
                PID_FILE.write_text(str(TUNNEL_PROC.pid), encoding="utf-8")
            except Exception:
                pass
            proc = TUNNEL_PROC
            got = ""
            try:
                for line in proc.stdout:
                    line = line.rstrip()
                    if not line:
                        continue
                    m = URL_PATTERN.search(line)
                    if m and not got:
                        got = m.group(0)
                        try:
                            PUBLIC_URL_FILE.write_text(got, encoding="utf-8")
                        except Exception:
                            pass
                        print("=" * 60)
                        print("  公网网址（发给老师 / 微信里直接发这个）：")
                        print("  " + got)
                        print("=" * 60)
                        if open_browser and first:
                            try:
                                webbrowser.open(got)
                            except Exception:
                                pass
                    elif not got and ("Permission denied" in line or "register" in line or "error" in line.lower()):
                        print("  " + line)
            except Exception:
                pass

            # 进程退出或成为无连接的僵尸：清掉网址，准备重连
            try:
                PUBLIC_URL_FILE.unlink()
            except Exception:
                pass
            if _TUNNEL_STOP.is_set():
                break
            print("  公网通道已断开，20 秒后自动重连……")
            for _ in range(40):
                if _TUNNEL_STOP.is_set():
                    break
                time.sleep(0.5)
            first = False

    def watchdog():
        """每隔 20 秒检查隧道是否真的连着，僵尸进程直接杀掉交给管理器重连。"""
        while not _TUNNEL_STOP.is_set():
            for _ in range(20):
                if _TUNNEL_STOP.is_set():
                    return
                time.sleep(1)
            proc = TUNNEL_PROC
            if proc is None or proc.poll() is not None:
                continue
            if not _ssh_alive(proc.pid):
                print("  检测到隧道连接已失效，正在自动重连……")
                try:
                    proc.terminate()
                except Exception:
                    pass

    def cleanup():
        _TUNNEL_STOP.set()
        p = TUNNEL_PROC
        if p and p.poll() is None:
            try:
                p.terminate()
            except Exception:
                pass
        try:
            PUBLIC_URL_FILE.unlink()
        except Exception:
            pass

    atexit.register(cleanup)
    threading.Thread(target=manager, daemon=True).start()
    threading.Thread(target=watchdog, daemon=True).start()
    return True


def main() -> None:
    init_db()
    port = PORT
    httpd = None
    candidates = [PORT] if CLOUD else range(PORT, PORT + 10)
    for candidate in candidates:
        try:
            httpd = ThreadingHTTPServer(("0.0.0.0", candidate), Handler)
            port = candidate
            break
        except OSError:
            continue
    if httpd is None:
        print(f"端口 {PORT} 被占用，无法启动")
        return

    if CLOUD:
        print("=" * 60)
        print("  答疑分题台 已启动（云端）")
        print(f"  监听端口：{port}")
        print(f"  数据库：{'PostgreSQL' if CLOUD else 'SQLite'}")
        print("=" * 60)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("已停止")
        return

    want_tunnel = "--tunnel" in sys.argv or os.environ.get("DATI_TUNNEL") == "1"
    ip = lan_ip()
    print("=" * 60)
    print("  答疑分题台 已启动")
    print(f"  本机打开：  http://127.0.0.1:{port}")
    print(f"  局域网打开：http://{ip}:{port}   （同一 Wi-Fi）")
    print("  关闭本窗口即停止服务（数据已保存，不会丢）")
    print("=" * 60)

    if want_tunnel:
        print("  正在建立公网通道，约 5-15 秒，请稍候……")
        start_tunnel(port, open_browser=True)
    else:
        try:
            webbrowser.open(f"http://127.0.0.1:{port}")
        except Exception:
            pass

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")


if __name__ == "__main__":
    main()

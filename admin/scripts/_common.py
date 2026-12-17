"""管理画面スクリプトの共通処理（ローカル検証専用・外部通信なし）"""
import hashlib
import importlib.util
import json
import os
import sqlite3
from pathlib import Path

ADMIN = Path(__file__).resolve().parent.parent
ROOT = ADMIN.parent
MIGRATIONS = ADMIN / "migrations"
EXPORT_BASE = ADMIN / ".export"

_local = os.environ.get("LOCALAPPDATA")
if not _local:
    raise SystemExit("LOCALAPPDATA が見つかりません（Windows のローカル領域にDBを置くため必要です）")
# 表記どおりのパス（resolve しない）。アプリによっては LOCALAPPDATA 配下が別の実フォルダーへ
# 振り替えられるため、判定では「表記どおり」と「実体」の両方を比べる（within_local を使う）。
LOCAL_BASE = Path(os.path.abspath(Path(_local) / "shienorica-admin-dev"))
DEFAULT_DB = LOCAL_BASE / "state" / "admin.sqlite"

HASH_FIELDS = ("title", "category", "tags", "excerpt", "cover", "date", "status", "body")


def is_within(path: Path, base: Path) -> bool:
    try:
        path.resolve().relative_to(base.resolve())
        return True
    except ValueError:
        return False


def _strictly_under(path: Path, base: Path) -> bool:
    try:
        return len(path.relative_to(base).parts) > 0
    except ValueError:
        return False


def within_local(path) -> bool:
    """path が %LOCALAPPDATA%\\shienorica-admin-dev 配下か（表記どおり・実体の両方で判定）"""
    raw = Path(os.path.abspath(path))
    paths = {raw, raw.resolve()}
    bases = {LOCAL_BASE, LOCAL_BASE.resolve()}
    return any(_strictly_under(p, b) for p in paths for b in bases)


def ensure_local_db_path(path) -> Path:
    """DB は PC のローカル領域（%LOCALAPPDATA%\\shienorica-admin-dev）配下のみ許可。NAS 上には作らない。"""
    p = Path(os.path.abspath(path))
    if not within_local(p):
        raise SystemExit(f"DB は {LOCAL_BASE} 配下に置いてください: {p}")
    return p


def load_build_module():
    """scripts/build.py を読み取り専用で読み込み、同じ検証ルールを再利用する（build.py は変更しない）"""
    spec = importlib.util.spec_from_file_location("shienorica_build", ROOT / "scripts" / "build.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def connect(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path, isolation_level=None)  # トランザクションは BEGIN/COMMIT で明示的に管理
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def apply_migrations(conn: sqlite3.Connection) -> list:
    """Wrangler と同じ d1_migrations 表で、未適用のマイグレーションだけを適用する"""
    conn.execute("""CREATE TABLE IF NOT EXISTS d1_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)""")
    applied = {r[0] for r in conn.execute("SELECT name FROM d1_migrations")}
    done = []
    for f in sorted(MIGRATIONS.glob("[0-9][0-9][0-9][0-9]_*.sql")):
        if f.name in applied:
            continue
        sql = f.read_text(encoding="utf-8")
        try:
            conn.execute("BEGIN")
            for stmt in split_sql(sql):
                conn.execute(stmt)
            conn.execute("INSERT INTO d1_migrations (name) VALUES (?)", (f.name,))
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
        done.append(f.name)
    return done


def split_sql(sql: str) -> list:
    """コメントを除き、文字列リテラル内の ; を考慮して SQL を分割する"""
    out, buf, in_str, i = [], [], False, 0
    while i < len(sql):
        ch = sql[i]
        if not in_str and sql.startswith("--", i):
            j = sql.find("\n", i)
            i = len(sql) if j < 0 else j
            continue
        if ch == "'":
            if in_str and i + 1 < len(sql) and sql[i + 1] == "'":
                buf.append("''")
                i += 2
                continue
            in_str = not in_str
        if ch == ";" and not in_str:
            s = "".join(buf).strip()
            if s:
                out.append(s)
            buf = []
        else:
            buf.append(ch)
        i += 1
    s = "".join(buf).strip()
    if s:
        out.append(s)
    return out


def normalize_body(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n").rstrip()
    return text + "\n" if text else ""


def normalize_ads(ads):
    """広告・PR表示の設定を比較用に正規化する。未設定・null・{} は None（広告なし）"""
    if not ads or not isinstance(ads, dict) or ads.get("kind") not in ("affiliate", "sponsored"):
        return None
    return {"kind": ads["kind"], "programs": sorted(ads.get("programs") or [])}


def ads_to_json(ads):
    """D1 の ads_json 列に入れる値（広告なしは None = NULL）"""
    n = normalize_ads(ads)
    return json.dumps({"kind": n["kind"], "programs": n["programs"]}, ensure_ascii=False, separators=(",", ":")) if n else None


def ads_from_json(text):
    """D1 の ads_json 列の値を読み取る（NULL・空は None）"""
    if text is None or text == "":
        return None
    return normalize_ads(json.loads(text))


def record_hash(rec: dict) -> str:
    data = {k: rec.get(k) for k in HASH_FIELDS}
    ads = normalize_ads(rec.get("ads"))
    if ads:
        data["ads"] = ads  # 広告なしの記事は従来と同じハッシュになる（取り込み済みの比較基準と互換）
    data["body"] = normalize_body(data.get("body") or "")
    data["tags"] = list(data.get("tags") or [])
    canonical = json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def file_records(content_root: Path, include_samples: bool = False) -> dict:
    """content/posts.json と Markdown から、比較用の記事レコードを作る"""
    posts = json.loads((content_root / "content" / "posts.json").read_text(encoding="utf-8"))
    out = {}
    for p in posts:
        if p.get("isSample") and not include_samples:
            continue
        body_path = content_root / p["body"]
        body = body_path.read_text(encoding="utf-8") if body_path.is_file() else ""
        out[p["slug"]] = {
            "slug": p["slug"], "title": p["title"], "category": p["category"], "tags": list(p.get("tags") or []),
            "excerpt": p.get("excerpt", ""), "cover": p["cover"], "date": p["date"], "updated": p.get("updated", p["date"]),
            "status": p["status"], "body": body, "isSample": bool(p.get("isSample")),
            "ads": normalize_ads(p.get("ads")),
        }
    return out


def sync_state_path(db_path: Path) -> Path:
    return db_path.with_name(db_path.stem + ".sync-state.json")

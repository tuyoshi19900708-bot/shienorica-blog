"""
Wrangler ローカル D1 を扱うスクリプトの共通処理（画像取り込み・コンテンツ移行で共有）

- 対象 D1 の特定（--persist-to 配下に D1 ファイルがちょうど1つ・マイグレーション適用済みのときだけ）
- 読み取り専用での接続（mode=ro）とテーブル内容のハッシュ
- Wrangler 公式 CLI の実行（常に --local。--remote は使わない）
- 安全な環境変数（Cloudflare の認証情報を外し、外部へ届かないプロキシを設定）
- Wrangler（workerd）が起動中かどうかの確認
認証情報・トークンは読み込まず、表示もしない。
"""
import hashlib
import os
import re
import shutil
import sqlite3
import subprocess
from pathlib import Path

import _common as C

DEFAULT_PERSIST = C.LOCAL_BASE / "wrangler"
D1_SUBDIR = Path("v3") / "d1" / "miniflare-D1DatabaseObject"
REQUIRED_MIGRATION = "0001_init.sql"
SECRET_ENV = ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL", "CLOUDFLARE_ACCOUNT_ID", "CF_API_TOKEN", "CF_ACCOUNT_ID")
DATA_TABLES = ("categories", "posts", "post_tags", "media_files", "audit_log", "sync_meta", "sessions", "login_attempts", "d1_migrations")


class WranglerLocalError(Exception):
    pass


def default_wrangler_js() -> Path:
    return C.ROOT / "node_modules" / "wrangler" / "bin" / "wrangler.js"


def node_path() -> str:
    return shutil.which("node") or r"C:\Program Files\nodejs\node.exe"


def find_d1_file(persist_dir: Path) -> Path:
    d1_dir = Path(persist_dir) / D1_SUBDIR
    if not d1_dir.is_dir():
        raise WranglerLocalError(f"Wrangler のローカル D1 が見つかりません: {d1_dir}\n"
                                 "  先に `wrangler pages dev`（--persist-to 同じ場所）を一度起動し、マイグレーションを適用してください。")
    files = sorted(p for p in d1_dir.glob("*.sqlite") if p.name != "metadata.sqlite")
    if len(files) != 1:
        raise WranglerLocalError(f"D1 のファイルがちょうど1つではありません（{len(files)} 個）: {d1_dir}\n  対象を特定できないため中止します。")
    return files[0]


def connect_ro(db_file: Path) -> sqlite3.Connection:
    """読み取り専用で開く（DB は変更しない）"""
    try:
        return sqlite3.connect("file:" + Path(db_file).as_posix() + "?mode=ro", uri=True)
    except sqlite3.Error as e:
        raise WranglerLocalError(f"D1 を読み取れません: {e}")


def check_schema(con: sqlite3.Connection, tables=("d1_migrations", "media_files", "posts", "audit_log")):
    names = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    for t in tables:
        if t not in names:
            raise WranglerLocalError(f"D1 に {t} 表がありません。マイグレーションが適用されていない可能性があります。")
    if REQUIRED_MIGRATION not in {r[0] for r in con.execute("SELECT name FROM d1_migrations")}:
        raise WranglerLocalError(f"{REQUIRED_MIGRATION} が適用されていません。")


def table_hashes(db_file: Path, tables=DATA_TABLES) -> dict:
    """各テーブルの全行のハッシュ（読み取り専用）。バックアップ・不変性の確認に使う"""
    con = connect_ro(db_file)
    try:
        names = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        out = {}
        for t in tables:
            if t in names:
                rows = con.execute(f'SELECT * FROM "{t}" ORDER BY 1, 2' if t != "media_files" else 'SELECT * FROM "media_files" ORDER BY 1').fetchall()
                out[t] = hashlib.sha256(repr(rows).encode("utf-8")).hexdigest()
        return out
    finally:
        con.close()


def database_name(config_dir: Path) -> str:
    toml = (Path(config_dir) / "wrangler.toml").read_text(encoding="utf-8")
    m = re.search(r'database_name\s*=\s*"([^"]+)"', toml)
    if not m:
        raise WranglerLocalError("wrangler.toml に database_name がありません")
    return m.group(1)


def wrangler_command(config_dir: Path, persist_dir: Path, sql_file: Path, wrangler_js: Path, node: str) -> list:
    cmd = [node, str(wrangler_js), "d1", "execute", database_name(config_dir), "--local",
           "--persist-to", str(persist_dir), "--file", str(sql_file)]
    if "--local" not in cmd or any(a == "--remote" for a in cmd):
        raise WranglerLocalError("ローカル以外への実行は許可していません")
    return cmd


def safe_env() -> dict:
    env = os.environ.copy()
    for k in SECRET_ENV:
        env.pop(k, None)
    env["WRANGLER_SEND_METRICS"] = "false"
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        env[k] = "http://127.0.0.1:9"   # 外部へ届かないプロキシ（ローカル処理には影響しない）
    env["NO_PROXY"] = env["no_proxy"] = "localhost,127.0.0.1"
    env["CI"] = "true"                  # 対話的な確認を出さない
    return env


def run_sql_file(config_dir: Path, persist_dir: Path, sql_file: Path, wrangler_js: Path, node: str, timeout=300):
    """Wrangler 公式 CLI で SQL ファイルをローカル D1 に実行する。
    ローカルの --file 実行は、途中の文が失敗するとファイル全体が取り消される（隔離 D1 で確認済み）。"""
    if not Path(wrangler_js).is_file():
        raise WranglerLocalError(f"Wrangler が見つかりません: {wrangler_js}")
    cmd = wrangler_command(config_dir, persist_dir, sql_file, wrangler_js, node)
    return subprocess.run(cmd, cwd=config_dir, env=safe_env(), stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)


def workerd_running() -> bool:
    """Wrangler の実行環境（workerd.exe）が動いているか。動いている間はバックアップ・書き込みをしない"""
    try:
        r = subprocess.run(["tasklist", "/FI", "IMAGENAME eq workerd.exe", "/FO", "CSV", "/NH"],
                           capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return True  # 判断できないときは安全側（動いているとみなす）
    return "workerd.exe" in r.stdout.lower()


def sql_text(value: str) -> str:
    """文字列を 16 進表記の SQL リテラルにする（引用符・; ・改行の影響を受けない）"""
    return "CAST(X'" + str(value).encode("utf-8").hex().upper() + "' AS TEXT)"

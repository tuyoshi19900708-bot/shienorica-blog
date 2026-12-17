"""
assets/img の画像一覧を、Wrangler のローカル D1（media_files）へ追加する。

  プレビュー（既定・読み取り専用。DB は一切変更しない）
      python admin/scripts/import_media_wrangler.py
  追加（プレビューで表示された計画番号を指定したときだけ）
      python admin/scripts/import_media_wrangler.py --apply --plan <計画番号>

安全対策
  - 追加は Wrangler 公式 CLI（d1 execute --local --persist-to --file）で行う。--remote は使わない
  - SQL は INSERT OR IGNORE のみ。既存行の更新・削除はしない
  - 書き込み直前に対象 DB と画像候補を再検査し、計画番号が一致しなければ中止する
  - 対象 DB は「既存の D1 ファイルが1つだけあり、0001_init.sql 適用済み」の場合のみ（誤った場所に新しい DB を作らない）
  - 元に戻す SQL（ロールバック用）を %LOCALAPPDATA% に保存するだけで、自動では実行しない
  - Wrangler 実行時は Cloudflare の認証用環境変数を外し、外部への通信も届かない設定にする
  - 認証情報・トークンは読み込まず、表示もしない
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common as C  # noqa: E402
import media_scan  # noqa: E402
import wrangler_local as WL  # noqa: E402

# Wrangler 共通処理（wrangler_local.py）。既存の名前はそのまま使えるように残す
DEFAULT_PERSIST = WL.DEFAULT_PERSIST
DEFAULT_UNDO_DIR = C.LOCAL_BASE / "media-import"
D1_SUBDIR = WL.D1_SUBDIR
REQUIRED_MIGRATION = WL.REQUIRED_MIGRATION
SECRET_ENV = WL.SECRET_ENV
ImportError_ = WL.WranglerLocalError
find_d1_file = WL.find_d1_file
safe_env = WL.safe_env
wrangler_command = WL.wrangler_command


# ---------------------------------------------------------------- 対象 DB の読み取り（読み取り専用）
def read_db_state(db_file: Path) -> dict:
    """読み取り専用（mode=ro）で開き、登録済みの画像と、記事から参照されている画像を返す"""
    uri = "file:" + db_file.as_posix() + "?mode=ro"
    try:
        con = sqlite3.connect(uri, uri=True)
    except sqlite3.Error as e:
        raise ImportError_(f"D1 を読み取れません: {e}")
    try:
        tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        for t in ("d1_migrations", "media_files", "posts", "audit_log"):
            if t not in tables:
                raise ImportError_(f"D1 に {t} 表がありません。マイグレーションが適用されていない可能性があります。")
        migrations = {r[0] for r in con.execute("SELECT name FROM d1_migrations")}
        if REQUIRED_MIGRATION not in migrations:
            raise ImportError_(f"{REQUIRED_MIGRATION} が適用されていません。")
        registered = sorted(r[0] for r in con.execute("SELECT path FROM media_files"))
        referenced = {r[0] for r in con.execute("SELECT cover FROM posts WHERE cover <> ''")}
        return {"registered": registered, "referenced": referenced}
    except sqlite3.Error as e:
        raise ImportError_(f"D1 を読み取れません: {e}")
    finally:
        con.close()


# ---------------------------------------------------------------- 計画
def build_plan(img_dir: Path, persist_dir: Path) -> dict:
    db_file = find_d1_file(persist_dir)
    state = read_db_state(db_file)
    result = media_scan.scan(img_dir)
    registered = set(state["registered"])
    to_add = [p for p in result.candidates if p not in registered]
    already = [p for p in result.candidates if p in registered]
    on_disk = {e.path for e in media_scan.collect_entries(img_dir)}
    missing = [p for p in state["registered"] if p not in on_disk]
    fingerprint = json.dumps({
        "db": str(db_file.resolve()).lower(),
        "registered": state["registered"],
        "to_add": to_add,
    }, ensure_ascii=False, sort_keys=True)
    plan_id = hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()[:16]
    return {"db_file": db_file, "persist_dir": persist_dir, "img_dir": img_dir, "to_add": to_add, "already": already,
            "excluded": list(result.excluded), "missing": missing, "referenced": state["referenced"], "plan_id": plan_id}


def print_plan(plan: dict):
    print("=== 画像一覧の取り込みプレビュー（読み取り専用・DB は変更していません） ===")
    print(f"対象DB      : {plan['db_file']}")
    print(f"保存場所    : {plan['persist_dir']}（--persist-to）")
    print(f"画像フォルダ: {plan['img_dir']}")
    print()
    print(f"■ 追加予定 {len(plan['to_add'])} 件")
    for p in plan["to_add"]:
        print(f"    + {p}")
    print(f"■ 登録済み（変更しない） {len(plan['already'])} 件")
    for p in plan["already"]:
        print(f"    = {p}")
    print(f"■ 除外 {len(plan['excluded'])} 件")
    for e in plan["excluded"]:
        print(f"    - {e.path}  … {e.label()}")
    print(f"■ ファイル不在（DB にだけある。削除はしない） {len(plan['missing'])} 件")
    for p in plan["missing"]:
        ref = "（記事で使用中）" if p in plan["referenced"] else ""
        print(f"    ? {p}{ref}")
    print()
    print(f"計画番号: {plan['plan_id']}")
    if plan["to_add"]:
        print("追加するには、Wrangler（pages dev）を止めてから次を実行してください:")
        print(f"    python admin/scripts/import_media_wrangler.py --apply --plan {plan['plan_id']}"
              + (f' --persist-to "{plan["persist_dir"]}"' if Path(plan["persist_dir"]) != DEFAULT_PERSIST else ""))
    else:
        print("追加するものはありません。")


# ---------------------------------------------------------------- 追加（Wrangler 公式 CLI）
def sql_literal(s: str) -> str:
    if not media_scan.PATH_RE.match(s):  # 候補は検査済みだが、念のため SQL に入る直前にも確認
        raise ImportError_(f"SQL に入れられないパスです: {s}")
    return "'" + s.replace("'", "''") + "'"


def make_sql(plan: dict) -> str:
    lines = ["-- SHIENORICA: 画像一覧の追加（INSERT OR IGNORE のみ。更新・削除なし）", f"-- 計画番号 {plan['plan_id']}"]
    for p in plan["to_add"]:
        lines.append(f"INSERT OR IGNORE INTO media_files (path) VALUES ({sql_literal(p)});")
    lines.append("INSERT INTO audit_log (at, action, target, detail) VALUES "
                 f"({int(time.time())}, 'media_import', 'media_files', {sql_literal_detail(plan)});")
    return "\n".join(lines) + "\n"


def sql_literal_detail(plan: dict) -> str:
    detail = f"{len(plan['to_add'])} paths, plan {plan['plan_id']}"
    return "'" + detail.replace("'", "''") + "'"


def make_rollback_sql(plan: dict) -> str:
    paths = ", ".join(sql_literal(p) for p in plan["to_add"])
    return ("-- SHIENORICA: 画像一覧の取り込みを取り消す SQL（自動では実行しません）\n"
            f"-- 計画番号 {plan['plan_id']} / 対象DB {plan['db_file']}\n"
            "-- 記事のアイキャッチとして使われている画像は消さない条件付きです。\n"
            "-- 実行する場合（Wrangler を止めてから）:\n"
            f"--   wrangler d1 execute <DB名> --local --persist-to \"{plan['persist_dir']}\" --file <このファイル>\n"
            f"DELETE FROM media_files WHERE path IN ({paths})\n"
            "  AND path NOT IN (SELECT cover FROM posts WHERE cover <> '');\n")


def apply(plan_id: str, img_dir: Path, persist_dir: Path, config_dir: Path, undo_dir: Path, wrangler_js: Path, node: str) -> int:
    # 1) 書き込み直前の再検査
    plan = build_plan(img_dir, persist_dir)
    if plan["plan_id"] != plan_id:
        print(f"中止: 計画番号が一致しません（指定 {plan_id} / 現在 {plan['plan_id']}）。", file=sys.stderr)
        print("  プレビューの後に画像フォルダか DB が変わりました。もう一度プレビューして内容を確認してください。", file=sys.stderr)
        return 2
    if not plan["to_add"]:
        print("追加するものはありません。DB は変更していません。")
        return 0
    if not wrangler_js.is_file():
        raise ImportError_(f"Wrangler が見つかりません: {wrangler_js}")

    # 2) SQL とロールバック SQL をローカル領域に保存（ロールバックは保存のみ）
    if not C.within_local(undo_dir):
        raise ImportError_(f"保存先は {C.LOCAL_BASE} 配下にしてください: {undo_dir}")
    undo_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    sql_file = undo_dir / f"apply-{stamp}-{plan_id}.sql"
    rollback_file = undo_dir / f"rollback-{stamp}-{plan_id}.sql"
    sql_file.write_text(make_sql(plan), encoding="utf-8")
    rollback_file.write_text(make_rollback_sql(plan), encoding="utf-8")

    # 3) Wrangler 公式 CLI でローカル D1 に追加
    cmd = wrangler_command(config_dir, persist_dir, sql_file, wrangler_js, node)
    r = subprocess.run(cmd, cwd=config_dir, env=safe_env(), stdin=subprocess.DEVNULL,
                       capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
    if r.returncode != 0:
        tail = "\n".join((r.stdout + r.stderr).strip().splitlines()[-15:])
        print("中止: Wrangler の実行に失敗しました。\n" + tail, file=sys.stderr)
        return 1

    # 4) 結果の確認（読み取り専用）
    after = read_db_state(plan["db_file"])
    added = [p for p in plan["to_add"] if p in after["registered"]]
    print(f"追加しました: {len(added)} / {len(plan['to_add'])} 件")
    for p in added:
        print(f"    + {p}")
    print(f"登録済みの画像: {len(after['registered'])} 件")
    print(f"元に戻す SQL（未実行）: {rollback_file}")
    print("管理画面を開いている場合は、ページを再読み込みすると画像候補に表示されます。")
    return 0 if len(added) == len(plan["to_add"]) else 1


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="assets/img の画像一覧を Wrangler のローカル D1 に追加する（既定はプレビューのみ）")
    ap.add_argument("--apply", action="store_true", help="追加を実行する（--plan が必要）")
    ap.add_argument("--plan", help="プレビューで表示された計画番号")
    ap.add_argument("--persist-to", default=str(DEFAULT_PERSIST), help="wrangler pages dev の --persist-to と同じ場所")
    ap.add_argument("--img-dir", default=str(C.ROOT / "assets" / "img"), help=argparse.SUPPRESS)       # テスト用
    ap.add_argument("--config-dir", default=str(C.ADMIN), help=argparse.SUPPRESS)                      # テスト用
    ap.add_argument("--undo-dir", default=str(DEFAULT_UNDO_DIR), help=argparse.SUPPRESS)               # テスト用
    ap.add_argument("--wrangler-js", default=str(C.ROOT / "node_modules" / "wrangler" / "bin" / "wrangler.js"), help=argparse.SUPPRESS)
    args = ap.parse_args(argv)

    persist_dir = Path(os.path.abspath(args.persist_to))
    if not C.within_local(persist_dir):
        print(f"--persist-to は {C.LOCAL_BASE} 配下にしてください（NAS 上の DB は対象外）: {persist_dir}", file=sys.stderr)
        return 1
    img_dir = Path(os.path.abspath(args.img_dir))
    try:
        if not args.apply:
            if args.plan:
                print("注意: --plan は --apply と一緒に指定したときだけ使われます。今回はプレビューのみです。")
            print_plan(build_plan(img_dir, persist_dir))
            return 0
        if not args.plan or not re.fullmatch(r"[0-9a-f]{16}", args.plan):
            print("中止: --apply には、プレビューで表示された16桁の計画番号（--plan）が必要です。", file=sys.stderr)
            return 1
        node = shutil.which("node") or r"C:\Program Files\nodejs\node.exe"
        return apply(args.plan, img_dir, persist_dir, Path(os.path.abspath(args.config_dir)),
                     Path(os.path.abspath(args.undo_dir)), Path(args.wrangler_js), node)
    except ImportError_ as e:
        print(f"中止: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

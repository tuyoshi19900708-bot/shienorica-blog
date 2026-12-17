"""
Wrangler のローカル D1 に、まだ適用していないマイグレーション（admin/migrations/*.sql）を適用する。
ローカル専用（--local のみ。--remote・本番 D1 には一切接続しない）。

  プレビュー（既定・読み取り専用。DB は変更しない）
      python admin/scripts/apply_migrations_wrangler.py
  適用（プレビューで表示された計画番号を指定したときだけ）
      python admin/scripts/apply_migrations_wrangler.py --apply --plan <計画番号>
  バックアップから丸ごと戻す
      python admin/scripts/apply_migrations_wrangler.py --restore <バックアップフォルダー>

安全対策
  - Wrangler（workerd）が起動中なら中止する（バックアップ・書き込みの整合性のため）
  - 適用直前に計画を再計算し、計画番号が違えば中止する
  - 適用前に D1 の保存フォルダー全体をバックアップし、全テーブルの一致を確認してから進む
  - 適用は Wrangler 公式 CLI（d1 migrations apply --local）で行う。Cloudflare の認証情報は環境変数から外して実行する
  - 適用後、既存の全テーブル・既存の列の内容が変わっていないこと、追加した列がすべて NULL であることを確認する
  - 復元（--restore）は、現在のフォルダーを別名で残してからバックアップを書き戻し、内容の一致を確認する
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
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common as C  # noqa: E402
import wrangler_local as WL  # noqa: E402

DEFAULT_BACKUP_DIR = C.LOCAL_BASE / "backups"
MIGRATION_RE = re.compile(r"^\d{4}_[a-z0-9_]+\.sql$")
# マイグレーションごとに「追加される列」（適用後に全行 NULL であることを確認する）
ADDED_COLUMNS = {"0002_post_ads.sql": [("posts", "ads_json")]}
Error = WL.WranglerLocalError


def migration_files(config_dir: Path) -> list:
    return sorted(p.name for p in (Path(config_dir) / "migrations").glob("*.sql") if MIGRATION_RE.match(p.name))


def table_columns(con, table) -> list:
    return [r[1] for r in con.execute(f'PRAGMA table_info("{table}")')]


def snapshot(db_file: Path, exclude_cols=None) -> dict:
    """全テーブルの内容のハッシュ（読み取り専用）。exclude_cols の列は除いて比べる（追加される列用）"""
    exclude_cols = exclude_cols or {}
    con = WL.connect_ro(db_file)
    try:
        tables = sorted(r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND substr(name, 1, 4) <> '_cf_'"))
        out = {}
        for t in tables:
            if t == "d1_migrations":
                continue  # 適用で1行増えるため別に確認する
            cols = [c for c in table_columns(con, t) if c not in exclude_cols.get(t, ())]
            col_sql = ", ".join(f'"{c}"' for c in cols)
            rows = con.execute(f'SELECT {col_sql} FROM "{t}" ORDER BY {", ".join(str(i + 1) for i in range(len(cols)))}').fetchall()
            out[t] = {"cols": cols, "count": len(rows), "hash": hashlib.sha256(repr(rows).encode("utf-8")).hexdigest()}
        return out
    finally:
        con.close()


def applied_migrations(db_file: Path) -> list:
    con = WL.connect_ro(db_file)
    try:
        WL.check_schema(con, ("d1_migrations", "posts"))
        return [r[0] for r in con.execute("SELECT name FROM d1_migrations ORDER BY id")]
    finally:
        con.close()


def build_plan(config_dir: Path, persist_dir: Path) -> dict:
    db_file = WL.find_d1_file(persist_dir)
    applied = applied_migrations(db_file)
    files = migration_files(config_dir)
    unknown = [m for m in applied if m not in files]
    pending = [m for m in files if m not in applied]
    snap = snapshot(db_file)
    fingerprint = json.dumps({"db": str(db_file.resolve()).lower(), "applied": applied, "pending": pending,
                              "sql": {m: hashlib.sha256((Path(config_dir) / "migrations" / m).read_bytes()).hexdigest() for m in pending},
                              "snapshot": snap}, sort_keys=True, ensure_ascii=False)
    return {"db_file": db_file, "persist_dir": persist_dir, "applied": applied, "pending": pending, "unknown": unknown,
            "snapshot": snap, "plan_id": hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()[:16]}


def print_plan(plan: dict):
    print("=== ローカル D1 マイグレーション（プレビュー：何も変更していません） ===")
    print(f"対象DB: {plan['db_file']}")
    print(f"適用済み: {', '.join(plan['applied']) or 'なし'}")
    print(f"未適用（今回適用する）: {', '.join(plan['pending']) or 'なし'}")
    if plan["unknown"]:
        print(f"注意: D1 には適用済みだが migrations/ に無いもの: {', '.join(plan['unknown'])}")
    print("現在の件数: " + ", ".join(f"{t} {v['count']}" for t, v in plan["snapshot"].items()))
    print(f"Wrangler（workerd）: {'起動中（適用するには止めてください）' if WL.workerd_running() else '停止中'}")
    if plan["pending"]:
        print(f"計画番号: {plan['plan_id']}")
        print(f"適用するには: python admin/scripts/apply_migrations_wrangler.py --apply --plan {plan['plan_id']}")


def make_backup(persist_dir: Path, backup_root: Path, plan_id: str, stamp: str) -> Path:
    if not C.within_local(backup_root):
        raise Error(f"バックアップ先は {C.LOCAL_BASE} 配下にしてください: {backup_root}")
    dest = backup_root / f"{stamp}-migrate-{plan_id}"
    if dest.exists():
        raise Error(f"バックアップ先がすでに存在します: {dest}")
    backup_root.mkdir(parents=True, exist_ok=True)
    shutil.copytree(persist_dir, dest)
    if snapshot(WL.find_d1_file(persist_dir)) != snapshot(WL.find_d1_file(dest)):
        raise Error(f"バックアップの内容が元の D1 と一致しません。適用を中止しました: {dest}")
    return dest


def migrate_command(config_dir: Path, persist_dir: Path, wrangler_js: Path, node: str) -> list:
    cmd = [node, str(wrangler_js), "d1", "migrations", "apply", WL.database_name(config_dir), "--local", "--persist-to", str(persist_dir)]
    if "--local" not in cmd or any(a == "--remote" for a in cmd):
        raise Error("ローカル以外への実行は許可していません")
    return cmd


def verify(plan: dict, before: dict, db_file: Path) -> list:
    errs = []
    applied = applied_migrations(db_file)
    for m in plan["pending"]:
        if m not in applied:
            errs.append(f"{m} が適用済みになっていません")
    added = {}
    for m in plan["pending"]:
        for t, c in ADDED_COLUMNS.get(m, []):
            added.setdefault(t, set()).add(c)
    after = snapshot(db_file, exclude_cols=added)
    for t, v in before.items():
        if t not in after:
            errs.append(f"テーブル {t} がなくなっています")
        elif after[t] != v:
            errs.append(f"テーブル {t} の既存の内容が変化しています")
    con = WL.connect_ro(db_file)
    try:
        for t, cols in added.items():
            for c in cols:
                if c not in table_columns(con, t):
                    errs.append(f"{t}.{c} 列が追加されていません")
                    continue
                n = con.execute(f'SELECT COUNT(*) FROM "{t}" WHERE "{c}" IS NOT NULL').fetchone()[0]
                if n:
                    errs.append(f"{t}.{c} に値の入った行があります（{n} 件。既存記事は広告なし＝NULL のはず）")
    finally:
        con.close()
    return errs


def apply(args) -> int:
    if WL.workerd_running():
        print("中止: Wrangler（pages dev）が起動中です。止めてから実行してください（バックアップの整合性のため）。", file=sys.stderr)
        return 1
    plan = build_plan(args.config_dir, args.persist_dir)
    if plan["plan_id"] != args.plan:
        print(f"中止: 計画番号が一致しません（指定 {args.plan} / 現在 {plan['plan_id']}）。もう一度プレビューしてください。", file=sys.stderr)
        return 2
    if not plan["pending"]:
        print("未適用のマイグレーションはありません。DB は変更していません。")
        return 0
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup = make_backup(args.persist_dir, args.backup_dir, plan["plan_id"], stamp)
    print(f"バックアップを作成し、全テーブルの一致を確認しました: {backup}")

    cmd = migrate_command(args.config_dir, args.persist_dir, args.wrangler_js, WL.node_path())
    if not Path(args.wrangler_js).is_file():
        raise Error(f"Wrangler が見つかりません: {args.wrangler_js}")
    r = subprocess.run(cmd, cwd=args.config_dir, env=WL.safe_env(), stdin=subprocess.DEVNULL, capture_output=True,
                       text=True, encoding="utf-8", errors="replace", timeout=300)
    if r.returncode != 0:
        tail = "\n".join((r.stdout + r.stderr).strip().splitlines()[-10:])
        print("中止: Wrangler の実行に失敗しました。\n" + tail, file=sys.stderr)
        print(f"  必要なら次のコマンドで適用前の状態に戻せます:\n"
              f"  python admin/scripts/apply_migrations_wrangler.py --restore \"{backup}\"", file=sys.stderr)
        return 1
    errs = verify(plan, plan["snapshot"], plan["db_file"])
    if errs:
        print("検証で問題が見つかりました:", file=sys.stderr)
        for e in errs:
            print("  ✗ " + e, file=sys.stderr)
        print(f"  適用前の状態に戻すには:\n  python admin/scripts/apply_migrations_wrangler.py --restore \"{backup}\"", file=sys.stderr)
        return 1
    print(f"適用しました: {', '.join(plan['pending'])}")
    print("検証: 既存の全テーブル・既存の列の内容は変化なし／追加した列はすべて NULL（既存記事は広告なしのまま）")
    print(f"バックアップ: {backup}")
    print(f"元に戻すには（Wrangler を止めてから）: python admin/scripts/apply_migrations_wrangler.py --restore \"{backup}\"")
    return 0


def restore(args) -> int:
    """バックアップフォルダーを D1 の保存場所へ書き戻す（現在のフォルダーは別名で残す）"""
    src = Path(os.path.abspath(args.restore))
    if not C.within_local(src) or not src.is_dir():
        print(f"バックアップフォルダーが見つからないか、{C.LOCAL_BASE} 配下ではありません: {src}", file=sys.stderr)
        return 1
    if WL.workerd_running():
        print("中止: Wrangler（pages dev）が起動中です。止めてから実行してください。", file=sys.stderr)
        return 1
    expected = snapshot(WL.find_d1_file(src))
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    kept = args.persist_dir.with_name(args.persist_dir.name + f".before-restore-{stamp}")
    if args.persist_dir.exists():
        args.persist_dir.rename(kept)
    shutil.copytree(src, args.persist_dir)
    if snapshot(WL.find_d1_file(args.persist_dir)) != expected:
        print("警告: 書き戻した内容がバックアップと一致しません。", file=sys.stderr)
        return 1
    print(f"復元しました: {src} → {args.persist_dir}")
    if kept.exists():
        print(f"復元前のフォルダーは残しています（不要なら手動で削除）: {kept}")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Wrangler のローカル D1 にマイグレーションを適用する（既定はプレビューのみ・ローカル専用）")
    ap.add_argument("--apply", action="store_true", help="適用する（--plan が必要）")
    ap.add_argument("--plan", help="プレビューで表示された計画番号")
    ap.add_argument("--restore", help="バックアップフォルダーから丸ごと戻す")
    ap.add_argument("--persist-to", default=str(WL.DEFAULT_PERSIST), help="wrangler pages dev の --persist-to と同じ場所")
    ap.add_argument("--config-dir", default=str(C.ADMIN), help=argparse.SUPPRESS)          # テスト用
    ap.add_argument("--backup-dir", default=str(DEFAULT_BACKUP_DIR), help=argparse.SUPPRESS)
    ap.add_argument("--wrangler-js", default=str(WL.default_wrangler_js()), help=argparse.SUPPRESS)
    a = ap.parse_args(argv)
    a.persist_dir = Path(os.path.abspath(a.persist_to))
    if not C.within_local(a.persist_dir):
        print(f"--persist-to は {C.LOCAL_BASE} 配下にしてください（NAS 上の DB は対象外）: {a.persist_dir}", file=sys.stderr)
        return 1
    a.config_dir = Path(os.path.abspath(a.config_dir))
    a.backup_dir = Path(os.path.abspath(a.backup_dir))
    a.wrangler_js = Path(a.wrangler_js)
    try:
        if a.restore:
            return restore(a)
        if a.apply:
            if not a.plan:
                print("--apply には --plan <計画番号> が必要です（先にプレビューしてください）", file=sys.stderr)
                return 1
            return apply(a)
        print_plan(build_plan(a.config_dir, a.persist_dir))
        return 0
    except (Error, sqlite3.Error, OSError, subprocess.SubprocessError) as e:
        print(f"中止: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

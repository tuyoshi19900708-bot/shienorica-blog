"""
ローカル検証用DB（%LOCALAPPDATA%\\shienorica-admin-dev 配下）を削除して初期化する。

    python admin/scripts/reset_local_db.py --yes [--db <パス>]

LOCALAPPDATA 配下の DB ファイルと比較基準ファイルだけを削除します。content/ や NAS 上のファイルには触れません。
"""
import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common as C  # noqa: E402


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=str(C.DEFAULT_DB))
    ap.add_argument("--yes", action="store_true", help="確認なしで削除する")
    args = ap.parse_args(argv)
    db = C.ensure_local_db_path(args.db)
    targets = [db, db.with_name(db.name + "-wal"), db.with_name(db.name + "-shm"), C.sync_state_path(db)]
    existing = [t for t in targets if t.exists()]
    if not existing:
        print("削除するファイルはありません。")
        return 0
    if not args.yes:
        print("次のファイルを削除します（--yes を付けて再実行してください）:")
        for t in existing:
            print("  " + str(t))
        return 1
    for t in existing:
        t.unlink()
        print("削除: " + str(t))
    return 0


if __name__ == "__main__":
    sys.exit(main())

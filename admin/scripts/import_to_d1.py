"""
content/（正本）→ ローカルD1（検証用コピー）への一方向の取り込み。

    python admin/scripts/import_to_d1.py [--db <パス>] [--with-samples]

安全対策:
  - content/ は読み取るだけで一切変更しない
  - scripts/build.py と同じ検証（load_posts）を通った場合だけ取り込む
  - DB に記事が1件でもあれば中止（上書き・二重取り込みをしない）。やり直すときは reset_local_db.py
  - 架空のサンプル記事は既定では取り込まない。--with-samples の場合も必ず「下書き＋is_sample=1」で取り込む
  - DB は %LOCALAPPDATA%\\shienorica-admin-dev 配下のみ（NAS 上には作らない）
"""
import argparse
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common as C  # noqa: E402


def main(argv=None):
    ap = argparse.ArgumentParser(description="content/ をローカルD1へ取り込む（一方向）")
    ap.add_argument("--db", default=str(C.DEFAULT_DB), help="ローカルDBファイル（LOCALAPPDATA配下）")
    ap.add_argument("--with-samples", action="store_true", help="架空のサンプル記事も『下書き・公開不可』として取り込む（検証用）")
    ap.add_argument("--content-root", default=str(C.ROOT), help=argparse.SUPPRESS)  # テスト用：読み取り元の差し替え
    args = ap.parse_args(argv)

    db_path = C.ensure_local_db_path(args.db)
    content_root = Path(args.content_root).resolve()

    build = C.load_build_module()
    build.ROOT = content_root
    build.IMG_DIR = (content_root / "assets" / "img").resolve()
    categories = json.loads((content_root / "content" / "categories.json").read_text(encoding="utf-8"))
    try:
        all_posts, _published = build.load_posts(categories)
    except build.BuildError as e:
        print(f"取り込み中止: build.py の検証に失敗しました: {e}", file=sys.stderr)
        return 1

    records = C.file_records(content_root, include_samples=True)
    targets = []
    for p in all_posts:
        rec = records[p["slug"]]
        if rec["isSample"] and not args.with_samples:
            continue
        if not (content_root / p["body"]).is_file():
            print(f"取り込み中止: 本文ファイルがありません: {p['body']}", file=sys.stderr)
            return 1
        try:
            build.local_image(p["cover"], f"記事 {p['slug']} (cover)")
        except build.BuildError as e:
            print(f"取り込み中止: {e}", file=sys.stderr)
            return 1
        targets.append(rec)

    media = sorted(
        "assets/img/" + f.relative_to(build.IMG_DIR).as_posix()
        for f in build.IMG_DIR.rglob("*")
        if f.is_file() and f.suffix.lower() in build.IMG_EXT
    )

    conn = C.connect(db_path)
    try:
        applied = C.apply_migrations(conn)
        n = conn.execute("SELECT COUNT(*) FROM posts").fetchone()[0]
        if n:
            print(f"取り込み中止: DB にすでに {n} 件の記事があります。やり直す場合は reset_local_db.py で初期化してください。", file=sys.stderr)
            return 1
        now = int(time.time())
        conn.execute("BEGIN")
        conn.execute("DELETE FROM categories")
        conn.execute("DELETE FROM media_files")
        for i, c in enumerate(categories):
            conn.execute("INSERT INTO categories (slug, name, description, sort_order) VALUES (?, ?, ?, ?)",
                         (c["slug"], c["name"], c.get("description", ""), i + 1))
        conn.executemany("INSERT INTO media_files (path) VALUES (?)", [(m,) for m in media])
        for r in targets:
            status = "draft" if r["isSample"] else r["status"]
            cur = conn.execute(
                """INSERT INTO posts (slug, title, category, excerpt, cover, body_md, status, is_sample, date, updated,
                   version, edit_token, created_at, updated_at, ads_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'import', ?, ?, ?)""",
                (r["slug"], r["title"], r["category"], r["excerpt"], r["cover"], C.normalize_body(r["body"]),
                 status, 1 if r["isSample"] else 0, r["date"], r["updated"], now, now, C.ads_to_json(r.get("ads"))))
            for t in r["tags"]:
                conn.execute("INSERT OR IGNORE INTO post_tags (post_id, tag) VALUES (?, ?)", (cur.lastrowid, t))
        conn.execute("INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('source_of_truth', 'files')")
        conn.execute("INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('imported_at', ?)",
                     (datetime.now(timezone.utc).isoformat(timespec="seconds"),))
        conn.execute("INSERT INTO audit_log (at, action, target, detail) VALUES (?, 'import', 'content', ?)",
                     (now, f"{len(targets)} posts"))
        conn.execute("COMMIT")
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()

    # 比較用の基準（取り込み時点のファイル内容のハッシュ）を DB の隣に保存
    base = {r["slug"]: C.record_hash({**r, "status": "draft" if r["isSample"] else r["status"]}) for r in targets}
    C.sync_state_path(db_path).write_text(json.dumps({
        "imported_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "content_root": str(content_root), "base": base,
    }, ensure_ascii=False, indent=2), encoding="utf-8")

    samples = sum(1 for r in targets if r["isSample"])
    print(f"取り込み完了: {db_path}")
    if applied:
        print(f"  マイグレーション適用: {', '.join(applied)}")
    print(f"  記事 {len(targets)} 件（うちサンプル {samples} 件は下書き・公開不可）/ カテゴリー {len(categories)} 件 / 画像パス {len(media)} 件")
    print("  content/ は変更していません。")
    return 0


if __name__ == "__main__":
    sys.exit(main())

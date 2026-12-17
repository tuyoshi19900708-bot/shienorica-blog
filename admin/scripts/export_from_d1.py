"""
ローカルD1 → 比較用フォルダーへの書き出し（content/ は絶対に上書きしない）。

    python admin/scripts/export_from_d1.py [--db <パス>]

出力先: admin/.export/<日時>/
  content/posts.json, content/categories.json, content/posts/*.md, report.md
動作:
  - 書き出した内容を scripts/build.py と同じ検証にかける。失敗したら出力フォルダーを削除して終了（コード 1）
  - 取り込み時点の内容（基準）と比べ、ファイル側・D1 側のどちらが変わったかを判定する
  - 両方が変わっていたら「衝突」として報告し、終了コード 2（自動で片方に合わせない）
  - サンプル記事は、現在の content/posts.json の記載をそのまま引き継ぐ
  - 広告・PR表示（ads）は D1 の ads_json 列を書き出す。古い D1（列なし）の場合だけ、現在の content/posts.json の設定を引き継ぐ
"""
import argparse
import json
import os
import shutil
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common as C  # noqa: E402


def read_d1(conn):
    has_ads = "ads_json" in {r[1] for r in conn.execute("PRAGMA table_info(posts)")}
    rows = conn.execute(f"""SELECT id, slug, title, category, excerpt, cover, body_md, status, is_sample, date, updated, deleted_at
                           {', ads_json' if has_ads else ''} FROM posts ORDER BY date DESC, id DESC""").fetchall()
    tags = {}
    for r in conn.execute("SELECT post_id, tag FROM post_tags ORDER BY rowid"):
        tags.setdefault(r["post_id"], []).append(r["tag"])
    active, trashed = {}, {}
    for r in rows:
        rec = {"slug": r["slug"], "title": r["title"], "category": r["category"], "tags": tags.get(r["id"], []),
               "excerpt": r["excerpt"], "cover": r["cover"], "date": r["date"], "updated": r["updated"],
               "status": r["status"], "body": r["body_md"], "isSample": r["is_sample"] == 1,
               "ads": C.ads_from_json(r["ads_json"]) if has_ads else None}
        (trashed if r["deleted_at"] is not None else active)[r["slug"]] = rec
    cats = [{"slug": c["slug"], "name": c["name"], "description": c["description"]}
            for c in conn.execute("SELECT slug, name, description FROM categories ORDER BY sort_order, slug")]
    return active, trashed, cats, has_ads


def classify(slug, f, d, base, trashed):
    if d is None:
        if slug in trashed:
            return "D1でゴミ箱"
        return "D1に存在しない"
    if f is None:
        return "D1で新規作成"
    fh, dh = C.record_hash(f), C.record_hash(d)
    if fh == dh:
        return "同一"
    b = base.get(slug)
    if b is None:
        return "差分あり（比較基準なし）"
    f_changed, d_changed = fh != b, dh != b
    if f_changed and d_changed:
        return "衝突"
    if d_changed:
        return "D1で変更"
    return "ファイルで変更（D1が古い）"


def main(argv=None):
    ap = argparse.ArgumentParser(description="ローカルD1の内容を比較用フォルダーへ書き出す")
    ap.add_argument("--db", default=str(C.DEFAULT_DB))
    ap.add_argument("--out-dir", default=None, help=argparse.SUPPRESS)        # テスト用（LOCALAPPDATA配下 or admin/.export 配下のみ）
    ap.add_argument("--content-root", default=str(C.ROOT), help=argparse.SUPPRESS)
    args = ap.parse_args(argv)

    db_path = C.ensure_local_db_path(args.db)
    if not db_path.is_file():
        print(f"DB がありません: {db_path}（先に import_to_d1.py を実行してください）", file=sys.stderr)
        return 1
    content_root = Path(args.content_root).resolve()
    out = Path(os.path.abspath(args.out_dir)) if args.out_dir else (C.EXPORT_BASE / datetime.now().strftime("%Y%m%d-%H%M%S")).resolve()
    if not (C.is_within(out, C.EXPORT_BASE) or C.within_local(out)):
        print(f"出力先は admin/.export または {C.LOCAL_BASE} 配下にしてください: {out}", file=sys.stderr)
        return 1
    for forbidden in (C.ROOT / "content", C.ROOT / "dist", content_root / "content"):
        if C.is_within(out, forbidden) or C.is_within(forbidden, out):
            print(f"出力先が公開用データと重なっています: {out}", file=sys.stderr)
            return 1
    if out.exists():
        print(f"出力先がすでに存在します: {out}", file=sys.stderr)
        return 1

    conn = C.connect(db_path)
    try:
        active, trashed, cats, has_ads = read_d1(conn)
    finally:
        conn.close()

    state_file = C.sync_state_path(db_path)
    base = json.loads(state_file.read_text(encoding="utf-8")).get("base", {}) if state_file.is_file() else {}

    current = json.loads((content_root / "content" / "posts.json").read_text(encoding="utf-8"))
    file_recs = C.file_records(content_root)
    samples = [p for p in current if p.get("isSample")]
    sample_slugs = {p["slug"] for p in samples}
    # 古い D1（ads_json 列なし）用：現在の posts.json の広告設定を slug ごとに引き継ぐ
    file_ads = {p["slug"]: p["ads"] for p in current if p.get("ads") is not None}

    # ---- 書き出し ----
    (out / "content" / "posts").mkdir(parents=True)
    posts_json, notes = [], []
    for slug, d in active.items():
        if d["isSample"] or slug in sample_slugs:
            continue  # サンプルは現在の posts.json の記載を引き継ぐ
        if not d["cover"]:
            # 現行のファイル形式（build.py）は全記事に cover を必須としているため、画像なしの下書きは書き出さない
            notes.append(f"- `{slug}`: アイキャッチ画像が未設定の下書きのため、ファイルには書き出していません（公開前に画像の設定が必要）。")
            continue
        status = d["status"]
        if status == "private":
            status = "draft"  # 現行の posts.json 形式に「非公開」は無いため下書きとして書き出す
            notes.append(f"- `{slug}`: D1 では「非公開」。ファイル形式では draft として書き出しました。")
        rec = {
            "slug": slug, "title": d["title"], "category": d["category"], "tags": d["tags"], "excerpt": d["excerpt"],
            "cover": d["cover"], "date": d["date"], "updated": d["updated"], "status": status, "isSample": False,
            "body": f"content/posts/{slug}.md",
        }
        if has_ads:
            if d["ads"]:
                rec["ads"] = d["ads"]  # D1 の設定を書き出す（ads_json 列あり）
        elif slug in file_ads:
            # 古い D1（ads_json 列なし）の場合だけ、現在の posts.json の設定を引き継ぐ
            rec["ads"] = file_ads[slug]
            notes.append(f"- `{slug}`: D1 に広告設定の列が無いため、広告・PR表示（ads）は現在の content/posts.json の設定を引き継ぎました。")
        posts_json.append(rec)
        (out / "content" / "posts" / f"{slug}.md").write_text(C.normalize_body(d["body"]), encoding="utf-8")
    for p in samples:
        posts_json.append(p)
        src = content_root / p["body"]
        if src.is_file():
            shutil.copy2(src, out / p["body"])
    (out / "content" / "posts.json").write_text(json.dumps(posts_json, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (out / "content" / "categories.json").write_text(json.dumps(cats, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    ad_programs = content_root / "content" / "ad-programs.json"
    if ad_programs.is_file():
        shutil.copy2(ad_programs, out / "content" / "ad-programs.json")  # build.py の ads 検証に使う

    # ---- build.py と同じ検証 ----
    build = C.load_build_module()
    img_out = out / "assets" / "img"
    img_out.mkdir(parents=True)
    for p in posts_json:
        refs = [p["cover"]]
        md = out / p["body"]
        if md.is_file():
            refs += build.MD_IMAGE_RE.findall(md.read_text(encoding="utf-8"))
        for ref in refs:
            src = (content_root / ref)
            if ref.startswith("assets/img/") and src.is_file() and C.is_within(src, content_root / "assets" / "img"):
                (img_out / Path(ref).relative_to("assets/img")).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, img_out / Path(ref).relative_to("assets/img"))
    build.ROOT = out
    build.IMG_DIR = img_out.resolve()
    try:
        _all, published = build.load_posts(cats)
        for p in published:
            build.local_image(p["cover"], f"記事 {p['slug']} (cover)")
            for ref in build.MD_IMAGE_RE.findall((out / p["body"]).read_text(encoding="utf-8")):
                build.local_image(ref, f"記事 {p['slug']} (本文)")
    except build.BuildError as e:
        shutil.rmtree(out)
        print(f"書き出し中止: build.py の検証に失敗しました: {e}", file=sys.stderr)
        return 1

    # ---- 比較レポート ----
    rows = []
    for slug in sorted(set(file_recs) | set(k for k, v in active.items() if not v["isSample"]) | set(trashed)):
        if slug in sample_slugs:
            continue
        d = active.get(slug)
        rows.append((slug, classify(slug, file_recs.get(slug), d, base, trashed)))
    conflicts = [s for s, c in rows if c == "衝突"]
    lines = ["# D1 → ファイル 比較レポート", "", f"- 作成: {datetime.now().isoformat(timespec='seconds')}",
             f"- DB: `{db_path}`", "- この書き出しは比較用です。content/ は変更していません。", "",
             "| slug | 判定 |", "|---|---|"] + [f"| {s} | {c} |" for s, c in rows]
    if notes:
        lines += ["", "## 注意"] + notes
    if conflicts:
        lines += ["", "## 衝突", "ファイル側と D1 側の両方が変更されています。自動では統合しません。内容を確認して、どちらを残すか決めてください。"]
    (out / "report.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

    print(f"書き出し完了（比較用）: {out}")
    for s, c in rows:
        print(f"  {c:<16} {s}")
    print("  content/ は変更していません。")
    if conflicts:
        print(f"  衝突 {len(conflicts)} 件: {', '.join(conflicts)}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""
content/ の既存コンテンツ（正式記事・カテゴリー・タグ）を、Wrangler のローカル D1 に「追加だけ」で移行する。

  プレビュー（既定・読み取り専用。DB もファイルも変更しない）
      python admin/scripts/migrate_content_wrangler.py
  移行（プレビューで表示された計画番号を指定したときだけ）
      python admin/scripts/migrate_content_wrangler.py --apply --plan <計画番号>

移行の内容
  - content/posts.json の正式記事（isSample でないもの）と、その記事のタグ
  - content/categories.json のカテゴリー
  - 架空のサンプル記事は移行しない。画像一覧（media_files）は変更しない
  - 記事の状態はファイルと同じ（公開中なら published）。「本人承認済み」としては扱わない（承認の記録は作らない）

安全対策
  - content/ は build.py と同じ検査に合格した場合だけ読み込む（content/ は変更しない）
  - D1 に同じ slug があり内容が異なる場合は「競合」として中止する（上書きしない）
  - 書き込み直前に計画を再計算し、計画番号が違えば中止する
  - Wrangler（workerd）が起動中なら中止する（バックアップの整合性のため）
  - 書き込み前に D1 の保存フォルダー全体をバックアップし、全テーブルの一致を確認してから進む
  - 書き込みは Wrangler 公式 CLI の --local --file で1回だけ実行する（途中で失敗すると全体が取り消される）
  - SQL は INSERT のみ。既存行の更新・削除はしない
  - 追加した行だけを消すロールバック SQL を保存する（自動では実行しない）
  - 書き込み後に件数・内容・タグ・参照・既存データの不変性を検証する
  - 正本の切り替えはしない（content/ が引き続き正本）
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import time
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common as C  # noqa: E402
import wrangler_local as WL  # noqa: E402

DEFAULT_WORK_DIR = C.LOCAL_BASE / "content-migration"
DEFAULT_BACKUP_DIR = C.LOCAL_BASE / "backups"
SLUG_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
IMG_RE = re.compile(r"!\[[^\]]*\]\(([^)\s]+)\)")
LIMITS = {"slug": 80, "title": 120, "excerpt": 300, "body": 200000, "tag": 30, "tags": 10, "cat_slug": 40, "cat_name": 30, "cat_desc": 200}
MigrationError = WL.WranglerLocalError


# ===================================================================== 読み込み（読み取り専用）
def load_content(content_root: Path):
    """content/ を build.py と同じ検査にかけてから読み込む"""
    build = C.load_build_module()
    build.ROOT = content_root
    build.IMG_DIR = (content_root / "assets" / "img").resolve()
    cats = json.loads((content_root / "content" / "categories.json").read_text(encoding="utf-8"))
    try:
        all_posts, _published = build.load_posts(cats)
    except build.BuildError as e:
        raise MigrationError(f"content/ が build.py の検査に合格しません: {e}")
    records = C.file_records(content_root, include_samples=True)
    posts, excluded, problems = [], [], []
    for p in all_posts:
        rec = records[p["slug"]]
        if rec["isSample"]:
            excluded.append((p["slug"], "架空のサンプル記事（移行しない）"))
            continue
        if not (content_root / p["body"]).is_file():
            problems.append(f"記事 {p['slug']}: 本文ファイルがありません（{p['body']}）")
            continue
        rec = dict(rec, body=C.normalize_body(rec["body"]))
        problems += _post_limits(rec)
        posts.append(rec)
    for c in cats:
        problems += _category_limits(c)
    return cats, posts, excluded, problems


def _post_limits(rec):
    out, s = [], rec["slug"]
    if not SLUG_RE.match(s) or len(s) > LIMITS["slug"]:
        out.append(f"記事 {s}: slug の形式が管理画面のルールに合いません")
    for key in ("title", "excerpt", "body"):
        if len(rec[key]) > LIMITS[key]:
            out.append(f"記事 {s}: {key} が長すぎます（{len(rec[key])} 文字）")
    if CONTROL_RE.search(rec["title"]) or not rec["title"].strip():
        out.append(f"記事 {s}: タイトルが空か、使えない文字を含みます")
    if rec["status"] not in ("draft", "published"):
        out.append(f"記事 {s}: 状態 {rec['status']} は移行できません")
    tags = rec["tags"]
    if len(tags) > LIMITS["tags"] or len(set(tags)) != len(tags):
        out.append(f"記事 {s}: タグの数が多すぎるか重複しています")
    for t in tags:
        if not isinstance(t, str) or not t.strip() or t != t.strip() or len(t) > LIMITS["tag"] or CONTROL_RE.search(t) or "," in t or "、" in t:
            out.append(f"記事 {s}: 管理画面のルールに合わないタグ {t!r}")
    return out


def _category_limits(c):
    out = []
    if not SLUG_RE.match(c.get("slug", "")) or len(c["slug"]) > LIMITS["cat_slug"]:
        out.append(f"カテゴリー {c.get('slug')!r}: slug の形式が管理画面のルールに合いません")
    if not c.get("name") or len(c["name"]) > LIMITS["cat_name"]:
        out.append(f"カテゴリー {c.get('slug')}: 名前が空か長すぎます")
    if len(c.get("description", "")) > LIMITS["cat_desc"]:
        out.append(f"カテゴリー {c.get('slug')}: 説明が長すぎます")
    return out


def read_d1(db_file: Path) -> dict:
    """D1 の現在の内容（読み取り専用）"""
    con = WL.connect_ro(db_file)
    try:
        WL.check_schema(con, ("d1_migrations", "categories", "posts", "post_tags", "media_files", "audit_log"))
        tags = {}
        for pid, tag in con.execute("SELECT post_id, tag FROM post_tags ORDER BY rowid"):
            tags.setdefault(pid, []).append(tag)
        posts = {}
        has_ads = "ads_json" in {r[1] for r in con.execute("PRAGMA table_info(posts)")}
        cols = ["id", "slug", "title", "category", "excerpt", "cover", "body_md", "status", "is_sample", "date", "updated",
                "version", "edit_token", "deleted_at", "created_at", "updated_at"] + (["ads_json"] if has_ads else [])
        for row in con.execute(f"SELECT {', '.join(cols)} FROM posts ORDER BY id"):
            r = dict(zip(cols, row))
            r["tags"] = tags.get(r["id"], [])
            posts[r["slug"]] = r
        cats = {s: {"slug": s, "name": n, "description": d, "sort_order": o}
                for s, n, d, o in con.execute("SELECT slug, name, description, sort_order FROM categories ORDER BY sort_order, slug")}
        media = {r[0] for r in con.execute("SELECT path FROM media_files")}
        post_tags = sorted(con.execute("SELECT post_id, tag FROM post_tags").fetchall())
        audit = con.execute("SELECT COUNT(*) FROM audit_log").fetchone()[0]
        return {"posts": posts, "categories": cats, "media": media, "post_tags": post_tags, "audit": audit, "has_ads": has_ads}
    finally:
        con.close()


def d1_record(r: dict) -> dict:
    return {"title": r["title"], "category": r["category"], "tags": r["tags"], "excerpt": r["excerpt"], "cover": r["cover"],
            "date": r["date"], "status": r["status"], "body": r["body_md"], "ads": C.ads_from_json(r.get("ads_json"))}


# ===================================================================== 計画
def build_plan(content_root: Path, persist_dir: Path) -> dict:
    db_file = WL.find_d1_file(persist_dir)
    d1 = read_d1(db_file)
    cats, posts, excluded, problems = load_content(content_root)

    conflicts, notes = [], []
    if not d1["has_ads"] and any(p.get("ads") for p in posts):
        problems.append("広告・PR表示（ads）を設定した記事がありますが、D1 に ads_json 列がありません。"
                        "先に apply_migrations_wrangler.py で 0002_post_ads.sql を適用してください")
    cats_add, cats_same = [], []
    next_order = max([c["sort_order"] for c in d1["categories"].values()] or [0]) + 1
    for c in cats:
        cur = d1["categories"].get(c["slug"])
        desc = c.get("description", "")
        if cur is None:
            cats_add.append({"slug": c["slug"], "name": c["name"], "description": desc, "sort_order": next_order})
            next_order += 1
        elif cur["name"] == c["name"] and cur["description"] == desc:
            cats_same.append(c["slug"])
        else:
            conflicts.append(f"カテゴリー {c['slug']}: D1 に同じ slug があり、名前か説明が異なります（上書きしません）")
        for other in d1["categories"].values():
            if other["slug"] != c["slug"] and other["name"] == c["name"]:
                notes.append(f"カテゴリー名「{c['name']}」が D1 の別の slug（{other['slug']}）と同じです")

    posts_add, posts_same = [], []
    for rec in posts:
        cur = d1["posts"].get(rec["slug"])
        if cur is None:
            posts_add.append(rec)
        elif cur["deleted_at"] is not None:
            conflicts.append(f"記事 {rec['slug']}: D1 では同じ slug の記事がゴミ箱にあります（上書きしません）")
        elif C.record_hash(d1_record(cur)) == C.record_hash(rec):
            posts_same.append(rec["slug"])
        else:
            conflicts.append(f"記事 {rec['slug']}: D1 に同じ slug があり、内容が異なります（上書きしません）")

    available_cats = set(d1["categories"]) | {c["slug"] for c in cats_add}
    references = []
    for rec in posts_add:
        cat_state = "D1 に登録済み" if rec["category"] in d1["categories"] else ("今回追加" if rec["category"] in available_cats else None)
        if cat_state is None:
            problems.append(f"記事 {rec['slug']}: カテゴリー {rec['category']} がありません")
        refs = [rec["cover"]] + IMG_RE.findall(rec["body"])
        missing = [r for r in refs if not re.match(r"^https?://", r, re.I) and r not in d1["media"]]
        for m in missing:
            problems.append(f"記事 {rec['slug']}: 画像 {m} が D1 の画像一覧にありません（先に import_media_wrangler.py で取り込んでください）")
        references.append({"slug": rec["slug"], "category": rec["category"], "category_state": cat_state or "なし",
                           "cover": rec["cover"], "cover_ok": rec["cover"] in d1["media"],
                           "body_images": len(refs) - 1, "missing": missing, "tags": rec["tags"]})

    tags_add = [(rec["slug"], t) for rec in posts_add for t in rec["tags"]]
    d1_only_posts = sorted(s for s in d1["posts"] if s not in {p["slug"] for p in posts})
    d1_only_cats = sorted(s for s in d1["categories"] if s not in {c["slug"] for c in cats})

    snapshot = WL.table_hashes(db_file, ("categories", "posts", "post_tags", "media_files"))
    fingerprint = json.dumps({
        "db": str(db_file.resolve()).lower(), "snapshot": snapshot, "cats_add": cats_add,
        "posts_add": [C.record_hash(p) + ":" + p["slug"] + ":" + p["updated"] for p in posts_add], "tags_add": tags_add,
    }, ensure_ascii=False, sort_keys=True)
    plan_id = hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()[:16]
    return {"db_file": db_file, "persist_dir": persist_dir, "content_root": content_root, "d1": d1,
            "cats_add": cats_add, "cats_same": cats_same, "posts_add": posts_add, "posts_same": posts_same, "tags_add": tags_add,
            "excluded": excluded, "conflicts": conflicts, "problems": problems, "notes": notes, "references": references,
            "d1_only_posts": d1_only_posts, "d1_only_cats": d1_only_cats, "plan_id": plan_id,
            "token": f"migration-{plan_id}"}


def has_work(plan) -> bool:
    return bool(plan["cats_add"] or plan["posts_add"] or plan["tags_add"])


def print_plan(plan: dict):
    p = print
    p("=== 既存コンテンツの移行プレビュー（読み取り専用・DB もファイルも変更していません） ===")
    p(f"対象DB      : {plan['db_file']}")
    p(f"保存場所    : {plan['persist_dir']}（--persist-to）")
    p(f"読み取り元  : {plan['content_root'] / 'content'}（変更しません）")
    p()
    p(f"■ 追加予定  カテゴリー {len(plan['cats_add'])} 件 / 記事 {len(plan['posts_add'])} 件 / タグ関連付け {len(plan['tags_add'])} 件")
    for c in plan["cats_add"]:
        p(f"    + カテゴリー {c['slug']}（{c['name']}） 並び順 {c['sort_order']}")
    for r in plan["posts_add"]:
        p(f"    + 記事 {r['slug']}「{r['title']}」 状態={r['status']} カテゴリー={r['category']} 日付={r['date']}")
    for slug, tag in plan["tags_add"]:
        p(f"    + タグ {slug} ← {tag}")
    p(f"■ 登録済み（変更しない）  カテゴリー {len(plan['cats_same'])} 件 / 記事 {len(plan['posts_same'])} 件")
    for s in plan["cats_same"]:
        p(f"    = カテゴリー {s}")
    for s in plan["posts_same"]:
        p(f"    = 記事 {s}")
    p(f"    D1 にだけある記事（変更しない）: {', '.join(plan['d1_only_posts']) or 'なし'}")
    p(f"    D1 にだけあるカテゴリー（変更しない）: {', '.join(plan['d1_only_cats']) or 'なし'}")
    p(f"    画像一覧（変更しない）: {len(plan['d1']['media'])} 件")
    p(f"■ 除外 {len(plan['excluded'])} 件")
    for slug, why in plan["excluded"]:
        p(f"    - {slug}  … {why}")
    p(f"■ 競合 {len(plan['conflicts'])} 件")
    for c in plan["conflicts"]:
        p(f"    ! {c}")
    p("■ 参照関係")
    for r in plan["references"]:
        p(f"    {r['slug']}: カテゴリー {r['category']}（{r['category_state']}） / アイキャッチ {r['cover']}"
          f"（{'画像一覧に登録済み' if r['cover_ok'] else '未登録'}） / 本文の画像 {r['body_images']} 件 / タグ {len(r['tags'])} 件")
    for pr in plan["problems"]:
        p(f"    ✗ {pr}")
    if not plan["references"] and not plan["problems"]:
        p("    （追加する記事はありません）")
    for n in plan["notes"]:
        p(f"■ 注意: {n}")
    p("■ 注意: 記事の状態はファイルと同じです。本人承認済みとしては記録しません。正本の切り替えもしません。")
    p()
    p(f"計画番号: {plan['plan_id']}")
    if plan["conflicts"] or plan["problems"]:
        p("競合または参照の問題があるため、このままでは移行できません。内容を確認してください。")
    elif has_work(plan):
        p("移行するには、Wrangler（pages dev）を止めてから次を実行してください:")
        extra = f' --persist-to "{plan["persist_dir"]}"' if Path(plan["persist_dir"]) != WL.DEFAULT_PERSIST else ""
        p(f"    python admin/scripts/migrate_content_wrangler.py --apply --plan {plan['plan_id']}{extra}")
    else:
        p("追加するものはありません。")


# ===================================================================== SQL
def make_sql(plan: dict, now: int) -> str:
    t = WL.sql_text
    lines = ["-- SHIENORICA: 既存コンテンツの移行（INSERT のみ。更新・削除なし。1回の --file 実行で全体が成功または取り消し）",
             f"-- 計画番号 {plan['plan_id']}"]
    for c in plan["cats_add"]:
        lines.append(f"INSERT INTO categories (slug, name, description, sort_order) VALUES ({t(c['slug'])}, {t(c['name'])}, "
                     f"{t(c['description'])}, {int(c['sort_order'])});")
    # 広告設定の列（ads_json）は、D1 に列がある場合だけ書き込む（無い場合は計画の段階で止めている）
    ads_col = ", ads_json" if plan["d1"].get("has_ads") else ""

    def ads_val(r):
        if not ads_col:
            return ""
        j = C.ads_to_json(r.get("ads"))
        return ", " + (t(j) if j else "NULL")

    for r in plan["posts_add"]:
        if r["status"] not in ("draft", "published"):
            raise MigrationError(f"状態 {r['status']} は移行できません")
        lines.append(
            "INSERT INTO posts (slug, title, category, excerpt, cover, body_md, status, is_sample, date, updated, version, edit_token, "
            f"deleted_at, created_at, updated_at{ads_col}) VALUES ({t(r['slug'])}, {t(r['title'])}, {t(r['category'])}, {t(r['excerpt'])}, "
            f"{t(r['cover'])}, {t(r['body'])}, {t(r['status'])}, 0, {t(r['date'])}, {t(r['updated'])}, 1, {t(plan['token'])}, "
            f"NULL, {now}, {now}{ads_val(r)});")
    for slug, tag in plan["tags_add"]:
        # 記事が見つからなければ post_id が NULL になり NOT NULL 制約で失敗 → ファイル全体が取り消される
        lines.append(f"INSERT INTO post_tags (post_id, tag) VALUES ((SELECT id FROM posts WHERE slug = {t(slug)} "
                     f"AND edit_token = {t(plan['token'])}), {t(tag)});")
    detail = f"categories {len(plan['cats_add'])}, posts {len(plan['posts_add'])}, tags {len(plan['tags_add'])}, plan {plan['plan_id']}"
    lines.append(f"INSERT INTO audit_log (at, action, target, detail) VALUES ({now}, 'content_migration', 'content', {t(detail)});")
    return "\n".join(lines) + "\n"


def make_rollback_sql(plan: dict) -> str:
    t = WL.sql_text
    token = t(plan["token"])
    cats = ", ".join(t(c["slug"]) for c in plan["cats_add"]) or "NULL"
    return (
        "-- SHIENORICA: 既存コンテンツの移行を取り消す SQL（自動では実行しません）\n"
        f"-- 計画番号 {plan['plan_id']} / 対象DB {plan['db_file']}\n"
        "-- この移行で追加し、その後に編集されていない（version = 1）記事と、そのタグだけを消します。\n"
        "-- カテゴリーは、この移行で追加し、どの記事にも使われていないものだけを消します。\n"
        "-- 操作履歴（audit_log）の移行記録は残ります。\n"
        "-- 実行する場合（Wrangler を止めてから）:\n"
        f"--   wrangler d1 execute <DB名> --local --persist-to \"{plan['persist_dir']}\" --file <このファイル>\n"
        f"DELETE FROM post_tags WHERE post_id IN (SELECT id FROM posts WHERE edit_token = {token} AND version = 1);\n"
        f"DELETE FROM posts WHERE edit_token = {token} AND version = 1;\n"
        f"DELETE FROM categories WHERE slug IN ({cats}) AND slug NOT IN (SELECT category FROM posts);\n")


# ===================================================================== バックアップ
def make_backup(persist_dir: Path, backup_root: Path, plan_id: str, stamp: str) -> Path:
    if not C.within_local(backup_root):
        raise MigrationError(f"バックアップ先は {C.LOCAL_BASE} 配下にしてください: {backup_root}")
    dest = backup_root / f"{stamp}-{plan_id}"
    if dest.exists():
        raise MigrationError(f"バックアップ先がすでに存在します: {dest}")
    backup_root.mkdir(parents=True, exist_ok=True)
    shutil.copytree(persist_dir, dest)
    original = WL.table_hashes(WL.find_d1_file(persist_dir))
    copied = WL.table_hashes(WL.find_d1_file(dest))
    if original != copied or not original:
        raise MigrationError(f"バックアップの内容が元の D1 と一致しません。移行を中止しました: {dest}")
    return dest


def restore_backup(backup_dir: Path, persist_dir: Path):
    """バックアップから D1 の保存フォルダーを戻す（テスト・手動復旧用。Wrangler を止めた状態で使う）"""
    if WL.workerd_running():
        raise MigrationError("Wrangler（workerd）が起動中です。止めてから復元してください。")
    if persist_dir.exists():
        shutil.rmtree(persist_dir)
    shutil.copytree(backup_dir, persist_dir)


# ===================================================================== 検証
def verify(plan: dict, before: dict, after: dict) -> list:
    errs = []
    if len(after["posts"]) != len(before["posts"]) + len(plan["posts_add"]):
        errs.append(f"記事の件数が想定と違います（{len(before['posts'])} → {len(after['posts'])}）")
    if len(after["categories"]) != len(before["categories"]) + len(plan["cats_add"]):
        errs.append("カテゴリーの件数が想定と違います")
    if len(after["post_tags"]) != len(before["post_tags"]) + len(plan["tags_add"]):
        errs.append("タグ関連付けの件数が想定と違います")
    if after["media"] != before["media"]:
        errs.append("画像一覧が変化しています")
    if after["audit"] != before["audit"] + 1:
        errs.append("操作履歴の件数が想定と違います")
    for slug, row in before["posts"].items():
        if after["posts"].get(slug) != row:
            errs.append(f"既存の記事 {slug} が変化しています")
    for slug, row in before["categories"].items():
        if after["categories"].get(slug) != row:
            errs.append(f"既存のカテゴリー {slug} が変化しています")
    if not set(map(tuple, before["post_tags"])) <= set(map(tuple, after["post_tags"])):
        errs.append("既存のタグ関連付けが変化しています")
    for c in plan["cats_add"]:
        got = after["categories"].get(c["slug"])
        if got != c:
            errs.append(f"カテゴリー {c['slug']} の内容が想定と違います")
    for rec in plan["posts_add"]:
        got = after["posts"].get(rec["slug"])
        if not got:
            errs.append(f"記事 {rec['slug']} が追加されていません")
            continue
        if C.record_hash(d1_record(got)) != C.record_hash(rec) or got["body_md"] != rec["body"]:
            errs.append(f"記事 {rec['slug']} の内容（本文・カテゴリー・タグ等）がファイルと一致しません")
        if got["tags"] != rec["tags"]:
            errs.append(f"記事 {rec['slug']} のタグがファイルと一致しません")
        if (got["version"], got["edit_token"], got["is_sample"], got["deleted_at"]) != (1, plan["token"], 0, None):
            errs.append(f"記事 {rec['slug']} の管理項目が想定と違います")
        for ref in [got["cover"]] + IMG_RE.findall(got["body_md"]):
            if not re.match(r"^https?://", ref, re.I) and ref not in after["media"]:
                errs.append(f"記事 {rec['slug']} の画像 {ref} が画像一覧にありません")
        if got["category"] not in after["categories"]:
            errs.append(f"記事 {rec['slug']} のカテゴリーがありません")
    return errs


# ===================================================================== 実行
def apply(plan_id: str, args) -> int:
    if WL.workerd_running():
        print("中止: Wrangler（pages dev）が起動中です。止めてから実行してください（バックアップの整合性のため）。", file=sys.stderr)
        return 1
    plan = build_plan(args.content_root, args.persist_dir)
    if plan["plan_id"] != plan_id:
        print(f"中止: 計画番号が一致しません（指定 {plan_id} / 現在 {plan['plan_id']}）。", file=sys.stderr)
        print("  プレビューの後に content/ か D1 が変わりました。もう一度プレビューして内容を確認してください。", file=sys.stderr)
        return 2
    if plan["conflicts"] or plan["problems"]:
        print("中止: 競合または参照の問題があります。プレビューで内容を確認してください。", file=sys.stderr)
        for x in plan["conflicts"] + plan["problems"]:
            print("  " + x, file=sys.stderr)
        return 1
    if not has_work(plan):
        print("追加するものはありません。DB は変更していません。")
        return 0
    if not C.within_local(args.work_dir):
        raise MigrationError(f"作業フォルダーは {C.LOCAL_BASE} 配下にしてください: {args.work_dir}")

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup = make_backup(args.persist_dir, args.backup_dir, plan_id, stamp)
    print(f"バックアップを作成し、全テーブルの一致を確認しました: {backup}")

    args.work_dir.mkdir(parents=True, exist_ok=True)
    now = int(time.time())
    sql_file = args.work_dir / f"apply-{stamp}-{plan_id}.sql"
    rollback_file = args.work_dir / f"rollback-{stamp}-{plan_id}.sql"
    sql_file.write_text(make_sql(plan, now), encoding="utf-8")
    rollback_file.write_text(make_rollback_sql(plan), encoding="utf-8")

    before = plan["d1"]
    r = WL.run_sql_file(args.config_dir, args.persist_dir, sql_file, args.wrangler_js, WL.node_path())
    if r.returncode != 0:
        tail = "\n".join((r.stdout + r.stderr).strip().splitlines()[-10:])
        unchanged = read_d1(plan["db_file"]) == before
        print("中止: Wrangler の実行に失敗しました。\n" + tail, file=sys.stderr)
        print("  D1 は変更されていません（--file の実行は全体が取り消されます）。" if unchanged
              else f"  注意: D1 の内容が変化しています。バックアップから戻してください: {backup}", file=sys.stderr)
        return 1

    after = read_d1(plan["db_file"])
    errs = verify(plan, before, after)
    if errs:
        print("検証で問題が見つかりました:", file=sys.stderr)
        for e in errs:
            print("  ✗ " + e, file=sys.stderr)
        print(f"  ロールバック SQL（未実行）: {rollback_file}\n  バックアップ: {backup}", file=sys.stderr)
        return 1
    print(f"移行しました: カテゴリー {len(plan['cats_add'])} 件 / 記事 {len(plan['posts_add'])} 件 / タグ関連付け {len(plan['tags_add'])} 件")
    print("検証: 件数・本文・カテゴリー・タグ・画像参照・既存データの不変性 すべて一致")
    print(f"バックアップ: {backup}")
    print(f"ロールバック SQL（未実行）: {rollback_file}")
    print("管理画面を開いている場合は、ページを再読み込みしてください。")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="content/ の正式記事・カテゴリー・タグを Wrangler のローカル D1 に追加する（既定はプレビューのみ）")
    ap.add_argument("--apply", action="store_true", help="移行を実行する（--plan が必要）")
    ap.add_argument("--plan", help="プレビューで表示された計画番号")
    ap.add_argument("--persist-to", default=str(WL.DEFAULT_PERSIST), help="wrangler pages dev の --persist-to と同じ場所")
    ap.add_argument("--content-root", default=str(C.ROOT), help=argparse.SUPPRESS)        # テスト用
    ap.add_argument("--config-dir", default=str(C.ADMIN), help=argparse.SUPPRESS)          # テスト用
    ap.add_argument("--work-dir", default=str(DEFAULT_WORK_DIR), help=argparse.SUPPRESS)   # テスト用
    ap.add_argument("--backup-dir", default=str(DEFAULT_BACKUP_DIR), help=argparse.SUPPRESS)
    ap.add_argument("--wrangler-js", default=str(WL.default_wrangler_js()), help=argparse.SUPPRESS)
    a = ap.parse_args(argv)

    a.persist_dir = Path(os.path.abspath(a.persist_to))
    if not C.within_local(a.persist_dir):
        print(f"--persist-to は {C.LOCAL_BASE} 配下にしてください（NAS 上の DB は対象外）: {a.persist_dir}", file=sys.stderr)
        return 1
    a.content_root = Path(os.path.abspath(a.content_root))
    a.config_dir = Path(os.path.abspath(a.config_dir))
    a.work_dir = Path(os.path.abspath(a.work_dir))
    a.backup_dir = Path(os.path.abspath(a.backup_dir))
    a.wrangler_js = Path(a.wrangler_js)
    try:
        if not a.apply:
            if a.plan:
                print("注意: --plan は --apply と一緒に指定したときだけ使われます。今回はプレビューのみです。")
            print_plan(build_plan(a.content_root, a.persist_dir))
            return 0
        if not a.plan or not re.fullmatch(r"[0-9a-f]{16}", a.plan):
            print("中止: --apply には、プレビューで表示された16桁の計画番号（--plan）が必要です。", file=sys.stderr)
            return 1
        return apply(a.plan, a)
    except MigrationError as e:
        print(f"中止: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

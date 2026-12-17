"""
既存コンテンツ移行（migrate_content_wrangler.py）の回帰テスト

    python admin/tests/test_content_migration.py

- 書き込みは %LOCALAPPDATA%\\shienorica-admin-dev\\tests-migration\\<乱数> の使い捨て D1 だけで行い、終了時に削除する
- 使い捨て D1 には、現在のローカル D1 と同じ形のデータ（テスト記事・テストカテゴリー・画像1件）を入れて検証する
- content/ は一時フォルダーにコピーしたものを読む（本物の content/ は読み取りのみ）
- 実際の Wrangler ローカル D1・content・dist・assets・build.py が変わっていないことを最後に確認する
"""
import hashlib
import io
import json
import re
import shutil
import sqlite3
import subprocess
import sys
import unittest
import uuid
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import _common as C  # noqa: E402
import migrate_content_wrangler as MC  # noqa: E402
import wrangler_local as WL  # noqa: E402

ISO_BASE = C.LOCAL_BASE / "tests-migration"
WRANGLER_JS = WL.default_wrangler_js()
# テスト専用の固定データ（実際の content/ に記事・画像が増えても期待値が変わらないようにする）
FIXTURE = Path(__file__).resolve().parent / "fixtures" / "site-v1"
CORE_TABLES = ("categories", "posts", "post_tags", "media_files", "audit_log")


def tree_hash(paths):
    h = hashlib.sha256()
    for base in paths:
        files = [base] if base.is_file() else sorted(p for p in base.rglob("*") if p.is_file())
        for f in files:
            h.update(str(f.relative_to(C.ROOT)).encode())
            h.update(f.read_bytes())
    return h.hexdigest()


def real_d1():
    try:
        return WL.table_hashes(WL.find_d1_file(WL.DEFAULT_PERSIST), CORE_TABLES)
    except WL.WranglerLocalError:
        return None


PROTECTED = [C.ROOT / "content", C.ROOT / "dist", C.ROOT / "assets", C.ROOT / "scripts" / "build.py"]
BEFORE_FILES = tree_hash(PROTECTED)
BEFORE_REAL_D1 = real_d1()


def run(argv):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = MC.main(argv)
    return code, out.getvalue(), err.getvalue()


@unittest.skipUnless(WRANGLER_JS.is_file(), "Wrangler が未導入")
class MigrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = ISO_BASE / ("run-" + uuid.uuid4().hex[:8])
        cls.config = cls.base / "config"
        cls.config.mkdir(parents=True)
        shutil.copy2(C.ADMIN / "wrangler.toml", cls.config / "wrangler.toml")
        shutil.copytree(C.ADMIN / "migrations", cls.config / "migrations")
        cls.template = cls.base / "template-state"
        r = subprocess.run([WL.node_path(), str(WRANGLER_JS), "d1", "migrations", "apply", "shienorica-admin-local", "--local",
                            "--persist-to", str(cls.template)], cwd=cls.config, env=WL.safe_env(), stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
        if r.returncode != 0:
            raise RuntimeError("使い捨て D1 の作成に失敗: " + (r.stdout + r.stderr)[-800:])
        # 現在のローカル D1 と同じ形の既存データ（テストカテゴリー・テスト記事・画像1件）
        con = sqlite3.connect(WL.find_d1_file(cls.template))
        con.executescript("""
            INSERT INTO categories (slug, name, description, sort_order) VALUES ('test', 'テスト', 'テスト用カテゴリー', 1);
            INSERT INTO media_files (path) VALUES ('assets/img/shienorica-blog-start.svg');
            INSERT INTO posts (slug,title,category,excerpt,cover,body_md,status,is_sample,date,updated,version,edit_token,created_at,updated_at)
              VALUES ('test-article-001','テスト記事','test','要約','assets/img/shienorica-blog-start.svg','本文\n','draft',0,
                      '2026-11-22','2026-11-22',3,'x',1,2);
            INSERT INTO audit_log (at, action, target, detail) VALUES (1, 'post_create', 'test-article-001', 'draft');
        """)
        con.commit()
        con.close()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.base, ignore_errors=True)

    def setUp(self):
        self.case = self.base / uuid.uuid4().hex[:8]
        self.persist = self.case / "state"
        shutil.copytree(self.template, self.persist)
        self.site = self.case / "site"
        (self.site / "assets").mkdir(parents=True)
        shutil.copytree(FIXTURE / "content", self.site / "content")
        shutil.copytree(FIXTURE / "assets" / "img", self.site / "assets" / "img")
        self.work = self.case / "work"
        self.backups = self.case / "backups"
        self.assertNotEqual(self.persist.resolve(), WL.DEFAULT_PERSIST.resolve(), "実際の D1 を対象にしてはいけない")
        self._orig_running = WL.workerd_running
        WL.workerd_running = lambda: False   # 利用者の Wrangler 起動有無に左右されないようにする（隔離 D1 のみ対象）

    def tearDown(self):
        WL.workerd_running = self._orig_running
        shutil.rmtree(self.case, ignore_errors=True)

    # ---- helpers
    def cli(self, *extra):
        return run(["--persist-to", str(self.persist), "--content-root", str(self.site), "--config-dir", str(self.config),
                    "--work-dir", str(self.work), "--backup-dir", str(self.backups), "--wrangler-js", str(WRANGLER_JS), *extra])

    def db(self):
        return WL.find_d1_file(self.persist)

    def q(self, sql, args=()):
        con = sqlite3.connect("file:" + self.db().as_posix() + "?mode=ro", uri=True)
        try:
            return con.execute(sql, args).fetchall()
        finally:
            con.close()

    def write(self, sql):
        con = sqlite3.connect(self.db())
        con.executescript(sql)
        con.commit()
        con.close()

    def hashes(self):
        return WL.table_hashes(self.db(), CORE_TABLES)

    def plan_id(self, out):
        return re.search(r"計画番号: ([0-9a-f]{16})", out).group(1)

    def preview_and_apply(self):
        code, out, err = self.cli()
        self.assertEqual(code, 0, err)
        code, out2, err2 = self.cli("--apply", "--plan", self.plan_id(out))
        return code, out2, err2

    # ---- preview
    def test_preview_is_read_only_and_shows_all_sections(self):
        before = self.db().read_bytes()
        code, out, err = self.cli()
        self.assertEqual(code, 0, err)
        for label in ("対象DB", "■ 追加予定  カテゴリー 6 件 / 記事 1 件 / タグ関連付け 1 件", "■ 登録済み（変更しない）",
                      "■ 除外 6 件", "■ 競合 0 件", "■ 参照関係", "計画番号:", "本人承認済みとしては記録しません"):
            self.assertIn(label, out)
        self.assertIn("+ 記事 shienorica-blog-start", out)
        self.assertIn("+ タグ shienorica-blog-start ← お知らせ", out)
        self.assertIn("D1 にだけある記事（変更しない）: test-article-001", out)
        self.assertIn("D1 にだけあるカテゴリー（変更しない）: test", out)
        self.assertIn("アイキャッチ assets/img/shienorica-blog-start.svg（画像一覧に登録済み）", out)
        self.assertEqual(len(re.findall(r"架空のサンプル記事（移行しない）", out)), 6)
        self.assertEqual(self.db().read_bytes(), before, "プレビューで DB が変化した")
        self.assertFalse(self.work.exists() or self.backups.exists(), "プレビューでファイルを作った")

    def test_apply_requires_valid_plan(self):
        before = self.hashes()
        self.assertEqual(self.cli("--apply")[0], 1)
        self.assertEqual(self.cli("--apply", "--plan", "xyz")[0], 1)
        code, _, err = self.cli("--apply", "--plan", "0" * 16)
        self.assertEqual(code, 2)
        self.assertIn("一致しません", err)
        self.assertEqual(self.hashes(), before)
        self.assertFalse(self.backups.exists())

    def test_refuses_while_wrangler_is_running(self):
        _, out, _ = self.cli()
        WL.workerd_running = lambda: True
        code, _, err = self.cli("--apply", "--plan", self.plan_id(out))
        self.assertEqual(code, 1)
        self.assertIn("起動中", err)
        self.assertFalse(self.backups.exists())
        self.assertEqual(self.q("SELECT COUNT(*) FROM posts")[0][0], 1)

    # ---- apply
    def test_apply_adds_only_and_verifies(self):
        before = MC.read_d1(self.db())
        before_hash = self.hashes()
        code, out, err = self.preview_and_apply()
        self.assertEqual(code, 0, out + err)
        self.assertIn("検証: 件数・本文・カテゴリー・タグ・画像参照・既存データの不変性 すべて一致", out)
        after = MC.read_d1(self.db())
        self.assertEqual(len(after["posts"]), 2)
        self.assertEqual(len(after["categories"]), 7)
        self.assertEqual(len(after["post_tags"]), 1)
        self.assertEqual(after["media"], before["media"], "画像一覧は変更しない")
        self.assertEqual(after["posts"]["test-article-001"], before["posts"]["test-article-001"], "テスト記事は変更しない")
        self.assertEqual(after["categories"]["test"], before["categories"]["test"], "テストカテゴリーは変更しない")
        self.assertEqual([after["categories"][s]["sort_order"] for s in ("photo", "travel", "diy", "gadget", "appdev", "etsy")],
                         [2, 3, 4, 5, 6, 7], "既存カテゴリーの後ろにファイルの順番で並ぶ")
        post = after["posts"]["shienorica-blog-start"]
        file_rec = C.file_records(self.site)["shienorica-blog-start"]
        self.assertEqual(C.record_hash(MC.d1_record(post)), C.record_hash(file_rec))
        self.assertEqual(post["body_md"], C.normalize_body(file_rec["body"]))
        self.assertEqual((post["status"], post["tags"], post["version"], post["is_sample"]), ("published", ["お知らせ"], 1, 0))
        self.assertFalse(any(s.startswith("sample-") for s in after["posts"]), "サンプル記事は移行しない")
        self.assertEqual(self.q("SELECT action FROM audit_log ORDER BY id DESC LIMIT 1")[0][0], "content_migration")
        # バックアップは移行前の状態と一致
        backup = next(self.backups.iterdir())
        self.assertEqual(WL.table_hashes(WL.find_d1_file(backup), CORE_TABLES), before_hash)
        # 追加 SQL に更新・削除がない／ロールバック SQL は作成のみ
        applied = next(self.work.glob("apply-*.sql")).read_text(encoding="utf-8")
        self.assertNotRegex(applied, r"(?i)\b(UPDATE|DELETE|DROP|ALTER|REPLACE)\b")
        rollback = next(self.work.glob("rollback-*.sql")).read_text(encoding="utf-8")
        self.assertIn("DELETE FROM posts WHERE edit_token", rollback)
        self.assertEqual(len(after["posts"]), 2, "ロールバックは自動実行されていない")

    def test_second_run_adds_nothing(self):
        self.assertEqual(self.preview_and_apply()[0], 0)
        code, out, _ = self.cli()
        self.assertEqual(code, 0)
        self.assertIn("■ 追加予定  カテゴリー 0 件 / 記事 0 件 / タグ関連付け 0 件", out)
        self.assertIn("= 記事 shienorica-blog-start", out)
        before = self.hashes()
        code, out2, _ = self.cli("--apply", "--plan", self.plan_id(out))
        self.assertEqual(code, 0)
        self.assertIn("追加するものはありません", out2)
        self.assertEqual(self.hashes(), before)

    def test_same_slug_with_different_content_is_a_conflict(self):
        self.write("""INSERT INTO posts (slug,title,category,excerpt,cover,body_md,status,is_sample,date,updated,version,edit_token,created_at,updated_at)
                      VALUES ('shienorica-blog-start','別の内容','test','','','違う本文\n','draft',0,'2026-11-21','2026-11-21',1,'',0,0);""")
        before = self.hashes()
        code, out, _ = self.cli()
        self.assertEqual(code, 0)
        self.assertIn("■ 競合 1 件", out)
        self.assertIn("内容が異なります（上書きしません）", out)
        code, _, err = self.cli("--apply", "--plan", self.plan_id(out))
        self.assertEqual(code, 1)
        self.assertIn("競合", err)
        self.assertEqual(self.hashes(), before, "競合時は何も書き込まない")
        self.assertFalse(self.backups.exists())

    def test_same_slug_with_same_content_is_registered(self):
        rec = C.file_records(self.site)["shienorica-blog-start"]
        con = sqlite3.connect(self.db())
        con.execute("INSERT INTO categories (slug,name,description,sort_order) VALUES ('photo','写真',?,2)",
                    ([c for c in json.loads((self.site / "content" / "categories.json").read_text(encoding="utf-8")) if c["slug"] == "photo"][0]["description"],))
        cur = con.execute("""INSERT INTO posts (slug,title,category,excerpt,cover,body_md,status,is_sample,date,updated,version,edit_token,created_at,updated_at)
                             VALUES (?,?,?,?,?,?,?,0,?,?,1,'',0,0)""",
                          (rec["slug"], rec["title"], rec["category"], rec["excerpt"], rec["cover"], C.normalize_body(rec["body"]),
                           rec["status"], rec["date"], rec["updated"]))
        con.execute("INSERT INTO post_tags (post_id, tag) VALUES (?, 'お知らせ')", (cur.lastrowid,))
        con.commit()
        con.close()
        code, out, _ = self.cli()
        self.assertIn("■ 競合 0 件", out)
        self.assertIn("= 記事 shienorica-blog-start", out)
        self.assertIn("= カテゴリー photo", out)
        self.assertIn("■ 追加予定  カテゴリー 5 件 / 記事 0 件 / タグ関連付け 0 件", out)
        self.assertEqual(self.cli("--apply", "--plan", self.plan_id(out))[0], 0)
        self.assertEqual(self.q("SELECT COUNT(*) FROM post_tags")[0][0], 1, "タグを二重に付けない")

    def test_category_conflict_stops(self):
        self.write("INSERT INTO categories (slug,name,description,sort_order) VALUES ('photo','フォト','別の説明',2);")
        code, out, _ = self.cli()
        self.assertIn("■ 競合 1 件", out)
        self.assertEqual(self.cli("--apply", "--plan", self.plan_id(out))[0], 1)
        self.assertEqual(self.q("SELECT name FROM categories WHERE slug='photo'")[0][0], "フォト", "既存カテゴリーを上書きしない")

    def test_missing_image_reference_stops(self):
        self.write("DELETE FROM posts; DELETE FROM media_files;")
        code, out, _ = self.cli()
        self.assertIn("画像一覧にありません", out)
        self.assertIn("移行できません", out)
        self.assertEqual(self.cli("--apply", "--plan", self.plan_id(out))[0], 1)
        self.assertEqual(self.q("SELECT COUNT(*) FROM categories")[0][0], 1)

    def test_plan_changes_when_content_or_db_change(self):
        _, out, _ = self.cli()
        md = self.site / "content" / "posts" / "shienorica-blog-start.md"
        md.write_text(md.read_text(encoding="utf-8") + "追記\n", encoding="utf-8")
        self.assertEqual(self.cli("--apply", "--plan", self.plan_id(out))[0], 2)
        _, out, _ = self.cli()
        self.write("INSERT INTO media_files (path) VALUES ('assets/img/other.png');")
        self.assertEqual(self.cli("--apply", "--plan", self.plan_id(out))[0], 2)
        self.assertEqual(self.q("SELECT COUNT(*) FROM posts")[0][0], 1)

    def test_special_characters_round_trip(self):
        tricky = "セミコロン; と 'クォート' と \"二重\" と \\ と 改行\n\n- 箇条書き;\n絵文字 📷\n"
        (self.site / "content" / "posts" / "shienorica-blog-start.md").write_text(tricky, encoding="utf-8")
        code, out, err = self.preview_and_apply()
        self.assertEqual(code, 0, out + err)
        self.assertEqual(self.q("SELECT body_md FROM posts WHERE slug='shienorica-blog-start'")[0][0], C.normalize_body(tricky))

    def test_failure_midway_leaves_db_unchanged(self):
        before = self.hashes()
        _, out, _ = self.cli()
        orig = MC.make_sql
        MC.make_sql = lambda plan, now: orig(plan, now) + "INSERT INTO no_such_table VALUES (1);\n"
        try:
            code, _, err = self.cli("--apply", "--plan", self.plan_id(out))
        finally:
            MC.make_sql = orig
        self.assertEqual(code, 1)
        self.assertIn("D1 は変更されていません", err)
        self.assertEqual(self.hashes(), before, "途中で失敗しても一部だけ追加された状態にならない")

    def test_backup_can_restore_previous_state(self):
        before = self.hashes()
        self.assertEqual(self.preview_and_apply()[0], 0)
        self.assertNotEqual(self.hashes(), before)
        backup = next(self.backups.iterdir())
        MC.restore_backup(backup, self.persist)
        self.assertEqual(self.hashes(), before, "バックアップから移行前の状態に戻せる")

    def test_rollback_sql_removes_only_added_rows(self):
        before = MC.read_d1(self.db())
        self.assertEqual(self.preview_and_apply()[0], 0)
        rollback = next(self.work.glob("rollback-*.sql"))
        r = WL.run_sql_file(self.config, self.persist, rollback, WRANGLER_JS, WL.node_path())
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        after = MC.read_d1(self.db())
        for key in ("posts", "categories", "post_tags", "media"):
            self.assertEqual(after[key], before[key], f"{key} が移行前と一致しない")

    def test_rollback_keeps_posts_edited_after_migration(self):
        self.assertEqual(self.preview_and_apply()[0], 0)
        self.write("UPDATE posts SET version = 2 WHERE slug = 'shienorica-blog-start';")
        rollback = next(self.work.glob("rollback-*.sql"))
        self.assertEqual(WL.run_sql_file(self.config, self.persist, rollback, WRANGLER_JS, WL.node_path()).returncode, 0)
        self.assertEqual(self.q("SELECT COUNT(*) FROM posts WHERE slug='shienorica-blog-start'")[0][0], 1)
        self.assertEqual(self.q("SELECT COUNT(*) FROM categories WHERE slug='photo'")[0][0], 1, "使用中のカテゴリーは消さない")

    def test_invalid_content_is_refused(self):
        pj = self.site / "content" / "posts.json"
        posts = json.loads(pj.read_text(encoding="utf-8"))
        posts[0]["category"] = "nope"
        pj.write_text(json.dumps(posts, ensure_ascii=False), encoding="utf-8")
        code, _, err = self.cli()
        self.assertEqual(code, 1)
        self.assertIn("build.py の検査に合格しません", err)

    def test_target_db_checks(self):
        code, _, err = run(["--persist-to", str(self.case / "empty"), "--content-root", str(self.site)])
        self.assertEqual(code, 1)
        self.assertIn("見つかりません", err)
        code, _, err = run(["--persist-to", str(C.ADMIN / ".wrangler" / "state")])
        self.assertEqual(code, 1)
        self.assertIn("配下にしてください", err)


class VerifyUnitTests(unittest.TestCase):
    def test_verify_detects_changes_to_existing_rows(self):
        before = {"posts": {"a": {"x": 1}}, "categories": {"c": {"slug": "c"}}, "post_tags": [(1, "t")], "media": {"m"}, "audit": 1}
        after = {"posts": {"a": {"x": 2}}, "categories": {}, "post_tags": [], "media": set(), "audit": 1}
        plan = {"posts_add": [], "cats_add": [], "tags_add": [], "token": "t"}
        errs = MC.verify(plan, before, after)
        self.assertTrue(any("既存の記事 a" in e for e in errs))
        self.assertTrue(any("画像一覧" in e for e in errs))
        self.assertTrue(any("操作履歴" in e for e in errs))

    def test_sql_text_is_hex_encoded(self):
        self.assertEqual(WL.sql_text("a';--"), "CAST(X'61273B2D2D' AS TEXT)")


class ZZ_ProtectedUnchanged(unittest.TestCase):
    def test_files_unchanged(self):
        self.assertEqual(tree_hash(PROTECTED), BEFORE_FILES, "content・dist・assets・build.py が変更されています")

    def test_real_wrangler_d1_unchanged(self):
        self.assertEqual(real_d1(), BEFORE_REAL_D1, "実際の Wrangler ローカル D1 が変化しています")


if __name__ == "__main__":
    ISO_BASE.mkdir(parents=True, exist_ok=True)
    try:
        unittest.main(verbosity=2)
    finally:
        shutil.rmtree(ISO_BASE, ignore_errors=True)

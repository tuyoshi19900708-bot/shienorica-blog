"""
ローカル D1 マイグレーション（apply_migrations_wrangler.py）のテスト

    python admin/tests/test_wrangler_migrations.py

- 書き込みは %LOCALAPPDATA%\\shienorica-admin-dev\\tests-migrate\\<乱数> の使い捨て D1 だけで行い、終了時に削除する
- 0001 だけ適用した D1（既存記事あり）に 0002_post_ads.sql を適用し、既存データが変わらないことを確認する
- 実際の Wrangler ローカル D1 が変わっていないことを最後に確認する
"""
import io
import shutil
import sqlite3
import subprocess
import sys
import unittest
import uuid
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import _common as C  # noqa: E402
import apply_migrations_wrangler as AM  # noqa: E402
import wrangler_local as WL  # noqa: E402

ISO_BASE = C.LOCAL_BASE / "tests-migrate"
WRANGLER_JS = WL.default_wrangler_js()
CORE_TABLES = ("categories", "posts", "post_tags", "media_files", "audit_log")


def real_d1():
    try:
        return WL.table_hashes(WL.find_d1_file(WL.DEFAULT_PERSIST), CORE_TABLES)
    except WL.WranglerLocalError:
        return None


BEFORE_REAL_D1 = real_d1()


@unittest.skipUnless(WRANGLER_JS.is_file(), "Wrangler が未導入")
class MigrateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = ISO_BASE / ("run-" + uuid.uuid4().hex[:8])
        cls.config = cls.base / "config"
        (cls.config / "migrations").mkdir(parents=True)
        shutil.copy2(C.ADMIN / "wrangler.toml", cls.config / "wrangler.toml")
        shutil.copy2(C.ADMIN / "migrations" / "0001_init.sql", cls.config / "migrations" / "0001_init.sql")
        cls.template = cls.base / "template"
        r = subprocess.run([WL.node_path(), str(WRANGLER_JS), "d1", "migrations", "apply", "shienorica-admin-local", "--local",
                            "--persist-to", str(cls.template)], cwd=cls.config, env=WL.safe_env(), stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
        if r.returncode != 0:
            raise RuntimeError("使い捨て D1 の作成に失敗: " + (r.stdout + r.stderr)[-800:])
        con = sqlite3.connect(WL.find_d1_file(cls.template))
        con.executescript("""
            INSERT INTO categories (slug, name, description, sort_order) VALUES ('test', 'テスト', '', 1);
            INSERT INTO media_files (path) VALUES ('assets/img/shienorica-blog-start.svg');
            INSERT INTO posts (slug, title, category, excerpt, cover, body_md, status, is_sample, date, updated, version, edit_token, created_at, updated_at)
              VALUES ('test-article-001', 'テスト記事', 'test', '', 'assets/img/shienorica-blog-start.svg', '本文\n', 'draft', 0, '2026-11-22', '2026-11-22', 3, 'x', 1, 2);
            INSERT INTO post_tags (post_id, tag) VALUES (1, 'タグ');
            INSERT INTO audit_log (at, action, target, detail) VALUES (1, 'login', '', '');
        """)
        con.commit()
        con.close()
        # 0002 を「新しく追加されたマイグレーション」として置く
        shutil.copy2(C.ADMIN / "migrations" / "0002_post_ads.sql", cls.config / "migrations" / "0002_post_ads.sql")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.base, ignore_errors=True)

    def setUp(self):
        self.case = self.base / uuid.uuid4().hex[:8]
        self.persist = self.case / "state"
        shutil.copytree(self.template, self.persist)
        self.backups = self.case / "backups"
        self.nowrk = mock.patch.object(WL, "workerd_running", return_value=False)
        self.nowrk.start()

    def tearDown(self):
        self.nowrk.stop()
        shutil.rmtree(self.case, ignore_errors=True)

    def run_main(self, *extra):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = AM.main(["--persist-to", str(self.persist), "--config-dir", str(self.config),
                            "--backup-dir", str(self.backups), *extra])
        return code, out.getvalue(), err.getvalue()

    def plan_id(self):
        code, out, _ = self.run_main()
        self.assertEqual(code, 0)
        return out.split("計画番号: ")[1].split()[0]

    def db(self):
        return WL.find_d1_file(self.persist)

    def test_preview_changes_nothing(self):
        before = AM.snapshot(self.db())
        code, out, _ = self.run_main()
        self.assertEqual(code, 0)
        self.assertIn("未適用（今回適用する）: 0002_post_ads.sql", out)
        self.assertEqual(AM.snapshot(self.db()), before)
        self.assertFalse(self.backups.exists())

    def test_apply_adds_column_keeps_data_and_backs_up(self):
        before = AM.snapshot(self.db())
        code, out, err = self.run_main("--apply", "--plan", self.plan_id())
        self.assertEqual(code, 0, out + err)
        con = sqlite3.connect(self.db())
        try:
            self.assertIn("ads_json", [r[1] for r in con.execute("PRAGMA table_info(posts)")])
            self.assertEqual(con.execute("SELECT COUNT(*) FROM posts WHERE ads_json IS NOT NULL").fetchone()[0], 0)
            self.assertEqual([r[0] for r in con.execute("SELECT name FROM d1_migrations ORDER BY id")], ["0001_init.sql", "0002_post_ads.sql"])
        finally:
            con.close()
        self.assertEqual(AM.snapshot(self.db(), exclude_cols={"posts": {"ads_json"}}), before)
        backups = list(self.backups.iterdir())
        self.assertEqual(len(backups), 1)
        self.assertEqual(AM.snapshot(WL.find_d1_file(backups[0])), before)  # バックアップは適用前の状態
        # 2回目は何もしない
        code, out, _ = self.run_main()
        self.assertIn("未適用（今回適用する）: なし", out)

    def test_restore_returns_to_backup(self):
        before = AM.snapshot(self.db())
        code, out, err = self.run_main("--apply", "--plan", self.plan_id())
        self.assertEqual(code, 0, out + err)
        backup = next(self.backups.iterdir())
        code, out, err = self.run_main("--restore", str(backup))
        self.assertEqual(code, 0, out + err)
        self.assertEqual(AM.snapshot(self.db()), before)
        self.assertEqual(AM.applied_migrations(self.db()), ["0001_init.sql"])
        self.assertTrue(any(p.name.startswith("state.before-restore-") for p in self.case.iterdir()))  # 復元前の状態も残す

    def test_wrong_plan_refused(self):
        before = AM.snapshot(self.db())
        code, _, err = self.run_main("--apply", "--plan", "0000000000000000")
        self.assertEqual(code, 2)
        self.assertEqual(AM.snapshot(self.db()), before)
        self.assertFalse(self.backups.exists())

    def test_refused_while_wrangler_running(self):
        pid = self.plan_id()
        with mock.patch.object(WL, "workerd_running", return_value=True):
            code, _, err = self.run_main("--apply", "--plan", pid)
        self.assertEqual(code, 1)
        self.assertIn("起動中", err)
        self.assertEqual(AM.applied_migrations(self.db()), ["0001_init.sql"])

    def test_never_remote(self):
        cmd = AM.migrate_command(self.config, self.persist, WRANGLER_JS, "node")
        self.assertIn("--local", cmd)
        self.assertNotIn("--remote", cmd)

    def test_refuses_persist_dir_outside_local(self):
        code, _, err = AM.main(["--persist-to", str(C.ROOT / "x")]), None, None
        self.assertEqual(code, 1)


class RealD1Unchanged(unittest.TestCase):
    def test_zz_real_local_d1_unchanged(self):
        self.assertEqual(real_d1(), BEFORE_REAL_D1)


if __name__ == "__main__":
    unittest.main(verbosity=2)

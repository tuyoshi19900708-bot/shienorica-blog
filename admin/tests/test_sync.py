"""
取り込み・比較用書き出し・混入チェック・ローカルHTTPサーバーの自動テスト（外部通信なし）

    python admin/tests/test_sync.py

- テスト用のDBと content のコピーは %LOCALAPPDATA%\\shienorica-admin-dev\\tests 配下に作り、終了時に削除する
- 実際の content/・dist/・scripts/build.py が変更されていないことを最後に確認する
- 認証はテスト専用のダミートークンで検証する
"""
import hashlib
import http.client
import json
import shutil
import sqlite3
import subprocess
import sys
import time
import unittest
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import _common as C  # noqa: E402
import export_from_d1  # noqa: E402
import import_to_d1  # noqa: E402

DUMMY_TOKEN = "shn_admin_" + "TEST_ONLY_DUMMY_TOKEN_" + "0" * 21
DUMMY_HASH = hashlib.sha256(DUMMY_TOKEN.encode()).hexdigest()
TEST_BASE = C.LOCAL_BASE / "tests"
NODE = shutil.which("node") or r"C:\Program Files\nodejs\node.exe"
# テスト専用の固定データ（実際の content/ に記事・画像が増えても期待値が変わらないようにする）
FIXTURE = Path(__file__).resolve().parent / "fixtures" / "site-v1"


def tree_hash(paths):
    h = hashlib.sha256()
    for base in paths:
        files = [base] if base.is_file() else sorted(p for p in base.rglob("*") if p.is_file())
        for f in files:
            h.update(str(f.relative_to(C.ROOT)).encode())
            h.update(f.read_bytes())
    return h.hexdigest()


PROTECTED = [C.ROOT / "content", C.ROOT / "dist", C.ROOT / "scripts" / "build.py", C.ROOT / "assets"]
BEFORE = tree_hash(PROTECTED)


class Base(unittest.TestCase):
    def setUp(self):
        self.dir = TEST_BASE / uuid.uuid4().hex[:10]
        self.croot = self.dir / "site"           # 固定データのコピー（読み取り元の差し替え用）
        (self.croot / "assets").mkdir(parents=True)
        shutil.copytree(FIXTURE / "content", self.croot / "content")
        shutil.copytree(FIXTURE / "assets" / "img", self.croot / "assets" / "img")
        self.db = self.dir / "db" / "admin.sqlite"

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def do_import(self, *extra):
        return import_to_d1.main(["--db", str(self.db), "--content-root", str(self.croot), *extra])

    def do_export(self, name="out"):
        out = self.dir / name
        code = export_from_d1.main(["--db", str(self.db), "--content-root", str(self.croot), "--out-dir", str(out)])
        return code, out

    def sql(self, q, args=()):
        conn = sqlite3.connect(self.db, isolation_level=None)
        try:
            return conn.execute(q, args).fetchall()
        finally:
            conn.close()

    def report(self, out):
        return (out / "report.md").read_text(encoding="utf-8")


class ImportTests(Base):
    def test_default_import_excludes_samples(self):
        self.assertEqual(self.do_import(), 0)
        rows = self.sql("SELECT slug, status, is_sample FROM posts")
        self.assertEqual(rows, [("shienorica-blog-start", "published", 0)])
        self.assertEqual(self.sql("SELECT COUNT(*) FROM categories")[0][0], 6)
        self.assertIn(("assets/img/shienorica-blog-start.svg",), self.sql("SELECT path FROM media_files"))
        self.assertEqual(self.sql("SELECT tag FROM post_tags")[0][0], "お知らせ")

    def test_with_samples_are_draft_and_unpublishable(self):
        self.assertEqual(self.do_import("--with-samples"), 0)
        samples = self.sql("SELECT status FROM posts WHERE is_sample = 1")
        self.assertEqual(len(samples), 6)
        self.assertTrue(all(s[0] == "draft" for s in samples))
        with self.assertRaises(sqlite3.IntegrityError):
            self.sql("UPDATE posts SET status = 'published' WHERE is_sample = 1")

    def test_refuses_when_db_not_empty(self):
        self.assertEqual(self.do_import(), 0)
        self.assertEqual(self.do_import(), 1)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM posts")[0][0], 1)

    def test_refuses_invalid_content(self):
        pj = self.croot / "content" / "posts.json"
        posts = json.loads(pj.read_text(encoding="utf-8"))
        posts[0]["category"] = "unknown"
        pj.write_text(json.dumps(posts, ensure_ascii=False), encoding="utf-8")
        self.assertEqual(self.do_import(), 1)
        self.assertFalse(self.db.exists() and self.sql("SELECT name FROM sqlite_master WHERE name='posts'") and self.sql("SELECT COUNT(*) FROM posts")[0][0])

    def test_db_must_be_in_localappdata(self):
        with self.assertRaises(SystemExit):
            import_to_d1.main(["--db", str(C.ROOT / "admin" / "x.sqlite"), "--content-root", str(self.croot)])


class ExportTests(Base):
    def setUp(self):
        super().setUp()
        self.assertEqual(self.do_import("--with-samples"), 0)

    def test_roundtrip_identical_and_samples_preserved(self):
        code, out = self.do_export()
        self.assertEqual(code, 0)
        self.assertIn("| shienorica-blog-start | 同一 |", self.report(out))
        exported = json.loads((out / "content" / "posts.json").read_text(encoding="utf-8"))
        original = json.loads((self.croot / "content" / "posts.json").read_text(encoding="utf-8"))
        self.assertEqual([p for p in exported if p.get("isSample")], [p for p in original if p.get("isSample")])
        real = [p for p in exported if not p.get("isSample")]
        self.assertEqual(real, [p for p in original if not p.get("isSample")])
        self.assertEqual((out / "content" / "posts" / "shienorica-blog-start.md").read_text(encoding="utf-8"),
                         (self.croot / "content" / "posts" / "shienorica-blog-start.md").read_text(encoding="utf-8"))

    def test_d1_change_detected(self):
        self.sql("UPDATE posts SET title = 'D1で変更' WHERE slug = 'shienorica-blog-start'")
        code, out = self.do_export()
        self.assertEqual(code, 0)
        self.assertIn("| shienorica-blog-start | D1で変更 |", self.report(out))

    def test_file_change_detected(self):
        md = self.croot / "content" / "posts" / "shienorica-blog-start.md"
        md.write_text(md.read_text(encoding="utf-8") + "\n追記\n", encoding="utf-8")
        code, out = self.do_export()
        self.assertEqual(code, 0)
        self.assertIn("ファイルで変更（D1が古い）", self.report(out))

    def test_conflict_detected_and_not_merged(self):
        self.sql("UPDATE posts SET title = 'D1で変更' WHERE slug = 'shienorica-blog-start'")
        md = self.croot / "content" / "posts" / "shienorica-blog-start.md"
        md.write_text(md.read_text(encoding="utf-8") + "\n追記\n", encoding="utf-8")
        code, out = self.do_export()
        self.assertEqual(code, 2)
        self.assertIn("| shienorica-blog-start | 衝突 |", self.report(out))

    def test_private_written_as_draft_with_note(self):
        self.sql("UPDATE posts SET status = 'private' WHERE slug = 'shienorica-blog-start'")
        code, out = self.do_export()
        self.assertEqual(code, 0)
        exported = json.loads((out / "content" / "posts.json").read_text(encoding="utf-8"))
        self.assertEqual([p["status"] for p in exported if p["slug"] == "shienorica-blog-start"], ["draft"])
        self.assertIn("非公開", self.report(out))

    def test_new_and_trashed_posts(self):
        self.sql("""INSERT INTO posts (slug,title,category,excerpt,cover,body_md,status,is_sample,date,updated,version,edit_token,created_at,updated_at)
                    VALUES ('d1-new','新規','photo','','assets/img/shienorica-blog-start.svg','本文\n','draft',0,'2026-11-22','2026-11-22',1,'',0,0)""")
        self.sql("UPDATE posts SET deleted_at = 1 WHERE slug = 'shienorica-blog-start'")
        code, out = self.do_export()
        self.assertEqual(code, 0)
        rep = self.report(out)
        self.assertIn("| d1-new | D1で新規作成 |", rep)
        self.assertIn("| shienorica-blog-start | D1でゴミ箱 |", rep)

    def test_draft_without_cover_is_reported_not_exported(self):
        self.sql("""INSERT INTO posts (slug,title,category,excerpt,cover,body_md,status,is_sample,date,updated,version,edit_token,created_at,updated_at)
                    VALUES ('no-cover-draft','画像なし下書き','photo','','','本文\n','draft',0,'2026-11-22','2026-11-22',1,'',0,0)""")
        code, out = self.do_export()
        self.assertEqual(code, 0)
        exported = json.loads((out / "content" / "posts.json").read_text(encoding="utf-8"))
        self.assertNotIn("no-cover-draft", [p["slug"] for p in exported])
        self.assertFalse((out / "content" / "posts" / "no-cover-draft.md").exists())
        self.assertIn("アイキャッチ画像が未設定の下書き", self.report(out))

    def _set_file_ads(self, ads):
        pj = self.croot / "content" / "posts.json"
        posts = json.loads(pj.read_text(encoding="utf-8"))
        for p in posts:
            if p["slug"] == "shienorica-blog-start":
                p["ads"] = ads
        pj.write_text(json.dumps(posts, ensure_ascii=False, indent=2), encoding="utf-8")

    def test_ads_carried_over_from_file(self):
        # D1 に ads_json 列がある場合は、D1 の広告設定を書き出す（ファイル側の設定より優先）
        ads = {"kind": "affiliate", "programs": ["amazon"]}
        self.sql("""UPDATE posts SET ads_json = '{"kind":"affiliate","programs":["amazon"]}',
                    body_md = body_md || '\n[商品](https://amzn.to/abc)\n' WHERE slug = 'shienorica-blog-start'""")
        code, out = self.do_export()
        self.assertEqual(code, 0)
        exported = json.loads((out / "content" / "posts.json").read_text(encoding="utf-8"))
        self.assertEqual([p.get("ads") for p in exported if p["slug"] == "shienorica-blog-start"], [ads])
        self.assertTrue((out / "content" / "ad-programs.json").is_file())
        self.assertNotIn("引き継ぎました", self.report(out))
        self.assertIn("| shienorica-blog-start | D1で変更 |", self.report(out))

    def test_ads_carried_over_from_file_when_old_d1(self):
        # 古い D1（ads_json 列なし）の場合だけ、ファイル側の広告設定を引き継ぐ（使い捨てのテスト用 DB で列を外して確認）
        self.sql("ALTER TABLE posts DROP COLUMN ads_json")
        ads = {"kind": "sponsored", "programs": []}
        self._set_file_ads(ads)
        code, out = self.do_export()
        self.assertEqual(code, 0)
        exported = json.loads((out / "content" / "posts.json").read_text(encoding="utf-8"))
        self.assertEqual([p.get("ads") for p in exported if p["slug"] == "shienorica-blog-start"], [ads])
        self.assertIn("D1 に広告設定の列が無いため", self.report(out))

    def test_affiliate_link_without_ads_is_not_exported(self):
        self.sql("UPDATE posts SET body_md = body_md || '\n[商品](https://amzn.to/abc)\n' WHERE slug = 'shienorica-blog-start'")
        code, out = self.do_export()
        self.assertEqual(code, 1)  # 広告表示の付け忘れは build.py の検証で止まる
        self.assertFalse(out.exists())

    def test_posts_without_ads_unchanged(self):
        code, out = self.do_export()
        self.assertEqual(code, 0)
        exported = json.loads((out / "content" / "posts.json").read_text(encoding="utf-8"))
        self.assertTrue(all("ads" not in p for p in exported))

    def test_invalid_export_is_discarded(self):
        self.sql("UPDATE posts SET cover = 'assets/img/missing.png' WHERE slug = 'shienorica-blog-start'")
        code, out = self.do_export()
        self.assertEqual(code, 1)
        self.assertFalse(out.exists())

    def test_refuses_output_into_content_or_dist(self):
        for bad in (C.ROOT / "content" / "x", C.ROOT / "dist" / "x", C.ROOT / "out"):
            code = export_from_d1.main(["--db", str(self.db), "--content-root", str(self.croot), "--out-dir", str(bad)])
            self.assertEqual(code, 1)
            self.assertFalse(bad.exists())


class BundleCheckTests(unittest.TestCase):
    def test_check_admin_bundle_passes(self):
        r = subprocess.run([sys.executable, str(C.ADMIN / "scripts" / "check_admin_bundle.py")], capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


class HttpServerTests(Base):
    PORT = 8799

    def setUp(self):
        super().setUp()
        self.assertEqual(self.do_import("--with-samples"), 0)
        self.log = open(self.dir / "server.log", "w", encoding="utf-8")
        self.proc = subprocess.Popen(
            [NODE, str(C.ADMIN / "dev" / "server.mjs"), "--port", str(self.PORT), "--state", str(self.db),
             "--ignore-dev-vars", "--var", f"ADMIN_TOKEN_HASH={DUMMY_HASH}", "--origin", f"http://127.0.0.1:{self.PORT}"],
            stdout=self.log, stderr=subprocess.STDOUT)
        deadline = time.monotonic() + 30
        while True:
            if self.proc.poll() is not None:
                self.stop_server()
                self.fail("ローカルサーバーが起動できませんでした: " + (self.dir / "server.log").read_text(encoding="utf-8")[-500:])
            try:
                if self.get("/api/session", timeout=2)[0] == 200:
                    break
            except OSError:
                pass
            if time.monotonic() > deadline:
                self.stop_server()
                self.fail("ローカルサーバーの起動待ちがタイムアウトしました")
            time.sleep(0.2)

    def stop_server(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(timeout=10)
        self.log.close()

    def tearDown(self):
        self.stop_server()
        super().tearDown()

    def request(self, method, path, body=None, headers=None, timeout=10):
        conn = http.client.HTTPConnection("127.0.0.1", self.PORT, timeout=timeout)
        conn.request(method, path, body=body, headers=headers or {})
        r = conn.getresponse()
        data = r.read()
        hdrs = {k.lower(): v for k, v in r.getheaders()}
        conn.close()
        return r.status, data, hdrs

    def get(self, path, headers=None, timeout=10):
        return self.request("GET", path, headers=headers, timeout=timeout)

    def test_static_headers_and_no_secret_files(self):
        st, body, h = self.get("/")
        self.assertEqual(st, 200)
        self.assertIn("default-src 'self'", h.get("content-security-policy", ""))
        self.assertEqual(h.get("x-frame-options"), "DENY")
        self.assertIn("noindex", h.get("x-robots-tag", ""))
        self.assertEqual(self.get("/admin.js")[0], 200)
        for p in ("/_headers", "/../wrangler.toml", "/%2e%2e/wrangler.toml", "/../.dev.vars", "/../lib/auth.js"):
            self.assertEqual(self.get(p)[0], 404, p)

    def test_login_flow_over_http(self):
        origin = f"http://127.0.0.1:{self.PORT}"
        st, body, h = self.request("POST", "/api/login", json.dumps({"token": DUMMY_TOKEN}),
                                   {"Origin": origin, "Content-Type": "application/json"})
        self.assertEqual(st, 200)
        cookie = h["set-cookie"].split(";")[0]
        for attr in ("HttpOnly", "Secure", "SameSite=Strict", "Path=/"):
            self.assertIn(attr, h["set-cookie"])
        csrf = json.loads(body)["csrfToken"]
        st, body, _ = self.get("/api/posts", {"Cookie": cookie})
        self.assertEqual(st, 200)
        self.assertEqual(len(json.loads(body)["posts"]), 7)
        st, _, _ = self.request("POST", "/api/posts/sample-morning-light-photo/status",
                                json.dumps({"status": "published", "version": 1}),
                                {"Origin": origin, "Content-Type": "application/json", "Cookie": cookie, "X-CSRF-Token": csrf})
        self.assertEqual(st, 422)
        # 要約・本文の保存→取得（HTTP 経由・画像なしの下書き）
        auth = {"Origin": origin, "Content-Type": "application/json", "Cookie": cookie, "X-CSRF-Token": csrf}
        body_md = "# 見出し\n\n本文です。\n"
        st, data, _ = self.request("POST", "/api/posts", json.dumps({
            "slug": "test-article-001", "title": "テスト", "category": "photo", "date": "2026-11-22",
            "cover": "", "excerpt": "要約です", "body": body_md, "status": "draft"}), auth)
        self.assertEqual(st, 201, data)
        st, data, _ = self.get("/api/posts/test-article-001", {"Cookie": cookie})
        post = json.loads(data)["post"]
        self.assertEqual((post["excerpt"], post["body"]), ("要約です", body_md))
        # クライアントが CF-Connecting-IP を偽っても、サーバーは接続元で上書きする
        for _ in range(5):
            self.request("POST", "/api/login", json.dumps({"token": "nope"}),
                         {"Origin": origin, "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.1"})
        st, _, _ = self.request("POST", "/api/login", json.dumps({"token": DUMMY_TOKEN}),
                                {"Origin": origin, "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.99"})
        self.assertEqual(st, 429, "IP を偽っても試行制限は回避できない")


class ZZ_ProtectedFilesUnchanged(unittest.TestCase):
    def test_public_files_unchanged(self):
        self.assertEqual(tree_hash(PROTECTED), BEFORE, "content/・dist/・assets/・build.py が変更されています")


if __name__ == "__main__":
    TEST_BASE.mkdir(parents=True, exist_ok=True)
    try:
        unittest.main(verbosity=2)
    finally:
        shutil.rmtree(TEST_BASE, ignore_errors=True)

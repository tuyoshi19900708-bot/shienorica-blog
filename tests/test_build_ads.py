"""
build.py の広告・PR表示（ads）の検証・書き出しの自動テスト（外部通信なし）

    python tests/test_build_ads.py

- content/ と assets/img を一時フォルダーにコピーし、build.py の ROOT を差し替えて実行する
- 実際の content/・dist/ は変更しない（最後に変更が無いことを確認する）
"""
import contextlib
import hashlib
import importlib.util
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path

REAL_ROOT = Path(__file__).resolve().parent.parent


def load_build():
    spec = importlib.util.spec_from_file_location("shienorica_build_test", REAL_ROOT / "scripts" / "build.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def tree_hash(*paths):
    h = hashlib.sha256()
    for base in paths:
        for f in sorted(p for p in base.rglob("*") if p.is_file()):
            h.update(str(f.relative_to(REAL_ROOT)).encode())
            h.update(f.read_bytes())
    return h.hexdigest()


BEFORE = tree_hash(REAL_ROOT / "content", REAL_ROOT / "dist")
SLUG = "shienorica-blog-start"


class BuildAdsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="shn-ads-"))
        shutil.copytree(REAL_ROOT / "content", self.tmp / "content")
        shutil.copytree(REAL_ROOT / "assets", self.tmp / "assets")
        (self.tmp / "scripts").mkdir()
        for f in REAL_ROOT.glob("*.html"):
            shutil.copy2(f, self.tmp / f.name)
        for f in ("_headers", "_worker.js", "_routes.json"):
            shutil.copy2(REAL_ROOT / f, self.tmp / f)
        self.b = load_build()
        self.b.ROOT = self.tmp
        self.b.DIST = self.tmp / "dist"
        self.b.TMP = self.tmp / "dist.__building__"
        self.b.MANIFEST = self.tmp / "scripts" / ".last-dist-manifest.json"
        self.b.IMG_DIR = (self.tmp / "assets" / "img").resolve()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ---- 補助 ----
    def posts(self):
        return json.loads((self.tmp / "content" / "posts.json").read_text(encoding="utf-8"))

    def set_post(self, **fields):
        posts = self.posts()
        for p in posts:
            if p["slug"] == SLUG:
                for k, v in fields.items():
                    if v is None:
                        p.pop(k, None)
                    else:
                        p[k] = v
        (self.tmp / "content" / "posts.json").write_text(json.dumps(posts, ensure_ascii=False, indent=2), encoding="utf-8")

    def append_body(self, text):
        md = self.tmp / "content" / "posts" / f"{SLUG}.md"
        md.write_text(md.read_text(encoding="utf-8") + "\n" + text + "\n", encoding="utf-8")

    def cats(self):
        return json.loads((self.tmp / "content" / "categories.json").read_text(encoding="utf-8"))

    def load(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.b.load_posts(self.cats())
        return err.getvalue()

    def build(self):
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.b.build()
        return json.loads((self.tmp / "dist" / "content" / "posts.json").read_text(encoding="utf-8"))

    # ---- 既存の記事を壊さない ----
    def test_current_posts_build_without_ads(self):
        out = self.build()
        # 公開記事の件数は増えていくため固定しない：posts.json の公開記事と書き出し結果が1対1で対応することを確認する
        published = [p for p in self.posts() if p["status"] == "published"]
        self.assertEqual(sorted(p["slug"] for p in out), sorted(p["slug"] for p in published))
        self.assertIn(SLUG, [p["slug"] for p in out])
        by_slug = {p["slug"]: p for p in out}
        for original in published:
            if original.get("ads") is None:
                self.assertNotIn("ads", by_slug[original["slug"]])
                self.assertEqual(by_slug[original["slug"]], original)  # 広告のない記事の書き出し内容は従来と同じ

    def test_ad_programs_file_not_published(self):
        self.build()
        self.assertFalse((self.tmp / "dist" / "content" / "ad-programs.json").exists())

    # ---- 付け忘れ防止 ----
    def test_affiliate_link_without_ads_stops_build(self):
        self.append_body("[商品](https://www.amazon.co.jp/dp/B000000000?tag=shienorica-22)")
        with self.assertRaisesRegex(self.b.BuildError, "アフィリエイトリンク（amazon）"):
            self.load()

    def test_short_link_without_ads_stops_build(self):
        self.append_body("- [商品](https://amzn.to/abc)")
        with self.assertRaises(self.b.BuildError):
            self.load()

    def test_normal_amazon_link_and_code_are_not_affiliate(self):
        self.append_body("[普通のリンク](https://www.amazon.co.jp/dp/B000000000)\n\n"
                         "`[x](https://amzn.to/a)`\n\n```\n[y](https://amzn.to/b)\n```")
        self.load()  # 例外にならない

    def test_draft_with_affiliate_link_is_not_blocked(self):
        self.append_body("[商品](https://amzn.to/abc)")
        self.set_post(status="draft")
        self.load()

    # ---- 正しい設定 ----
    def test_affiliate_with_ads_builds_and_enriches(self):
        self.append_body("[商品](https://amzn.to/abc)")
        self.set_post(ads={"kind": "affiliate", "programs": ["amazon"]})
        out = self.build()
        ads = out[0]["ads"]
        self.assertEqual(ads["kind"], "affiliate")
        self.assertEqual(ads["programs"], ["amazon"])
        self.assertEqual(ads["programNames"], ["Amazonアソシエイト"])
        self.assertTrue(ads["linkPatterns"])

    def test_ads_without_link_warns_but_builds(self):
        self.set_post(ads={"kind": "affiliate", "programs": ["amazon"]})
        self.assertIn("見つかりません", self.load())

    def test_sponsored_without_programs(self):
        self.set_post(ads={"kind": "sponsored", "programs": []})
        out = self.build()
        self.assertEqual(out[0]["ads"]["kind"], "sponsored")
        self.assertEqual(out[0]["ads"]["programNames"], [])

    def test_new_program_can_be_added_by_registry_only(self):
        reg = json.loads((self.tmp / "content" / "ad-programs.json").read_text(encoding="utf-8"))
        reg["programs"]["rakuten"] = {"name": "楽天アフィリエイト", "linkPatterns": [r"^https?://hb\.afl\.rakuten\.co\.jp/"]}
        (self.tmp / "content" / "ad-programs.json").write_text(json.dumps(reg, ensure_ascii=False), encoding="utf-8")
        self.append_body("[楽天](https://hb.afl.rakuten.co.jp/ichiba/xxx)")
        with self.assertRaisesRegex(self.b.BuildError, "rakuten"):
            self.load()
        self.set_post(ads={"kind": "affiliate", "programs": ["rakuten"]})
        self.assertEqual(self.build()[0]["ads"]["programNames"], ["楽天アフィリエイト"])

    # ---- 形式の誤り ----
    def test_invalid_ads_rejected(self):
        bad = [
            "affiliate",
            {"kind": "banner", "programs": ["amazon"]},
            {"kind": "affiliate", "programs": []},
            {"kind": "affiliate", "programs": ["unknown"]},
            {"kind": "affiliate", "programs": ["amazon", "amazon"]},
            {"kind": "affiliate", "programs": ["amazon"], "extra": 1},
        ]
        for ads in bad:
            with self.subTest(ads=ads):
                self.set_post(ads=ads)
                with self.assertRaises(self.b.BuildError):
                    self.load()

    def test_invalid_ads_rejected_even_in_draft(self):
        self.set_post(status="draft", ads={"kind": "banner"})
        with self.assertRaises(self.b.BuildError):
            self.load()

    def test_null_ads_is_same_as_none(self):
        self.set_post(ads=None)
        posts = self.posts()
        posts[[p["slug"] for p in posts].index(SLUG)]["ads"] = None
        (self.tmp / "content" / "posts.json").write_text(json.dumps(posts, ensure_ascii=False), encoding="utf-8")
        self.assertNotIn("ads", self.build()[0])

    def test_invalid_registry_rejected(self):
        for reg in ({}, {"programs": {"Amazon": {"name": "a", "linkPatterns": ["x"]}}},
                    {"programs": {"amazon": {"name": "a", "linkPatterns": []}}},
                    {"programs": {"amazon": {"name": "a", "linkPatterns": ["("]}}}):
            with self.subTest(reg=reg):
                (self.tmp / "content" / "ad-programs.json").write_text(json.dumps(reg), encoding="utf-8")
                with self.assertRaises(self.b.BuildError):
                    self.load()

    def test_missing_registry_means_no_programs(self):
        (self.tmp / "content" / "ad-programs.json").unlink()
        self.load()  # 広告記事が無ければ問題なし
        self.set_post(ads={"kind": "affiliate", "programs": ["amazon"]})
        with self.assertRaises(self.b.BuildError):
            self.load()


class RealContentUnchanged(unittest.TestCase):
    def test_zz_real_content_and_dist_unchanged(self):
        self.assertEqual(tree_hash(REAL_ROOT / "content", REAL_ROOT / "dist"), BEFORE)


if __name__ == "__main__":
    unittest.main(verbosity=2)

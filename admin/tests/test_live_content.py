"""
実際の記事データ（content/・assets/img）の健全性チェック（読み取りのみ・件数に依存しない）

    python admin/tests/test_live_content.py

記事や画像が増えても成り立つように、件数ではなく「ルール」で確認する。
- build.py と同じ検証に合格する（下書きを含む）
- すべての記事のアイキャッチ・本文画像が実在し、画像取り込みの安全検査に合格する
- 架空のサンプル記事は公開されていない
- 本文ファイルと posts.json が1対1で対応している
- 公開記事に【要確認】（未記入の確認事項）が残っていない
- 記事に内部 IP・ローカルパス・秘密情報らしい記述がない
実際のファイルは変更しない（最後に変更が無いことを確認する）。
"""
import hashlib
import json
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import _common as C  # noqa: E402
import media_scan  # noqa: E402

CONTENT = C.ROOT / "content"
SECRET_RE = re.compile(
    r"\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b"          # IP アドレス
    r"|[A-Za-z]:\\[^\s]|\\\\[A-Za-z0-9]"               # ローカル・ネットワークのパス
    r"|\.dev\.vars|LOCALAPPDATA|shn_admin_"
    r"|script\.google\.com/macros/s/|0x4AAAA[A-Za-z0-9_-]{10,}"
    r"|\b[0-9a-f]{64}\b|-----BEGIN|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}", re.I)


def tree_hash(*paths):
    h = hashlib.sha256()
    for base in paths:
        for f in sorted(p for p in base.rglob("*") if p.is_file()):
            h.update(str(f.relative_to(C.ROOT)).encode())
            h.update(f.read_bytes())
    return h.hexdigest()


BEFORE = tree_hash(CONTENT, C.ROOT / "assets" / "img")


def posts():
    return json.loads((CONTENT / "posts.json").read_text(encoding="utf-8"))


def body(p):
    return (C.ROOT / p["body"]).read_text(encoding="utf-8")


class LiveContentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.build = C.load_build_module()   # ROOT は実際のプロジェクト（読み取りのみ）
        cls.cats = json.loads((CONTENT / "categories.json").read_text(encoding="utf-8"))

    def test_build_validation_passes(self):
        all_posts, published = self.build.load_posts(self.cats)
        self.assertGreaterEqual(len(all_posts), 1)
        for p in published:
            self.build.check_post_ads(p, body(p), self.build.load_ad_programs(), p["slug"])

    def test_images_exist_and_are_safe_candidates(self):
        candidates = set(media_scan.scan(C.ROOT / "assets" / "img").candidates)
        for p in posts():
            refs = [p["cover"]] + self.build.MD_IMAGE_RE.findall(body(p))
            for ref in refs:
                if re.match(r"^https?://", ref, re.I):
                    continue
                with self.subTest(slug=p["slug"], image=ref):
                    self.build.local_image(ref, p["slug"])          # 実在・場所・形式（build.py と同じ）
                    if not p.get("isSample"):
                        self.assertIn(ref, candidates, "正式記事の画像は、管理画面の画像取り込みの安全検査に合格すること")

    def test_samples_are_never_published(self):
        for p in posts():
            if p.get("isSample"):
                self.assertEqual(p["status"], "draft", p["slug"])

    def test_bodies_match_posts_json(self):
        listed = {p["body"] for p in posts()}
        files = {f"content/posts/{f.name}" for f in (CONTENT / "posts").glob("*.md")}
        self.assertEqual(files - listed, set(), "posts.json に載っていない本文ファイルがある")
        self.assertEqual(listed - files, set(), "本文ファイルが無い記事がある")
        slugs = [p["slug"] for p in posts()]
        self.assertEqual(len(slugs), len(set(slugs)), "slug が重複している")

    def test_published_posts_have_no_open_questions(self):
        for p in posts():
            if p["status"] == "published":
                self.assertNotIn("【要確認】", body(p) + p["title"] + p.get("excerpt", ""), p["slug"])

    def test_no_secret_like_values(self):
        for p in posts():
            text = body(p) + p["title"] + p.get("excerpt", "")
            with self.subTest(slug=p["slug"]):
                self.assertEqual(SECRET_RE.findall(text), [], "内部 IP・ローカルパス・秘密情報らしい記述がある")

    def test_zz_real_content_unchanged(self):
        self.assertEqual(tree_hash(CONTENT, C.ROOT / "assets" / "img"), BEFORE)


if __name__ == "__main__":
    unittest.main(verbosity=2)

"""
サイトプレビュー用ファイルの回帰テスト（読み取りのみ。admin/public も公開サイトも変更しない）

    python admin/tests/test_preview_assets.py

- 骨組み（shells.js）に埋め込んだ CSS・表示処理が、公開サイトのファイルと完全に一致すること
- iframe 内 CSP・管理画面 CSP のハッシュが、埋め込んだ内容と一致すること（それ以外は実行できない）
- iframe から外部・管理画面へ接続できる設定になっていないこと（画像は data: のみ）
- 骨組みに記事データが含まれないこと、同期スクリプトの安全装置
"""
import base64
import hashlib
import json
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import _common as C  # noqa: E402
import media_scan  # noqa: E402
import sync_preview_assets as S  # noqa: E402

PUBLIC = C.ADMIN / "public"
PREVIEW = PUBLIC / "preview"


def h(text: str) -> str:
    return "'sha256-" + base64.b64encode(hashlib.sha256(text.encode("utf-8")).digest()).decode() + "'"


def shells() -> dict:
    s = (PREVIEW / "shells.js").read_text(encoding="utf-8")
    return json.loads(s[s.index("=") + 1:].strip().rstrip(";"))


def inline(html: str, tag: str):
    return re.findall(rf"<{tag}(?: data-nonce=\"\{{\{{NONCE\}}\}}\")?>(.*?)</{tag}>", html, re.S)


class PreviewAssetTests(unittest.TestCase):
    def test_sync_check_passes(self):
        self.assertEqual(S.main(["--check"]), 0, "サイトプレビュー用ファイルが公開サイトと一致していない（sync_preview_assets.py を実行）")

    def test_inline_code_is_exactly_the_public_site_code(self):
        read = lambda p: p.read_text(encoding="utf-8")
        public_js = [read(C.ROOT / "assets/js/markdown.js"), read(PREVIEW / "preview-frame.js"),
                     read(C.ROOT / "assets/js/site.js"), read(C.ROOT / "assets/js/pages.js")]
        public_css = [read(C.ROOT / "assets/css/style.css"), read(PREVIEW / "preview-frame.css")]
        for name, html in shells().items():
            with self.subTest(shell=name):
                self.assertEqual(inline(html, "script"), public_js, "埋め込みスクリプトが公開サイトと違う")
                self.assertEqual(inline(html, "style"), public_css, "埋め込み CSS が公開サイトと違う")
                self.assertNotIn("data.js", "".join(inline(html, "script")[:1]))

    def test_csp_hashes_match_inline_code(self):
        for name, html in shells().items():
            with self.subTest(shell=name):
                csp = re.search(r'<meta http-equiv="Content-Security-Policy" content="([^"]+)">', html).group(1)
                self.assertLess(html.index("Content-Security-Policy"), html.index("<script"), "CSP はスクリプトより前")
                script_src = re.search(r"script-src ([^;]+);", csp).group(1).split()
                style_src = re.search(r"style-src ([^;]+);", csp).group(1).split()
                self.assertEqual(script_src, [h(s) for s in inline(html, "script")], "iframe の script-src はハッシュのみ")
                self.assertEqual(style_src, [h(s) for s in inline(html, "style")], "iframe の style-src はハッシュのみ")
                for directive in ("default-src 'none'", "img-src data:;", "connect-src 'none'", "form-action 'none'",
                                  "base-uri 'none'", "frame-src 'none'", "object-src 'none'"):
                    self.assertIn(directive, csp)
                self.assertNotRegex(csp, r"https?:|'self'|unsafe-|\*", "iframe から読み込める場所・危険な許可がない")
                self.assertIn('<meta name="referrer" content="no-referrer">', html)
                # 埋め込みスクリプト・スタイルの中身（JS の文字列など）を除いた、骨組みのマークアップだけを調べる
                markup = re.sub(r"<(script|style)\b[^>]*>.*?</\1>", "", html, flags=re.S)
                self.assertNotRegex(markup, r"<script|<link |<img |<iframe|<form|\son[a-z]+\s*=",
                                    "外部ファイル・画像・フレーム・フォーム・イベント属性を含まない")

    def test_admin_csp_only_adds_preview_hashes(self):
        line = re.search(r"Content-Security-Policy:\s*(.+)", (PUBLIC / "_headers").read_text(encoding="utf-8")).group(1)
        any_shell = next(iter(shells().values()))
        expected = S.admin_csp([h(s) for s in inline(any_shell, "style")], [h(s) for s in inline(any_shell, "script")])
        self.assertEqual(line.strip(), expected)
        for directive in ("default-src 'self'", "img-src 'self' data:", "connect-src 'self'", "frame-ancestors 'none'",
                          "object-src 'none'", "base-uri 'none'"):
            self.assertIn(directive, line)
        self.assertNotIn("unsafe-", line)
        headers = (PUBLIC / "_headers").read_text(encoding="utf-8")
        self.assertIn("X-Frame-Options: DENY", headers)

    def test_shells_contain_no_article_data(self):
        posts = json.loads((C.ROOT / "content" / "posts.json").read_text(encoding="utf-8"))
        for name, html in shells().items():
            with self.subTest(shell=name):
                for p in posts:
                    self.assertNotIn(p["title"], html, "骨組みに記事データが含まれている")
                self.assertIn('data-nonce="{{NONCE}}"', html)
        self.assertIn('data-page="post"', shells()["post"])
        self.assertIn('data-page="home"', shells()["card"])

    def test_preview_images_are_safe_candidates_only(self):
        want = {p.replace("assets/img/", "") for p in media_scan.scan(C.ROOT / "assets" / "img").candidates}
        img_dir = PREVIEW / "site" / "assets" / "img"
        have = {f.relative_to(img_dir).as_posix() for f in img_dir.rglob("*") if f.is_file()}
        self.assertEqual(have, want)
        self.assertFalse(any(n.startswith("sample-") or n.startswith("favicon") for n in have))
        others = [f for f in (PREVIEW / "site").rglob("*") if f.is_file() and img_dir not in f.parents]
        self.assertEqual(others, [], "プレビュー用の site/ には画像以外を置かない")

    def test_build_shell_rejects_unexpected_markup(self):
        for body in ('<body><div onclick="x()"></div></body>', "<body><iframe src='x'></iframe></body>",
                     '<body><a href="javascript:alert(1)">x</a></body>', '<body onload="x()"></body>',
                     "<body><style>x{}</style></body>"):
            with self.subTest(body=body):
                with self.assertRaises(SystemExit):
                    S.build_shell(body)

    def test_frame_script_has_no_network_or_storage_access(self):
        code = re.sub(r"/\*.*?\*/", "", (PREVIEW / "preview-frame.js").read_text(encoding="utf-8"), flags=re.S)
        for bad in ("fetch(", "XMLHttpRequest", "localStorage", "sessionStorage", "document.cookie", "indexedDB",
                    "sendBeacon", "eval(", "new Function", "WebSocket", "importScripts"):
            self.assertNotIn(bad, code, bad)


if __name__ == "__main__":
    unittest.main(verbosity=2)

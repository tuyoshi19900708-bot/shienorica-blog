"""
画像取り込み（media_scan.py / import_media_wrangler.py）の回帰テスト

    python admin/tests/test_media_import.py

- 書き込みを伴うテストは、%LOCALAPPDATA%\\shienorica-admin-dev\\tests-media\\<乱数> に作る
  使い捨ての Wrangler ローカル D1 だけで行い、終了時に削除する
- 実際に使っている Wrangler ローカル D1 は読み取り専用で「変化していないこと」だけを確認する
- assets/img・content・dist・build.py が変更されていないことも確認する
- Wrangler 実行時は外部への通信が届かない設定にする（import_media_wrangler.safe_env）
"""
import hashlib
import io
import os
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
import import_media_wrangler as IM  # noqa: E402
import media_scan as MS  # noqa: E402

ISO_BASE = C.LOCAL_BASE / "tests-media"
REAL_PERSIST = IM.DEFAULT_PERSIST
WRANGLER_JS = C.ROOT / "node_modules" / "wrangler" / "bin" / "wrangler.js"
NODE = shutil.which("node") or r"C:\Program Files\nodejs\node.exe"
SAFE_SVG = (C.ROOT / "assets" / "img" / "shienorica-blog-start.svg").read_bytes()


def tree_hash(paths):
    h = hashlib.sha256()
    for base in paths:
        files = [base] if base.is_file() else sorted(p for p in base.rglob("*") if p.is_file())
        for f in files:
            h.update(str(f.relative_to(C.ROOT)).encode())
            h.update(f.read_bytes())
    return h.hexdigest()


def real_d1_snapshot():
    """実際の Wrangler ローカル D1 の画像一覧と操作履歴の件数（読み取り専用）。無ければ None"""
    try:
        f = IM.find_d1_file(REAL_PERSIST)
    except IM.ImportError_:
        return None
    con = sqlite3.connect("file:" + f.as_posix() + "?mode=ro", uri=True)
    try:
        return (tuple(r[0] for r in con.execute("SELECT path FROM media_files ORDER BY path")),
                con.execute("SELECT COUNT(*) FROM audit_log WHERE action='media_import'").fetchone()[0])
    finally:
        con.close()


PROTECTED = [C.ROOT / "assets", C.ROOT / "content", C.ROOT / "dist", C.ROOT / "scripts" / "build.py"]
BEFORE_FILES = tree_hash(PROTECTED)
BEFORE_REAL_D1 = real_d1_snapshot()

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
JPG = b"\xff\xd8\xff\xe0" + b"\x00" * 32
GIF = b"GIF89a" + b"\x00" * 32
WEBP = b"RIFF\x24\x00\x00\x00WEBPVP8 " + b"\x00" * 32
AVIF = b"\x00\x00\x00\x1cftypavif" + b"\x00" * 32


def svg(inner: str, root_attrs: str = 'viewBox="0 0 10 10"') -> bytes:
    return f'<svg xmlns="http://www.w3.org/2000/svg" {root_attrs}>{inner}</svg>'.encode()


def run(fn, *args):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = fn(*args)
    return code, out.getvalue(), err.getvalue()


# ===================================================================== 検査ルール（ファイル不要）
class RuleTests(unittest.TestCase):
    def check(self, *entries):
        return MS.check_entries(list(entries))

    def reasons(self, result):
        return {e.path: e.reason for e in result.excluded}

    def test_extension_set_matches_build_py(self):
        build = C.load_build_module()
        self.assertEqual(MS.ALLOWED_EXT, set(build.IMG_EXT))

    def test_valid_raster_and_svg_are_candidates(self):
        r = self.check(
            MS.Entry("assets/img/a.png", size=len(PNG), data=PNG[:16]),
            MS.Entry("assets/img/b.jpg", size=len(JPG), data=JPG[:16]),
            MS.Entry("assets/img/c.jpeg", size=len(JPG), data=JPG[:16]),
            MS.Entry("assets/img/d.gif", size=len(GIF), data=GIF[:16]),
            MS.Entry("assets/img/e.webp", size=len(WEBP), data=WEBP[:16]),
            MS.Entry("assets/img/f.avif", size=len(AVIF), data=AVIF[:16]),
            MS.Entry("assets/img/2026/trip_01-a.svg", size=len(SAFE_SVG), data=SAFE_SVG),
        )
        self.assertEqual(len(r.candidates), 7, r.excluded)
        self.assertEqual(r.excluded, ())

    def test_sample_and_favicon_are_excluded(self):
        r = self.check(MS.Entry("assets/img/sample-photo.svg", size=1, data=SAFE_SVG),
                       MS.Entry("assets/img/Sample-X.png", size=40, data=PNG[:16]),
                       MS.Entry("assets/img/favicon.svg", size=1, data=SAFE_SVG),
                       MS.Entry("assets/img/sub/favicon.png", size=40, data=PNG[:16]))
        self.assertEqual(r.candidates, ())
        self.assertEqual(set(self.reasons(r).values()), {"sample", "favicon"})

    def test_bad_paths_are_excluded(self):
        bad = ["assets/img/with space.png", "assets/img/.hidden.png", "assets/img/../x.png", "assets/img/日本語.png",
               "assets/img/a;b.png", "assets/img/a'b.png", "assets/img/sub/.git/x.png", "assets/img/-ok/../../x.png",
               "assets/imgx/a.png", "assets/img/a\\b.png", "assets/img//a.png"]
        r = self.check(*[MS.Entry(p, size=40, data=PNG[:16]) for p in bad])
        self.assertEqual(r.candidates, ())
        self.assertEqual(set(self.reasons(r).values()), {"path"})

    def test_extension_size_empty_magic(self):
        r = self.check(
            MS.Entry("assets/img/a.bmp", size=40, data=b"BM" + b"\x00" * 14),
            MS.Entry("assets/img/a.txt", size=4, data=b"text"),
            MS.Entry("assets/img/noext", size=40, data=PNG[:16]),
            MS.Entry("assets/img/empty.png", size=0, data=b""),
            MS.Entry("assets/img/huge.png", size=MS.MAX_BYTES + 1, data=PNG[:16]),
            MS.Entry("assets/img/fake.jpg", size=40, data=PNG[:16]),
            MS.Entry("assets/img/fake.png", size=40, data=b"<html>not png..."),
        )
        reasons = self.reasons(r)
        self.assertEqual(r.candidates, ())
        self.assertEqual(reasons["assets/img/a.bmp"], "ext")
        self.assertEqual(reasons["assets/img/a.txt"], "ext")
        self.assertEqual(reasons["assets/img/noext"], "ext")
        self.assertEqual(reasons["assets/img/empty.png"], "empty")
        self.assertEqual(reasons["assets/img/huge.png"], "size")
        self.assertEqual(reasons["assets/img/fake.jpg"], "magic")
        self.assertEqual(reasons["assets/img/fake.png"], "magic")

    def test_links_and_outside_are_excluded(self):
        r = self.check(MS.Entry("assets/img/link.png", link=True), MS.Entry("assets/img/out.png", outside=True))
        self.assertEqual(r.candidates, ())
        self.assertEqual(self.reasons(r), {"assets/img/link.png": "link", "assets/img/out.png": "outside"})

    def test_case_collisions_are_excluded(self):
        r = self.check(MS.Entry("assets/img/Photo.png", size=40, data=PNG[:16]),
                       MS.Entry("assets/img/photo.png", size=40, data=PNG[:16]),
                       MS.Entry("assets/img/ok.png", size=40, data=PNG[:16]))
        self.assertEqual(r.candidates, ("assets/img/ok.png",))
        self.assertEqual(self.reasons(r), {"assets/img/Photo.png": "case", "assets/img/photo.png": "case"})

    def test_duplicates_are_reported_once(self):
        e = MS.Entry("assets/img/ok.png", size=40, data=PNG[:16])
        self.assertEqual(self.check(e, e).candidates, ("assets/img/ok.png",))

    def test_unsafe_svgs_are_excluded(self):
        unsafe = {
            "script": svg("<script>alert(1)</script>"),
            "onload": svg("", 'viewBox="0 0 1 1" onload="alert(1)"'),
            "onclick": svg('<rect width="1" height="1" onclick="x()"/>'),
            "foreignObject": svg("<foreignObject><div xmlns='http://www.w3.org/1999/xhtml'>x</div></foreignObject>"),
            "image": svg('<image href="https://example.com/a.png"/>'),
            "a": svg('<a href="https://example.com"><rect width="1" height="1"/></a>'),
            "use-external": svg('<use href="https://example.com/x.svg#a"/>'),
            "style-element": svg("<style>rect{fill:red}</style>"),
            "animate": svg('<rect width="1" height="1"><animate attributeName="x" values="0;1" dur="1s"/></rect>'),
            "javascript-href": svg('<linearGradient id="g" href="javascript:alert(1)"/>'),
            "xlink-external": svg('<linearGradient id="g" xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="http://e.com/x"/>'),
            "external-url": svg('<rect width="1" height="1" fill="url(https://example.com/x.svg#g)"/>'),
            "style-import": svg('<rect width="1" height="1" style="@import url(#a)"/>'),
            "data-uri": svg('<rect width="1" height="1" fill="url(data:image/png;base64,AAAA)"/>'),
            "doctype": b'<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>',
            "stylesheet-pi": b'<?xml-stylesheet href="https://e.com/a.css"?><svg xmlns="http://www.w3.org/2000/svg"/>',
            "no-namespace": b"<svg><rect width='1' height='1'/></svg>",
            "not-svg-root": b'<html xmlns="http://www.w3.org/2000/svg"/>',
            "broken": b"<svg xmlns='http://www.w3.org/2000/svg'><rect></svg>",
            "not-utf8": '<svg xmlns="http://www.w3.org/2000/svg"><title>\u3042</title></svg>'.encode("utf-16"),
            "too-big": svg("<g/>" * 300000),
            "other-ns-attr": svg('<rect width="1" height="1" xmlns:ev="http://www.w3.org/2001/xml-events" ev:event="click"/>'),
        }
        entries = [MS.Entry(f"assets/img/{k}.svg", size=len(v), data=v) for k, v in unsafe.items()]
        r = self.check(*entries)
        self.assertEqual(r.candidates, (), f"安全でない SVG が候補になった: {r.candidates}")
        self.assertEqual({e.reason for e in r.excluded}, {"svg"})
        self.assertEqual(len(r.excluded), len(unsafe))

    def test_safe_svg_with_internal_references(self):
        ok = svg('<defs><linearGradient id="g"><stop offset="0" stop-color="#000"/></linearGradient></defs>'
                 '<rect width="1" height="1" fill="url(#g)" style="fill:url(#g)"/><text x="0" y="1">文字</text>')
        self.assertIsNone(MS.check_svg(ok))

    def test_real_assets_img(self):
        # 件数・候補の完全一致は、固定データ（記事の下書き追加前の assets/img のコピー）で確認する
        r = MS.scan(Path(__file__).resolve().parent / "fixtures" / "site-v1" / "assets" / "img")
        self.assertEqual(r.candidates, ("assets/img/shienorica-blog-start.svg",))
        reasons = self.reasons(r)
        self.assertEqual(len(reasons), 7)
        self.assertEqual(reasons["assets/img/favicon.svg"], "favicon")
        self.assertEqual(sorted(p for p, why in reasons.items() if why == "sample"),
                         sorted(f"assets/img/sample-{n}.svg" for n in ("appdev", "diy", "etsy", "gadget", "photo", "travel")))

    def test_real_assets_img_rules(self):
        # 実際の assets/img は画像が増えるため、件数ではなくルールで確認する
        img = C.ROOT / "assets" / "img"
        r = MS.scan(img)
        reasons = self.reasons(r)
        names = {"assets/img/" + f.relative_to(img).as_posix() for f in img.rglob("*") if f.is_file()}
        self.assertEqual(set(r.candidates) | set(reasons), names, "すべての画像が候補か除外のどちらかに分類される")
        self.assertFalse(set(r.candidates) & set(reasons))
        for p in names:
            n = p.rsplit("/", 1)[-1]
            if n.startswith("sample-"):
                self.assertEqual(reasons.get(p), "sample", p)
            if n.startswith("favicon"):
                self.assertEqual(reasons.get(p), "favicon", p)
        self.assertIn("assets/img/shienorica-blog-start.svg", r.candidates)
        for p in r.candidates:
            if p.endswith(".svg"):
                self.assertIsNone(MS.check_svg((C.ROOT / p).read_bytes()), f"候補の SVG が安全検査に合格しない: {p}")


# ===================================================================== 実ファイルでの検査（リンク等）
class FilesystemTests(unittest.TestCase):
    def setUp(self):
        self.dir = ISO_BASE / ("fs-" + uuid.uuid4().hex[:8])
        self.img = self.dir / "img"
        self.img.mkdir(parents=True)

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_walk_reads_nested_files(self):
        (self.img / "trips").mkdir()
        (self.img / "trips" / "day1.png").write_bytes(PNG)
        (self.img / "cover.svg").write_bytes(SAFE_SVG)
        (self.img / "bad name.png").write_bytes(PNG)
        r = MS.scan(self.img)
        self.assertEqual(r.candidates, ("assets/img/cover.svg", "assets/img/trips/day1.png"))
        self.assertEqual([e.path for e in r.excluded], ["assets/img/bad name.png"])

    def test_junction_directory_is_not_followed(self):
        try:
            import _winapi
        except ImportError:
            self.skipTest("Windows 以外")
        outside = self.dir / "outside"
        outside.mkdir()
        (outside / "secret.png").write_bytes(PNG)
        try:
            _winapi.CreateJunction(str(outside), str(self.img / "linked"))
        except OSError as e:
            self.skipTest(f"ジャンクションを作れない環境: {e}")
        r = MS.scan(self.img)
        self.assertEqual(r.candidates, ())
        self.assertEqual([(e.path, e.reason) for e in r.excluded], [("assets/img/linked", "link")])

    def test_symlink_file_is_excluded(self):
        target = self.dir / "target.png"
        target.write_bytes(PNG)
        try:
            os.symlink(target, self.img / "link.png")
        except (OSError, NotImplementedError) as e:
            self.skipTest(f"シンボリックリンクを作れない環境: {e}")
        r = MS.scan(self.img)
        self.assertEqual([(e.path, e.reason) for e in r.excluded], [("assets/img/link.png", "link")])


# ===================================================================== プレビューと追加（使い捨て D1）
@unittest.skipUnless(WRANGLER_JS.is_file(), "Wrangler が未導入")
class ImportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = ISO_BASE / ("d1-" + uuid.uuid4().hex[:8])
        cls.config = cls.base / "config"
        cls.config.mkdir(parents=True)
        shutil.copy2(C.ADMIN / "wrangler.toml", cls.config / "wrangler.toml")
        shutil.copytree(C.ADMIN / "migrations", cls.config / "migrations")
        cls.template = cls.base / "template-state"
        r = subprocess.run([NODE, str(WRANGLER_JS), "d1", "migrations", "apply", "shienorica-admin-local", "--local",
                            "--persist-to", str(cls.template)], cwd=cls.config, env=IM.safe_env(), stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
        if r.returncode != 0:
            raise RuntimeError("使い捨て D1 の作成に失敗: " + (r.stdout + r.stderr)[-800:])

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.base, ignore_errors=True)

    def setUp(self):
        self.case = self.base / uuid.uuid4().hex[:8]
        self.persist = self.case / "state"
        shutil.copytree(self.template, self.persist)
        self.img = self.case / "img"
        self.img.mkdir()
        (self.img / "cover.svg").write_bytes(SAFE_SVG)
        (self.img / "photo.png").write_bytes(PNG)
        (self.img / "sample-x.svg").write_bytes(SAFE_SVG)
        (self.img / "favicon.svg").write_bytes(SAFE_SVG)
        (self.img / "evil.svg").write_bytes(svg("<script>alert(1)</script>"))
        self.undo = self.case / "undo"
        self.assertNotEqual(self.persist.resolve(), REAL_PERSIST.resolve(), "実際の D1 を対象にしてはいけない")

    def tearDown(self):
        shutil.rmtree(self.case, ignore_errors=True)

    def cli(self, *extra):
        return run(IM.main, ["--persist-to", str(self.persist), "--img-dir", str(self.img), "--config-dir", str(self.config),
                             "--undo-dir", str(self.undo), "--wrangler-js", str(WRANGLER_JS), *extra])

    def db(self):
        return IM.find_d1_file(self.persist)

    def rows(self, sql):
        con = sqlite3.connect(self.db())
        try:
            return con.execute(sql).fetchall()
        finally:
            con.close()

    def plan_id(self, out):
        return [line.split(":", 1)[1].strip() for line in out.splitlines() if line.startswith("計画番号:")][0]

    def test_preview_shows_everything_and_writes_nothing(self):
        before = self.db().read_bytes()
        code, out, _ = self.cli()
        self.assertEqual(code, 0)
        for label in ("対象DB", "■ 追加予定 2 件", "■ 登録済み（変更しない） 0 件", "■ 除外 3 件", "■ ファイル不在", "計画番号:"):
            self.assertIn(label, out)
        self.assertIn("+ assets/img/cover.svg", out)
        self.assertIn("+ assets/img/photo.png", out)
        self.assertIn("assets/img/evil.svg", out)
        self.assertEqual(self.db().read_bytes(), before, "プレビューで DB が変化した")
        self.assertFalse(self.undo.exists(), "プレビューでファイルを作った")

    def test_apply_requires_plan(self):
        code, _, err = self.cli("--apply")
        self.assertEqual(code, 1)
        self.assertIn("計画番号", err)
        code, _, _ = self.cli("--apply", "--plan", "not-a-plan")
        self.assertEqual(code, 1)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM media_files")[0][0], 0)

    def test_wrong_plan_is_refused(self):
        code, _, err = self.cli("--apply", "--plan", "0" * 16)
        self.assertEqual(code, 2)
        self.assertIn("一致しません", err)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM media_files")[0][0], 0)

    def test_apply_adds_only_and_keeps_existing_rows(self):
        con = sqlite3.connect(self.db())
        con.execute("INSERT INTO media_files (path) VALUES ('assets/img/old-only.png'), ('assets/img/photo.png')")
        con.commit()
        con.close()
        _, out, _ = self.cli()
        self.assertIn("■ 追加予定 1 件", out)
        self.assertIn("= assets/img/photo.png", out)
        self.assertIn("? assets/img/old-only.png", out)
        code, out, err = self.cli("--apply", "--plan", self.plan_id(out))
        self.assertEqual(code, 0, out + err)
        paths = sorted(r[0] for r in self.rows("SELECT path FROM media_files"))
        self.assertEqual(paths, ["assets/img/cover.svg", "assets/img/old-only.png", "assets/img/photo.png"],
                         "既存行（ファイル不在のものを含む）は残し、追加だけ行う")
        self.assertEqual(self.rows("SELECT COUNT(*) FROM audit_log WHERE action='media_import'")[0][0], 1)
        rollback = list(self.undo.glob("rollback-*.sql"))
        self.assertEqual(len(rollback), 1)
        text = rollback[0].read_text(encoding="utf-8")
        self.assertIn("DELETE FROM media_files WHERE path IN ('assets/img/cover.svg')", text)
        self.assertNotIn("photo.png", text, "既存だった画像はロールバック対象にしない")
        applied = list(self.undo.glob("apply-*.sql"))[0].read_text(encoding="utf-8")
        self.assertNotRegex(applied, r"(?i)\b(UPDATE|DELETE|DROP|ALTER|REPLACE INTO)\b", "追加 SQL に更新・削除がない")
        self.assertIn("元に戻す SQL（未実行）", out)

    def test_second_run_has_nothing_to_add(self):
        _, out, _ = self.cli()
        self.assertEqual(self.cli("--apply", "--plan", self.plan_id(out))[0], 0)
        _, out2, _ = self.cli()
        self.assertIn("■ 追加予定 0 件", out2)
        self.assertIn("■ 登録済み（変更しない） 2 件", out2)
        code, out3, _ = self.cli("--apply", "--plan", self.plan_id(out2))
        self.assertEqual(code, 0)
        self.assertIn("追加するものはありません", out3)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM audit_log WHERE action='media_import'")[0][0], 1)

    def test_plan_changes_when_images_change_after_preview(self):
        _, out, _ = self.cli()
        (self.img / "new.png").write_bytes(PNG)
        code, _, err = self.cli("--apply", "--plan", self.plan_id(out))
        self.assertEqual(code, 2)
        self.assertIn("一致しません", err)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM media_files")[0][0], 0)

    def test_plan_changes_when_db_changes_after_preview(self):
        _, out, _ = self.cli()
        con = sqlite3.connect(self.db())
        con.execute("INSERT INTO media_files (path) VALUES ('assets/img/by-someone-else.png')")
        con.commit()
        con.close()
        code, _, _ = self.cli("--apply", "--plan", self.plan_id(out))
        self.assertEqual(code, 2)
        self.assertEqual(self.rows("SELECT COUNT(*) FROM media_files")[0][0], 1)

    def test_missing_or_ambiguous_target_db_is_refused(self):
        empty = self.case / "empty-state"
        empty.mkdir()
        code, _, err = run(IM.main, ["--persist-to", str(empty), "--img-dir", str(self.img)])
        self.assertEqual(code, 1)
        self.assertIn("見つかりません", err)
        self.assertEqual(list(empty.rglob("*")), [], "誤った場所に DB を作らない")
        d1dir = self.persist / IM.D1_SUBDIR
        shutil.copy2(self.db(), d1dir / "second.sqlite")
        code, _, err = self.cli()
        self.assertEqual(code, 1)
        self.assertIn("ちょうど1つではありません", err)

    def test_persist_dir_outside_local_area_is_refused(self):
        code, _, err = run(IM.main, ["--persist-to", str(C.ROOT / "admin" / ".wrangler" / "state")])
        self.assertEqual(code, 1)
        self.assertIn("配下にしてください", err)

    def test_command_is_local_only_and_env_has_no_secrets(self):
        os.environ["CLOUDFLARE_API_TOKEN"] = "dummy-should-be-removed"
        try:
            env = IM.safe_env()
        finally:
            del os.environ["CLOUDFLARE_API_TOKEN"]
        self.assertNotIn("CLOUDFLARE_API_TOKEN", env)
        cmd = IM.wrangler_command(self.config, self.persist, self.case / "x.sql", WRANGLER_JS, NODE)
        self.assertIn("--local", cmd)
        self.assertNotIn("--remote", cmd)
        self.assertEqual(cmd[cmd.index("--persist-to") + 1], str(self.persist))


class ZZ_ProtectedUnchanged(unittest.TestCase):
    def test_files_unchanged(self):
        self.assertEqual(tree_hash(PROTECTED), BEFORE_FILES, "assets/img・content・dist・build.py が変更されています")

    def test_real_wrangler_d1_unchanged(self):
        self.assertEqual(real_d1_snapshot(), BEFORE_REAL_D1, "実際の Wrangler ローカル D1 の画像一覧が変化しています")


if __name__ == "__main__":
    ISO_BASE.mkdir(parents=True, exist_ok=True)
    try:
        unittest.main(verbosity=2)
    finally:
        shutil.rmtree(ISO_BASE, ignore_errors=True)

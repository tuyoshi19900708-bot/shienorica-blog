"""
サイトプレビュー用に、公開サイトの表示用ファイルを管理画面へ同期する（公開サイト側は読み取りのみ）。

    python admin/scripts/sync_preview_assets.py          # 同期する（admin/public/preview/ と admin/public/_headers の CSP 行だけを書き換える）
    python admin/scripts/sync_preview_assets.py --check  # 同期済みか確認するだけ（何も書き込まない。差分があれば終了コード 1）

プレビューの iframe は sandbox="allow-scripts"（origin を持たない）で動くため、管理画面のファイルを読み込めない。
そこで、公開サイトの CSS・表示処理を骨組みの中に「そのまま」埋め込み、その内容のハッシュだけを CSP で許可する。

生成するもの
  preview/shells.js     … 公開サイトの post.html / index.html から作る骨組み（記事データは含まない）
                           公開サイトの style.css・markdown.js・site.js・pages.js と preview-frame.js/.css を埋め込み、
                           プレビュー専用 CSP（ハッシュで許可したものだけ実行・外部への接続なし）を付ける
  preview/site/assets/img/* … assets/img のうち、画像取り込みと同じ安全検査（media_scan）に合格した画像
                           （親画面が読み込み、data: 画像として iframe に渡す）
  _headers の CSP 行    … 管理画面の CSP に、上の埋め込みスクリプト・スタイルのハッシュを追加
data.js（公開サイトのデータ取得処理）は使わない。記事データは親画面から postMessage で受け取る。
"""
import argparse
import base64
import hashlib
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common as C  # noqa: E402
import media_scan  # noqa: E402

PUBLIC = C.ADMIN / "public"
PREVIEW = PUBLIC / "preview"
SITE = PREVIEW / "site"
HEADERS = PUBLIC / "_headers"
SHELLS = {"post": "post.html", "card": "index.html"}
STYLES = [C.ROOT / "assets" / "css" / "style.css", PREVIEW / "preview-frame.css"]
SCRIPTS = [C.ROOT / "assets" / "js" / "markdown.js", PREVIEW / "preview-frame.js",
           C.ROOT / "assets" / "js" / "site.js", C.ROOT / "assets" / "js" / "pages.js"]
FRAME_SCRIPT_INDEX = 1  # preview-frame.js に合言葉（nonce）を渡す


def sha256_source(text: str) -> str:
    return "'sha256-" + base64.b64encode(hashlib.sha256(text.encode("utf-8")).digest()).decode() + "'"


def read_inline(path: Path, kind: str) -> str:
    text = path.read_text(encoding="utf-8")
    closing = "</script" if kind == "script" else "</style"
    if closing in text.lower() or "<!--" in text or "<script" in text.lower():
        raise SystemExit(f"{path} は埋め込めない文字列（{closing} / <!-- / <script）を含みます")
    return text


def csp_hashes():
    styles = [read_inline(p, "style") for p in STYLES]
    scripts = [read_inline(p, "script") for p in SCRIPTS]
    return styles, scripts, [sha256_source(s) for s in styles], [sha256_source(s) for s in scripts]


def preview_csp(style_hashes, script_hashes) -> str:
    # iframe 内専用：ハッシュで許可した埋め込みだけ実行。画像は data: のみ。接続・フォーム・フレームはすべて不可
    return ("default-src 'none'; "
            f"script-src {' '.join(script_hashes)}; "
            f"style-src {' '.join(style_hashes)}; "
            "img-src data:; connect-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; "
            "worker-src 'none'; manifest-src 'none'; form-action 'none'; base-uri 'none'")


def admin_csp(style_hashes, script_hashes) -> str:
    # 管理画面の CSP（従来どおり）に、プレビュー用の埋め込みのハッシュだけを追加する
    return ("default-src 'self'; "
            f"script-src 'self' {' '.join(script_hashes)}; "
            f"style-src 'self' {' '.join(style_hashes)}; "
            "img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; "
            "form-action 'self'; frame-ancestors 'none'")


def build_shell(html: str, styles=None, scripts=None, style_hashes=None, script_hashes=None) -> str:
    if styles is None:
        styles, scripts, style_hashes, script_hashes = csp_hashes()
    m = re.search(r"<body([^>]*)>(.*)</body>", html, re.S)
    if not m:
        raise SystemExit("公開サイトの HTML から <body> を読み取れません")
    attrs = m.group(1)
    if not re.fullmatch(r'(\s+data-(page|nav)="[a-z]+")*\s*', attrs):
        raise SystemExit(f"<body> に想定外の属性があります: {attrs}")
    body = re.sub(r"\s*<script\b[^>]*>.*?</script>", "", m.group(2), flags=re.S | re.I)
    if re.search(r"<script|<iframe|<form|<style|\son[a-z]+\s*=|javascript:", body, re.I):
        raise SystemExit("公開サイトの骨組みに想定外の要素があります（script/iframe/form/style/イベント属性）")
    out = ['<!DOCTYPE html>\n<html lang="ja">\n<head>\n<meta charset="utf-8">\n',
           f'<meta http-equiv="Content-Security-Policy" content="{preview_csp(style_hashes, script_hashes)}">\n',
           '<meta name="referrer" content="no-referrer">\n<meta name="robots" content="noindex, nofollow">\n',
           '<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta name="description" content="">\n',
           '<title>サイトプレビュー</title>\n']
    for s in styles:
        out.append(f"<style>{s}</style>\n")
    out.append(f"</head>\n<body{attrs}>{body.rstrip()}\n")
    for i, s in enumerate(scripts):
        nonce = ' data-nonce="{{NONCE}}"' if i == FRAME_SCRIPT_INDEX else ""
        out.append(f"<script{nonce}>{s}</script>\n")
    out.append("</body>\n</html>\n")
    return "".join(out)


def headers_text(style_hashes, script_hashes) -> str:
    text = HEADERS.read_text(encoding="utf-8")
    new, n = re.subn(r"(?m)^(\s*Content-Security-Policy:\s*).*$", lambda mm: mm.group(1) + admin_csp(style_hashes, script_hashes), text)
    if n != 1:
        raise SystemExit("_headers の Content-Security-Policy 行がちょうど1つではありません")
    return new


def expected_files() -> dict:
    """同期後にあるべきファイル（admin/public からの相対パス → bytes）"""
    styles, scripts, style_hashes, script_hashes = csp_hashes()
    out = {}
    for path in media_scan.scan(C.ROOT / "assets" / "img").candidates:
        out["preview/site/" + path] = (C.ROOT / path).read_bytes()
    shells = {k: build_shell((C.ROOT / v).read_text(encoding="utf-8"), styles, scripts, style_hashes, script_hashes)
              for k, v in SHELLS.items()}
    js = ("/* 自動生成：admin/scripts/sync_preview_assets.py（手で編集しないこと）。\n"
          " * 公開サイトの post.html / index.html と表示処理から作った、記事データを含まない骨組み。 */\n"
          "window.SHN_PREVIEW_SHELLS = " + json.dumps(shells, ensure_ascii=False) + ";\n")
    out["preview/shells.js"] = js.encode("utf-8")
    out["_headers"] = headers_text(style_hashes, script_hashes).encode("utf-8")
    return out


def current_files() -> dict:
    out = {}
    for rel in ("preview/shells.js", "_headers"):
        if (PUBLIC / rel).is_file():
            out[rel] = (PUBLIC / rel).read_bytes()
    if SITE.is_dir():
        for f in SITE.rglob("*"):
            if f.is_file():
                out[f.relative_to(PUBLIC).as_posix()] = f.read_bytes()
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="公開サイトの表示用ファイルをサイトプレビュー用に同期する")
    ap.add_argument("--check", action="store_true", help="確認だけ行う（書き込まない）")
    args = ap.parse_args(argv)
    want, have = expected_files(), current_files()
    changed = sorted(k for k in want if have.get(k) != want[k])
    stale = sorted(k for k in have if k not in want)
    if args.check:
        if changed or stale:
            print("サイトプレビュー用ファイルが公開サイトと一致しません。同期してください:")
            for k in changed:
                print(f"  更新が必要: {k}")
            for k in stale:
                print(f"  不要なファイル: {k}")
            print("  python admin/scripts/sync_preview_assets.py")
            return 1
        print(f"サイトプレビュー用ファイルは公開サイトと一致しています（{len(want)} ファイル）。")
        return 0
    for k in stale:
        target = (PUBLIC / k).resolve()
        if not C.is_within(target, SITE):  # 消してよいのは preview/site/ 配下の生成物だけ
            raise SystemExit(f"想定外の削除対象です: {target}")
        target.unlink()
    for d in sorted((p for p in SITE.rglob("*") if p.is_dir()), reverse=True) if SITE.is_dir() else []:
        if not any(d.iterdir()):
            d.rmdir()
    for k in changed:
        dst = PUBLIC / k
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(want[k])
    print(f"同期しました: 更新 {len(changed)} / 削除 {len(stale)} / 合計 {len(want)} ファイル")
    if "_headers" in changed:
        print("注意: _headers（CSP）を更新しました。wrangler pages dev を起動中の場合は、再起動するまで新しい CSP が使われません。")
        print("      再起動しないとプレビューが「読み込み中…」のまま止まります。再起動後、管理画面を再読み込みしてください。")
    return 0


if __name__ == "__main__":
    sys.exit(main())

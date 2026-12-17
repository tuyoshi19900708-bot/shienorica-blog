"""
SHIENORICA 公開用ビルドスクリプト（Python 標準ライブラリのみ・外部通信なし）

使い方（プロジェクトのフォルダーで実行）:
    python scripts/build.py

動作:
  - 公開に必要なファイルだけを許可リスト方式で dist/ にコピーします。
  - content/posts.json のうち status が "published" の記事だけを書き出します。
  - 下書き記事の Markdown、使われていない画像、README・SQL・開発用設定は含めません。
  - 検証エラーがあれば dist は一切変更せずに終了します。
  - dist に、このスクリプトが作っていないファイルが含まれていた場合も、上書きせずに終了します。
"""
import json
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
TMP = ROOT / "dist.__building__"
MANIFEST = ROOT / "scripts" / ".last-dist-manifest.json"

# 公開するファイル（許可リスト）
STATIC_FILES = [
    "index.html", "post.html", "category.html", "about.html",
    "contact.html", "privacy.html", "404.html", "_headers",
    "_worker.js", "_routes.json",   # お問い合わせフォームの送信処理（Cloudflare Pages advanced mode）
    "assets/css/style.css", "assets/css/contact.css",
    "assets/js/markdown.js", "assets/js/data.js", "assets/js/site.js", "assets/js/pages.js", "assets/js/contact.js",
    "assets/img/favicon.svg",
    "content/categories.json",
]

SLUG_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MD_IMAGE_RE = re.compile(r"!\[[^\]]*\]\(([^)\s]+)\)")
IMG_DIR = (ROOT / "assets" / "img").resolve()
IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg", ".avif"}


class BuildError(Exception):
    pass


# ---- 広告・PR表示（ads） ----
# 記事データの "ads": {"kind": "affiliate" | "sponsored", "programs": ["amazon", ...]}
# 提携先（programs）は content/ad-programs.json に登録する。Amazon 以外もここに追加するだけで使える。
AD_KINDS = ("affiliate", "sponsored")
AD_PROGRAM_ID_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
MD_LINK_RE = re.compile(r"(?<!!)\[[^\]]+\]\(([^)\s]+)\)")
MD_FENCE_RE = re.compile(r"^```.*?^```[^\n]*$", re.M | re.S)
MD_CODE_RE = re.compile(r"`[^`]+`")


def load_ad_programs():
    """content/ad-programs.json を読み込んで検証する。ファイルが無ければ提携先なし（{}）として扱う"""
    path = ROOT / "content" / "ad-programs.json"
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as e:
        raise BuildError(f"ad-programs.json を読み込めません: {e}")
    progs = data.get("programs") if isinstance(data, dict) else None
    if not isinstance(progs, dict):
        raise BuildError("ad-programs.json: 'programs' がありません")
    out = {}
    for pid, prog in progs.items():
        where = f"ad-programs.json の {pid}"
        if not AD_PROGRAM_ID_RE.match(pid):
            raise BuildError(f"{where}: ID は半角英小文字・数字・ハイフンのみ使えます")
        if not isinstance(prog, dict) or not isinstance(prog.get("name"), str) or not prog["name"].strip():
            raise BuildError(f"{where}: 'name' がありません")
        pats = prog.get("linkPatterns")
        if not isinstance(pats, list) or not pats or not all(isinstance(x, str) and x for x in pats):
            raise BuildError(f"{where}: 'linkPatterns' に1つ以上のパターンを指定してください")
        compiled = []
        for x in pats:
            try:
                compiled.append(re.compile(x, re.I))
            except re.error as e:
                raise BuildError(f"{where}: linkPatterns の正規表現が正しくありません: {x} ({e})")
        out[pid] = {"name": prog["name"].strip(), "linkPatterns": list(pats), "compiled": compiled}
    return out


def validate_ads(ads, programs, where):
    """記事の ads 設定を検証する。未設定（キーなし・null）なら None を返す"""
    if ads is None:
        return None
    if not isinstance(ads, dict):
        raise BuildError(f"{where}: ads は {{\"kind\": ..., \"programs\": [...]}} の形式で指定してください")
    unknown = set(ads) - {"kind", "programs"}
    if unknown:
        raise BuildError(f"{where}: ads に使えない項目があります: {', '.join(sorted(unknown))}")
    kind = ads.get("kind")
    if kind not in AD_KINDS:
        raise BuildError(f"{where}: ads.kind は {' か '.join(AD_KINDS)} にしてください")
    progs = ads.get("programs", [])
    if not isinstance(progs, list) or not all(isinstance(x, str) for x in progs) or len(set(progs)) != len(progs):
        raise BuildError(f"{where}: ads.programs は重複のない文字列の配列にしてください")
    for pid in progs:
        if pid not in programs:
            raise BuildError(f"{where}: ad-programs.json に登録されていない提携先です: {pid}")
    if kind == "affiliate" and not progs:
        raise BuildError(f"{where}: アフィリエイト記事は ads.programs に提携先を1つ以上指定してください")
    return {"kind": kind, "programs": list(progs)}


def detect_ad_programs(markdown, programs):
    """本文のリンクから、アフィリエイトリンクに該当する提携先 ID の集合を返す（コード部分は対象外）"""
    text = MD_CODE_RE.sub("", MD_FENCE_RE.sub("", markdown.replace("\r\n", "\n").replace("\r", "\n")))
    found = set()
    for url in MD_LINK_RE.findall(text):
        for pid, prog in programs.items():
            if any(r.search(url) for r in prog["compiled"]):
                found.add(pid)
    return found


def check_post_ads(p, markdown, programs, where):
    """公開記事の広告表示を確認する。アフィリエイトリンクがあるのに表示設定が無ければ中止する"""
    ads = validate_ads(p.get("ads"), programs, where)
    found = detect_ad_programs(markdown, programs)
    declared = set(ads["programs"]) if ads else set()
    missing = found - declared
    if missing:
        raise BuildError(f"{where}: 本文にアフィリエイトリンク（{', '.join(sorted(missing))}）がありますが、"
                         f"ads の設定がありません。\"ads\": {{\"kind\": \"affiliate\", \"programs\": {json.dumps(sorted(found | declared))}}} を追加してください")
    if ads and ads["kind"] == "affiliate" and not (declared & found):
        print(f"注意: {where}: ads が設定されていますが、本文に該当するアフィリエイトリンクが見つかりません（表示は出ます）",
              file=sys.stderr)
    return ads


def public_ads(ads, programs):
    """公開用 posts.json に書き出す ads（表示名と rel=\"sponsored\" 判定用パターンを加える）"""
    return {
        "kind": ads["kind"],
        "programs": list(ads["programs"]),
        "programNames": [programs[pid]["name"] for pid in ads["programs"]],
        "linkPatterns": [x for pid in ads["programs"] for x in programs[pid]["linkPatterns"]],
    }


def local_image(ref, where):
    """記事内で参照された画像パスを検証し、プロジェクト内の実ファイルを返す。外部URLは None。"""
    if re.match(r"^https?://", ref, re.I):
        return None
    if ":" in ref or ref.startswith("/") or "\\" in ref:
        raise BuildError(f"{where}: 画像パスは assets/img/ からの相対パスで指定してください: {ref}")
    p = (ROOT / ref).resolve()
    if IMG_DIR not in p.parents:
        raise BuildError(f"{where}: 画像は assets/img/ 内に置いてください: {ref}")
    if p.suffix.lower() not in IMG_EXT:
        raise BuildError(f"{where}: 対応していない画像形式です: {ref}")
    if not p.is_file():
        raise BuildError(f"{where}: 画像が見つかりません: {ref}")
    return p


def load_posts(categories):
    posts = json.loads((ROOT / "content" / "posts.json").read_text(encoding="utf-8"))
    programs = load_ad_programs()
    cat_slugs = {c["slug"] for c in categories}
    seen = set()
    published = []
    for i, p in enumerate(posts):
        where = f"posts.json [{i}] {p.get('slug', '?')}"
        for key in ("slug", "title", "category", "date", "status", "body", "cover"):
            if not p.get(key):
                raise BuildError(f"{where}: '{key}' がありません")
        slug = p["slug"]
        if not SLUG_RE.match(slug):
            raise BuildError(f"{where}: slug は半角英小文字・数字・ハイフンのみ使えます")
        if slug in seen:
            raise BuildError(f"{where}: slug が重複しています")
        seen.add(slug)
        if p["status"] not in ("published", "draft"):
            raise BuildError(f"{where}: status は published か draft にしてください")
        if p["category"] not in cat_slugs:
            raise BuildError(f"{where}: 存在しないカテゴリーです: {p['category']}")
        if not DATE_RE.match(p["date"]):
            raise BuildError(f"{where}: date は YYYY-MM-DD 形式にしてください")
        if p["body"] != f"content/posts/{slug}.md":
            raise BuildError(f"{where}: body は content/posts/{slug}.md にしてください")
        validate_ads(p.get("ads"), programs, where)  # 下書きでも形式だけは確認する
        if p["status"] != "published":
            continue
        if p.get("isSample"):
            raise BuildError(f"{where}: 架空のサンプル記事（isSample: true）は公開できません")
        if not (ROOT / p["body"]).is_file():
            raise BuildError(f"{where}: 本文ファイルが見つかりません: {p['body']}")
        check_post_ads(p, (ROOT / p["body"]).read_text(encoding="utf-8"), programs, where)
        published.append(p)
    return posts, published


def build():
    categories = json.loads((ROOT / "content" / "categories.json").read_text(encoding="utf-8"))
    all_posts, published = load_posts(categories)

    # 公開記事が使う画像を集める
    images = set()
    for p in published:
        where = f"記事 {p['slug']}"
        cover = local_image(p["cover"], where + " (cover)")
        if cover:
            images.add(cover)
        md = (ROOT / p["body"]).read_text(encoding="utf-8")
        for ref in MD_IMAGE_RE.findall(md):
            img = local_image(ref, where + " (本文)")
            if img:
                images.add(img)

    # 既存 dist の安全確認：前回このスクリプトが作ったファイル以外があれば中止
    if DIST.exists():
        known = set(json.loads(MANIFEST.read_text(encoding="utf-8"))) if MANIFEST.is_file() else None
        current = {f.relative_to(DIST).as_posix() for f in DIST.rglob("*") if f.is_file()}
        if known is None or not current <= known:
            unknown = sorted(current - (known or set()))
            raise BuildError("dist にビルド以外で置かれたファイルがあるため中止しました。内容を確認してください: "
                             + ", ".join(unknown[:10]))

    if TMP.exists():
        shutil.rmtree(TMP)
    TMP.mkdir()

    def copy(src: Path):
        rel = src.resolve().relative_to(ROOT)
        dst = TMP / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)

    for rel in STATIC_FILES:
        src = ROOT / rel
        if not src.is_file():
            raise BuildError(f"必要なファイルが見つかりません: {rel}")
        copy(src)
    for p in published:
        copy(ROOT / p["body"])
    for img in sorted(images):
        copy(img)

    programs = load_ad_programs()
    out_list = []
    for p in published:
        q = dict(p)
        ads = validate_ads(p.get("ads"), programs, f"記事 {p['slug']}")
        q.pop("ads", None)
        if ads:
            q["ads"] = public_ads(ads, programs)  # 広告のない記事には ads を書き出さない
        out_list.append(q)
    out_posts = TMP / "content" / "posts.json"
    out_posts.write_text(json.dumps(out_list, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # 最終チェック：公開してはいけない種類のファイルが混ざっていないか
    files = sorted(f.relative_to(TMP).as_posix() for f in TMP.rglob("*") if f.is_file())
    allowed_md = {p["body"] for p in published}
    for f in files:
        name = f.rsplit("/", 1)[-1].lower()
        if f.endswith(".md") and f not in allowed_md:
            raise BuildError(f"公開対象外の Markdown が含まれています: {f}")
        if name.startswith(".") or name.endswith((".sql", ".py", ".env", ".key", ".pem")) or name == "readme.md":
            raise BuildError(f"公開対象外のファイルが含まれています: {f}")

    if DIST.exists():
        shutil.rmtree(DIST)
    TMP.rename(DIST)
    MANIFEST.write_text(json.dumps(files, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    drafts = len(all_posts) - len(published)
    print(f"ビルド完了: {DIST}")
    print(f"  公開記事 {len(published)} 件 / 下書き（除外） {drafts} 件 / 画像 {len(images) + 1} 点 / 合計 {len(files)} ファイル")


if __name__ == "__main__":
    try:
        build()
    except BuildError as e:
        if TMP.exists():
            shutil.rmtree(TMP)
        print(f"ビルドエラー: {e}", file=sys.stderr)
        print("dist は変更していません。", file=sys.stderr)
        sys.exit(1)

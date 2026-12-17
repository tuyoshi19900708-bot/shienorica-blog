"""
公開成果物への混入チェック（読み取り専用）。

    python admin/scripts/check_admin_bundle.py

確認内容:
  1. 公開ブログの dist/ に、管理画面・認証情報・ローカルDB・開発用ファイルが含まれていない
  2. 管理画面の公開フォルダー admin/public/ に、許可した種類以外のファイルや秘密情報が含まれていない
  3. admin/functions・admin/lib にトークン本体やハッシュ値が書かれていない
  4. .gitignore で認証情報・ローカルDBが除外されている
問題があれば終了コード 1。
"""
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common as C  # noqa: E402

TOKEN_RE = re.compile(r"shn_admin_(?!TEST_ONLY_DUMMY)[A-Za-z0-9_-]{43}")
HASH_ASSIGN_RE = re.compile(r"ADMIN_TOKEN_HASH\s*[=:]\s*['\"]?[0-9a-fA-F]{64}")
SECRET_NAMES = {".dev.vars", ".env"}
PUBLIC_ALLOWED = {".html", ".css", ".js", ".txt", ".svg", ".png", ".ico", ".webmanifest"}
PREVIEW_IMG_ALLOWED = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg", ".avif"}
REQUIRED_IGNORES = [".dev.vars", ".env", ".wrangler/", "*.sqlite", "node_modules/", "admin/.export/"]


def scan_text(path: Path, problems: list, label: str):
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return
    if TOKEN_RE.search(text):
        problems.append(f"{label}: 管理トークンらしき文字列があります: {path}")
    if HASH_ASSIGN_RE.search(text):
        problems.append(f"{label}: ADMIN_TOKEN_HASH の値が書かれています: {path}")


def main():
    problems = []

    dist = C.ROOT / "dist"
    if dist.is_dir():
        for f in dist.rglob("*"):
            if not f.is_file():
                continue
            rel = f.relative_to(dist).as_posix()
            name = f.name.lower()
            if rel.startswith("admin/") or "/admin/" in rel:
                problems.append(f"dist: 管理画面のファイルが含まれています: {rel}")
            if name in SECRET_NAMES or name.startswith(".env") or name.startswith(".dev.vars"):
                problems.append(f"dist: 認証情報ファイルが含まれています: {rel}")
            if name.endswith((".sqlite", ".sqlite3", ".db", ".sql", ".py", ".mjs", ".toml")) or rel.startswith(".wrangler/"):
                problems.append(f"dist: 開発用ファイルが含まれています: {rel}")
            if f.suffix.lower() in {".html", ".js", ".json", ".md", ".css", ".txt"}:
                scan_text(f, problems, "dist")
    else:
        print("注意: dist/ がありません（未ビルド）。dist のチェックは省略しました。")

    pub = C.ADMIN / "public"
    for f in pub.rglob("*"):
        if not f.is_file():
            continue
        rel = f.relative_to(pub).as_posix()
        if f.name in ("_headers",) or f.name == "robots.txt":
            scan_text(f, problems, "admin/public")
            continue
        preview_img = rel.startswith("preview/site/assets/img/")
        allowed = PREVIEW_IMG_ALLOWED if preview_img else PUBLIC_ALLOWED
        if f.name.startswith(".") or f.suffix.lower() not in allowed:
            problems.append(f"admin/public: 許可していない種類のファイルです: {rel}")
        if preview_img:
            # サイトプレビュー用の画像は、公開サイトの assets/img と同じ中身のものだけ（sync_preview_assets.py が同期）
            src = C.ROOT / "assets" / "img" / rel[len("preview/site/assets/img/"):]
            if not src.is_file() or src.read_bytes() != f.read_bytes():
                problems.append(f"admin/public: 公開サイトの画像と一致しないプレビュー画像です: {rel}")
            continue
        scan_text(f, problems, "admin/public")

    for sub in ("functions", "lib"):
        for f in (C.ADMIN / sub).rglob("*"):
            if f.is_file():
                scan_text(f, problems, f"admin/{sub}")
                if f.name.startswith(".env") or f.name.startswith(".dev.vars"):
                    problems.append(f"admin/{sub}: 認証情報ファイルがあります: {f}")

    gi = C.ROOT / ".gitignore"
    if not gi.is_file():
        problems.append(".gitignore がありません")
    else:
        lines = {line.strip() for line in gi.read_text(encoding="utf-8").splitlines()}
        for req in REQUIRED_IGNORES:
            if req not in lines:
                problems.append(f".gitignore に {req} がありません")

    if problems:
        print("チェック失敗:")
        for p in problems:
            print("  - " + p)
        return 1
    print("チェック成功: dist と admin/public に管理画面の秘密情報・開発用ファイルの混入はありません。")
    return 0


if __name__ == "__main__":
    sys.exit(main())

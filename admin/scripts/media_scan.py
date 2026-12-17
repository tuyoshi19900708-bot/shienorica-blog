"""
画像候補の検査・除外ルール（読み取り専用。ファイルは一切変更しない）

assets/img/ を調べ、管理画面のアイキャッチ・本文画像の候補にしてよいファイルだけを選ぶ。

候補にする条件（すべて満たすもの）
  - assets/img/ 配下の通常ファイル（シンボリックリンク・ジャンクション・リパースポイントは除外）
  - パスは半角英数字と . _ - / のみ。各要素は英数字・_・- で始まる（隠しファイル・.. を含まない）
  - 拡張子は scripts/build.py と同じ 7 種類（jpg/jpeg/png/webp/gif/svg/avif）
  - 中身の先頭バイトが拡張子と一致する（偽装ファイルの除外）
  - SVG は安全と判断できる構造だけ（許可した要素・属性のみ。判断できないものは除外）
  - 大文字小文字だけが違うパスが他に無い（公開サイトでは別ファイルになり紛らわしいため）
除外するもの
  - 架空のサンプル画像（sample-*）と favicon
"""
import os
import re
import stat
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path

ALLOWED_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg", ".avif"}  # build.py の IMG_EXT と同じ
PATH_RE = re.compile(r"^assets/img/[A-Za-z0-9_-][A-Za-z0-9._-]*(?:/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$")
MAX_BYTES = 20 * 1024 * 1024       # 20 MiB（Pages の1ファイル上限より小さい安全側の値。上限そのものは未確認）
MAX_SVG_BYTES = 1 * 1024 * 1024    # SVG は 1 MiB まで

SVG_NS = "http://www.w3.org/2000/svg"
XLINK_NS = "http://www.w3.org/1999/xlink"
XML_NS = "http://www.w3.org/XML/1998/namespace"
# 図形・グラデーション・文字のみ許可。script / foreignObject / image / a / style / use / animate 等は不可
SVG_ALLOWED_ELEMENTS = {
    "svg", "g", "defs", "title", "desc", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
    "text", "tspan", "linearGradient", "radialGradient", "stop", "clipPath", "mask",
}
URL_RE = re.compile(r"url\(\s*(['\"]?)([^)'\"]*)\1\s*\)", re.I)
DANGEROUS_VALUE_RE = re.compile(r"javascript:|vbscript:|data:|expression\s*\(|@import|<", re.I)

REASON = {
    "sample": "架空のサンプル画像（登録対象外）",
    "favicon": "サイトアイコン（登録対象外）",
    "link": "シンボリックリンク・ジャンクション等（登録対象外）",
    "outside": "assets/img の外を指している",
    "path": "パスに使えない文字・隠しファイル・.. を含む",
    "ext": "対応していない拡張子",
    "size": "ファイルが大きすぎる",
    "empty": "空のファイル",
    "magic": "中身が拡張子と一致しない",
    "case": "大文字小文字だけが違うパスと衝突",
    "svg": "安全と判断できない SVG",
    "read": "読み取れない",
}


@dataclass(frozen=True)
class Excluded:
    path: str
    reason: str
    detail: str = ""

    def label(self):
        return REASON[self.reason] + (f"：{self.detail}" if self.detail else "")


@dataclass(frozen=True)
class ScanResult:
    candidates: tuple   # 候補パス（"assets/img/..."）の昇順
    excluded: tuple     # Excluded の一覧（パス順）


def _is_link_like(p: Path) -> bool:
    try:
        st = os.lstat(p)
    except OSError:
        return True
    if stat.S_ISLNK(st.st_mode):
        return True
    attrs = getattr(st, "st_file_attributes", 0)
    if attrs & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400):
        return True
    is_junction = getattr(p, "is_junction", None)
    return bool(is_junction and is_junction())


def _magic_ok(ext: str, head: bytes) -> bool:
    if ext in (".jpg", ".jpeg"):
        return head.startswith(b"\xff\xd8\xff")
    if ext == ".png":
        return head.startswith(b"\x89PNG\r\n\x1a\n")
    if ext == ".gif":
        return head.startswith(b"GIF87a") or head.startswith(b"GIF89a")
    if ext == ".webp":
        return head[:4] == b"RIFF" and head[8:12] == b"WEBP"
    if ext == ".avif":
        return head[4:8] == b"ftyp" and head[8:12] in (b"avif", b"avis")
    if ext == ".svg":
        return True  # SVG は check_svg で検査
    return False


def _local(tag: str):
    """'{ns}name' → (ns, name)"""
    if tag.startswith("{"):
        ns, _, name = tag[1:].partition("}")
        return ns, name
    return "", tag


def check_svg(data: bytes):
    """安全なら None、そうでなければ理由の文字列を返す"""
    if len(data) > MAX_SVG_BYTES:
        return "SVG が大きすぎる"
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return "UTF-8 ではない"
    lowered = text.lower()
    if "<!doctype" in lowered or "<!entity" in lowered:
        return "DOCTYPE / ENTITY を含む"
    for m in re.finditer(r"<\?([A-Za-z0-9:_-]+)", text):
        if m.group(1).lower() != "xml":
            return f"処理命令 <?{m.group(1)}?> を含む"
    try:
        root = ET.fromstring(text)
    except ET.ParseError as e:
        return f"XML として解析できない（{e}）"
    if root.tag != f"{{{SVG_NS}}}svg":
        return "ルート要素が SVG 名前空間の <svg> ではない"
    for el in root.iter():
        if not isinstance(el.tag, str):
            return "コメント以外の特殊なノードを含む"
        ns, name = _local(el.tag)
        if ns != SVG_NS or name not in SVG_ALLOWED_ELEMENTS:
            return f"許可していない要素 <{name}>"
        for attr, value in el.attrib.items():
            ans, aname = _local(attr)
            if ans not in ("", XML_NS, XLINK_NS):
                return f"許可していない名前空間の属性 {aname}"
            if aname.lower().startswith("on"):
                return f"イベント属性 {aname}"
            if aname in ("href",) or ans == XLINK_NS:
                if not value.startswith("#"):
                    return f"外部を参照する {aname}"
            if DANGEROUS_VALUE_RE.search(value):
                return f"危険な値を含む属性 {aname}"
            for um in URL_RE.finditer(value):
                if not um.group(2).startswith("#"):
                    return f"外部を参照する url() （{aname}）"
            if "url(" in value.lower() and not URL_RE.search(value):
                return f"解釈できない url() （{aname}）"
    return None


@dataclass(frozen=True)
class Entry:
    """検査対象1件（テストでは実ファイルなしでも作れるようにしている）"""
    path: str            # "assets/img/..." 形式
    link: bool = False
    outside: bool = False
    size: int = 0
    data: bytes = b""    # SVG は全体、それ以外は先頭 16 バイトで十分
    read_error: str = ""


def check_entries(entries):
    """Entry の一覧に検査・除外ルールを適用する（ファイルシステムに依存しない純粋な処理）"""
    ok, excluded = [], []
    for e in entries:
        name = e.path.rsplit("/", 1)[-1]
        lname = name.lower()
        ext = os.path.splitext(lname)[1]
        if e.link:
            excluded.append(Excluded(e.path, "link"))
        elif e.outside:
            excluded.append(Excluded(e.path, "outside"))
        elif lname.startswith("sample-"):
            excluded.append(Excluded(e.path, "sample"))
        elif lname.startswith("favicon."):
            excluded.append(Excluded(e.path, "favicon"))
        elif not PATH_RE.match(e.path):
            excluded.append(Excluded(e.path, "path"))
        elif ext not in ALLOWED_EXT:
            excluded.append(Excluded(e.path, "ext", ext or "拡張子なし"))
        elif e.read_error:
            excluded.append(Excluded(e.path, "read", e.read_error))
        elif e.size <= 0:
            excluded.append(Excluded(e.path, "empty"))
        elif e.size > MAX_BYTES:
            excluded.append(Excluded(e.path, "size", f"{e.size} バイト"))
        elif not _magic_ok(ext, e.data):
            excluded.append(Excluded(e.path, "magic"))
        elif ext == ".svg" and (why := check_svg(e.data)):
            excluded.append(Excluded(e.path, "svg", why))
        else:
            ok.append(e.path)

    # 大文字小文字の衝突は、候補・除外を問わず全パスで判定し、衝突したものは候補から外す
    groups = {}
    for e in entries:
        groups.setdefault(e.path.lower(), []).append(e.path)
    clashing = {p for paths in groups.values() if len(set(paths)) > 1 for p in paths}
    final = []
    for p in ok:
        if p in clashing:
            others = ", ".join(sorted(x for x in groups[p.lower()] if x != p))
            excluded.append(Excluded(p, "case", others))
        else:
            final.append(p)
    return ScanResult(tuple(sorted(set(final))), tuple(sorted(excluded, key=lambda x: (x.path, x.reason))))


def collect_entries(img_dir: Path):
    """assets/img を辿って Entry を作る（リンクは辿らない。読み取りのみ）"""
    img_dir = Path(os.path.abspath(img_dir))
    real_root = img_dir.resolve()
    entries = []
    for dirpath, dirnames, filenames in os.walk(img_dir, followlinks=False):
        base = Path(dirpath)
        keep = []
        for d in sorted(dirnames):
            dp = base / d
            if _is_link_like(dp):
                entries.append(Entry(_rel(img_dir, dp), link=True))
            else:
                keep.append(d)
        dirnames[:] = keep
        for f in sorted(filenames):
            fp = base / f
            rel = _rel(img_dir, fp)
            if _is_link_like(fp):
                entries.append(Entry(rel, link=True))
                continue
            try:
                inside = fp.resolve().is_relative_to(real_root)
            except OSError:
                inside = False
            if not inside:
                entries.append(Entry(rel, outside=True))
                continue
            try:
                size = fp.stat().st_size
                limit = MAX_SVG_BYTES + 1 if fp.suffix.lower() == ".svg" else 16
                with open(fp, "rb") as fh:
                    data = fh.read(limit)
                entries.append(Entry(rel, size=size, data=data))
            except OSError as e:
                entries.append(Entry(rel, read_error=type(e).__name__))
    return entries


def _rel(img_dir: Path, p: Path) -> str:
    return "assets/img/" + p.relative_to(img_dir).as_posix()


def scan(img_dir: Path) -> ScanResult:
    return check_entries(collect_entries(img_dir))

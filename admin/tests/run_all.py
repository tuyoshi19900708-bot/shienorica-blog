"""
管理画面の自動テストをまとめて実行する（外部通信・パッケージ導入なし）

    python admin/tests/run_all.py
"""
import re
import shutil
import subprocess
import sys
from pathlib import Path

ADMIN = Path(__file__).resolve().parent.parent
NODE = shutil.which("node") or r"C:\Program Files\nodejs\node.exe"

steps = [
    ("API・画面テスト（node:test）", [NODE, "--test", "tests/api.test.mjs", "tests/editor-guard.test.mjs",
                                   "tests/preview.test.mjs", "tests/preview-frame.test.mjs", "tests/ads-ui.test.mjs"], ADMIN, r"ℹ pass ([1-9]\d*)"),
    ("サイトプレビュー用ファイルのテスト（unittest）", [sys.executable, str(ADMIN / "tests" / "test_preview_assets.py")], ADMIN.parent, r"Ran ([1-9]\d*) tests"),
    ("取り込み・書き出し・HTTP テスト（unittest）", [sys.executable, str(ADMIN / "tests" / "test_sync.py")], ADMIN.parent, r"Ran ([1-9]\d*) tests"),
    ("画像取り込みテスト（使い捨て D1・unittest）", [sys.executable, str(ADMIN / "tests" / "test_media_import.py")], ADMIN.parent, r"Ran ([1-9]\d*) tests"),
    ("コンテンツ移行テスト（使い捨て D1・unittest）", [sys.executable, str(ADMIN / "tests" / "test_content_migration.py")], ADMIN.parent, r"Ran ([1-9]\d*) tests"),
    ("記事データの健全性チェック（読み取りのみ・unittest）", [sys.executable, str(ADMIN / "tests" / "test_live_content.py")], ADMIN.parent, r"Ran ([1-9]\d*) tests"),
    ("ローカル D1 マイグレーションテスト（使い捨て D1・unittest）", [sys.executable, str(ADMIN / "tests" / "test_wrangler_migrations.py")], ADMIN.parent, r"Ran ([1-9]\d*) tests"),
    ("公開成果物への混入チェック", [sys.executable, str(ADMIN / "scripts" / "check_admin_bundle.py")], ADMIN.parent, r"チェック成功"),
]

failed = []
for name, cmd, cwd, must in steps:
    print(f"\n=== {name} ===", flush=True)
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    output = r.stdout + r.stderr
    print(output)
    # 終了コードに加え、テストが1件以上実行されたことも確認する（0件で「成功」扱いにしない）
    if r.returncode != 0 or not re.search(must, output):
        failed.append(name)

print("\n=== 結果 ===")
if failed:
    print("失敗: " + " / ".join(failed))
    sys.exit(1)
print("すべて成功しました。")

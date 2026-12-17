"""
管理トークンを作成し、ハッシュだけを admin/.dev.vars に保存する（運営者本人が実行するスクリプト）。

    python admin/scripts/make_admin_token.py

- トークン（shn_admin_ + 256ビット乱数）は画面に1回だけ表示し、ファイルには保存しません。
  表示されたトークンは、パスワード管理アプリなど安全な場所に保管してください。
- admin/.dev.vars には ADMIN_TOKEN_HASH（SHA-256）だけを書きます。
- 本番環境では、同じハッシュを Cloudflare の Secret（暗号化された環境変数）として登録します（第2段階以降）。
- このスクリプトの出力を、チャット・メール・ファイル・スクリーンショットに残さないでください。
"""
import hashlib
import secrets
import sys
from pathlib import Path

DEV_VARS = Path(__file__).resolve().parent.parent / ".dev.vars"


def main():
    if DEV_VARS.exists():
        ans = input(f"{DEV_VARS} はすでにあります。新しいトークンに置き換えますか？ (yes/no): ").strip().lower()
        if ans != "yes":
            print("中止しました。")
            return 1
    token = "shn_admin_" + secrets.token_urlsafe(32)  # 32バイト = 256ビット、43文字
    digest = hashlib.sha256(token.encode("utf-8")).hexdigest()
    DEV_VARS.write_text(
        "# SHIENORICA 管理画面（ローカル検証）用。トークン本体は書かないこと。\n"
        f"ADMIN_TOKEN_HASH={digest}\n", encoding="utf-8")
    print("管理トークンを作成しました。次の1行を、パスワード管理アプリなど安全な場所に保管してください。")
    print("（この画面を閉じると二度と表示できません。ファイルには保存していません）")
    print()
    print(token)
    print()
    print(f"ハッシュを保存しました: {DEV_VARS}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

# SHIENORICA 公式ブログ（初期版）

Cloudflare Pages の無料枠で公開する前提の静的ブログサイトです。
ビルド不要の HTML / CSS / JavaScript のみで構成しています（外部CDN・Webフォント不使用）。

## ローカルでの確認方法

`fetch` で記事データを読むため、HTMLファイルを直接ダブルクリックでは表示できません。
フォルダーでローカルサーバーを起動してください（Python 標準機能、追加インストール不要）。

```powershell
cd W:\SHIENORICA-Blog
python -m http.server 8080
```

ブラウザで http://localhost:8080/ を開きます。

## フォルダー構成

```
index.html        トップ（新着記事一覧）
post.html         記事詳細（post.html?slug=記事スラッグ）
category.html     カテゴリー一覧／カテゴリー別記事（category.html?c=photo）
about.html        事業紹介（要編集の仮テキストあり）
contact.html      お問い合わせ案内（連絡先は未掲載）
privacy.html      プライバシーポリシー（ひな形）
404.html          Cloudflare Pages 用 404 ページ
_headers          Cloudflare Pages 用セキュリティヘッダー
assets/css/style.css
assets/js/markdown.js   依存なしMarkdownレンダラー
assets/js/data.js       記事データ取得レイヤー（将来 D1 API に差し替える箇所）
assets/js/site.js       共通ヘッダー・フッター・カード部品
assets/js/pages.js      ページ別の描画処理
assets/img/             サンプル画像（SVG）・favicon
content/categories.json カテゴリー定義
content/posts.json      記事メタデータ一覧
content/posts/*.md      記事本文（Markdown）
docs/d1-schema.sql      将来の D1 移行用テーブル設計案（未使用）
scripts/build.py        公開用ビルドスクリプト（dist/ を生成）
dist/                   公開用ファイル一式（ビルドで自動生成。手作業で編集しない）
```

## 記事の追加方法（現行：ファイル管理）

1. `content/posts/新しいスラッグ.md` に本文を Markdown で書く
2. `content/posts.json` に1件追加する

```json
{
  "slug": "new-post-slug",
  "title": "記事タイトル",
  "category": "photo",
  "tags": ["タグ1"],
  "excerpt": "一覧に表示する要約",
  "cover": "assets/img/your-photo.jpg",
  "date": "2026-12-01",
  "updated": "2026-12-01",
  "status": "published",
  "isSample": false,
  "body": "content/posts/new-post-slug.md"
}
```

- `category` は `photo` / `travel` / `diy` / `gadget` / `appdev` / `etsy` のいずれか
- `status` を `draft` にすると一覧・詳細に表示されません
- 写真は `assets/img/` に置き、横長（3:2 推奨）・幅1600px程度・WebP/JPEG を推奨
- Markdown 内の生HTMLは安全のため表示されません

## 公開用ビルド（dist）

公開するのは `dist/` フォルダーの中身だけです。記事を追加・修正したら、毎回ビルドし直してください。

```powershell
cd W:\SHIENORICA-Blog
python scripts/build.py
```

- 追加インストール不要（Python 標準ライブラリのみ）・外部通信なし
- `status: "published"` の記事と、その記事が使う画像だけを `dist/` に入れます
- 下書き記事、使われていない画像、README、SQL、scripts、.claude などは入りません
- `isSample: true` の記事を `published` にするとビルドを中止します（架空記事の誤公開防止）
- 画像パスの誤り・本文ファイルの欠落・カテゴリー名の誤りがあるとビルドを中止し、`dist/` は変更しません
- `dist/` にビルド以外で置いたファイルがあると、削除せずに中止します（`dist/` へ手作業でファイルを置かないでください）

公開前の確認（dist だけを表示）:

```powershell
python -m http.server 8081 --bind 127.0.0.1 --directory dist
```

http://localhost:8081/ を開きます。Cloudflare Pages ではビルドコマンドなし、出力ディレクトリ `dist` を想定しています。

### サンプル記事について

架空のサンプル記事6件は `status: "draft"` にして保管しています（Markdown と `assets/img/sample-*.svg` も残しています）。
下書きは開発用サーバー（8080）でも一覧・記事詳細に表示されません。中身を確認したいときは、一時的に `published` に戻してください（ビルドは拒否されます）。

### 広告・PR表示（アフィリエイト記事）

アフィリエイトリンクを含む記事は、`content/posts.json` のその記事に `ads` を追加します。

```json
"ads": { "kind": "affiliate", "programs": ["amazon"] }
```

- 記事冒頭に「広告・PR」の注記、記事カードに「PR」マークが出て、該当リンクには `rel="sponsored"` が付きます。`ads` が無い記事には何も出ません。
- 企業からの依頼・提供による記事は `"kind": "sponsored"`（`programs` は空でも可）。
- 提携先は `content/ad-programs.json` に登録します（表示名と、アフィリエイトリンクを見分ける URL の正規表現）。Amazon 以外もここに追加するだけで使えます。
- `build.py` は、本文に登録済み提携先のアフィリエイトリンクがあるのに `ads` が無い記事を公開しません（付け忘れ防止）。
- 管理画面（D1）にはまだ `ads` の保存先がありません。`export_from_d1.py` は現在の `posts.json` の `ads` を引き継ぎます。
- 開発用サーバー（8080、ビルド前の content を表示）では、注記の提携先名と `rel="sponsored"` は付きません（`build.py` が書き出す `dist` でのみ付きます）。注記そのものは表示されます。

## お問い合わせフォーム

`contact.html` のフォームは、`_worker.js`（Cloudflare Pages の advanced mode）で受け付け、
Cloudflare Turnstile で迷惑送信を確認したうえで、Google Apps Script（`docs/contact-relay.gs`）経由で
運営者の Gmail に通知します。お問い合わせ内容はサイト側に保存しません。設定が揃うまでは、フォームは自動的に隠れ、
メールアドレスでの案内だけが表示されます。

### 公開前に運営者が行う設定（すべて無料枠。カード登録・有料プランは不要の見込み）

1. **Google Apps Script（中継）**
   - script.google.com で新しいプロジェクトを作り、`docs/contact-relay.gs` の内容を貼り付ける
   - 「プロジェクトの設定 > スクリプト プロパティ」に `RELAY_SECRET`（32文字以上のランダムな文字列）と
     `NOTIFY_TO`（`shienorica.contact@gmail.com`）を設定（必要なら `DAILY_LIMIT`、既定30）
   - 「デプロイ > 新しいデプロイ > ウェブアプリ」：実行ユーザー「自分」、アクセス「全員」でデプロイし、URL を控える
   - 初回は Gmail 送信の権限を許可する
2. **Cloudflare Turnstile**：ダッシュボードでウィジェットを作成（ホスト名 `shienorica.pages.dev`）し、サイトキーとシークレットキーを控える
3. **Cloudflare Pages の Settings > Variables and Secrets**（本番）
   - `TURNSTILE_SITE_KEY`（公開キー）
   - `TURNSTILE_SECRET_KEY`（Encrypt）
   - `CONTACT_RELAY_URL`（Apps Script の URL、Encrypt）
   - `CONTACT_RELAY_SECRET`（`RELAY_SECRET` と同じ値、Encrypt）
   - Cloudflare の資料では、変数はそれを使うデプロイより前に設定しておく必要があります
4. `python scripts/build.py` で `dist/` を作り直し、これまでどおり `dist/` の中身を ZIP でアップロードする
   （`dist/` に ZIP などビルド以外のファイルがあるとビルドが止まるため、先に移動しておく）

### 公開後に確認すること（未確認事項）

- Cloudflare の資料で記述が食い違っている点：Direct Upload の説明では `_worker.js` は「ドラッグ＆ドロップでも利用可」、
  advanced mode の説明では「Git 連携でのデプロイが必要」とある。公開後に `/api/contact-config` が JSON を返すか確認する
  （HTML の 404 が返る場合は Worker が動いていない）
- `_routes.json`（`/api/*` だけ Worker を動かす）が advanced mode でも適用されるかは未確認。適用されない場合でも動作はするが、
  すべての閲覧が Workers の無料枠（1日10万リクエスト）に数えられる
- Apps Script の「アクセス：全員」で匿名の POST を受け付ける動作、および応答のリダイレクトは Google の資料で確認できていない。
  公開後に、フォームから1通テスト送信して Gmail に届くことを確認する
- Gmail（個人アカウント）の Apps Script のメール送信上限は 100通/日（変更される場合あり）

## 将来の管理画面・D1 への移行方針

- 記事のフィールド（slug, title, category, tags, excerpt, cover, date, updated, status, 本文）は
  `docs/d1-schema.sql` のテーブル設計と1対1で対応させています。
- 各ページは `assets/js/data.js` の `BlogData` 経由でのみデータを取得します。
  Pages Functions で `/api/posts`、`/api/posts/:slug`、`/api/categories` を用意し、
  `data.js` の `SOURCE` を `"api"` に切り替えれば、ページ側の修正なしで移行できます。
- 画像は R2、管理画面の認証は Cloudflare Access 等を想定（いずれも未実装）。
- ファイル管理（Claude Code による更新）と管理画面投稿を併用する場合は、
  「ファイル → D1 へのインポートスクリプト」を用意して D1 を正とする運用を推奨します。

## 公開前に必ず行うこと

- `python scripts/build.py` を実行し、`dist/` を表示確認する
- 実際の記事を1件以上追加する（現在の公開記事は0件）

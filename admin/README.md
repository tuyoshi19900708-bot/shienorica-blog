# SHIENORICA 管理画面（第1段階：ローカル検証専用）

公開ブログとは **別の Cloudflare Pages プロジェクト** として設計した管理画面です。
第1段階では PC 上でのみ動かし、Cloudflare へのログイン・DB 作成・デプロイは行いません。

## 方針（第1段階）

| 項目 | 内容 |
|---|---|
| 正本 | `content/posts.json` と Markdown（切り替え前） |
| D1 | ローカル検証用のコピー。`content/` へは書き戻さない |
| 画像 | 既存の `assets/img` 方式。アップロード機能なし（一覧から選ぶだけ） |
| 認証 | 256ビットの管理トークン。サーバーには SHA-256 ハッシュのみ |
| 公開ブログ・dist | 変更しない。`build.py` の許可リストにより admin/ は dist に入らない |

## フォルダー構成

```
admin/
├─ public/            管理画面（HTML/CSS/JS, _headers, robots.txt）※将来この中身だけを公開
├─ functions/api/     Pages Functions の入口（/api/* → lib/app.js）
├─ lib/               API 本体（認証・CSRF・入力検証・記事・カテゴリー・タグ）
├─ migrations/        D1 スキーマ
├─ dev/               ローカル検証用（D1互換レイヤー、ローカルサーバー）※公開しない
├─ scripts/           取り込み・比較用書き出し・混入チェック・トークン作成
├─ tests/             自動テスト
├─ wrangler.toml      Pages 用設定（ダミーの database_id。本番値・秘密情報は書かない）
└─ package.json       依存パッケージなし（"type": "module" のみ）
```

## 使い方（ローカル）

PowerShell で、プロジェクトのフォルダー（`W:\SHIENORICA-Blog`）から実行します。

1. 管理トークンを作る（運営者本人が実行。トークンは1回だけ表示され、ファイルには保存されません）
   ```powershell
   python admin/scripts/make_admin_token.py
   ```
   `admin/.dev.vars` にはハッシュ（`ADMIN_TOKEN_HASH`）だけが保存されます。トークンはパスワード管理アプリ等に保管してください。

2. content/ をローカルDBへ取り込む（一方向。content/ は変更しません）
   ```powershell
   python admin/scripts/import_to_d1.py
   ```
   DB は `%LOCALAPPDATA%\shienorica-admin-dev\state\admin.sqlite`（PC 内）に作られます。NAS 上には作りません。
   検証用にサンプル記事も入れる場合は `--with-samples`（必ず下書き・公開不可で入ります）。

3. ローカルサーバーを起動して、ブラウザで http://localhost:8788/ を開く
   ```powershell
   node admin/dev/server.mjs
   ```

4. D1 の内容を比較用フォルダーへ書き出す（content/ は上書きしません）
   ```powershell
   python admin/scripts/export_from_d1.py
   ```
   `admin/.export/<日時>/report.md` に、ファイル側・D1 側のどちらが変わったか（同一／D1で変更／ファイルで変更／衝突）が出ます。

5. やり直すとき（ローカルDBの初期化）
   ```powershell
   python admin/scripts/reset_local_db.py --yes
   ```

## 画像候補を Wrangler のローカル D1 に取り込む

管理画面の「アイキャッチ画像」「本文に画像を挿入」の候補は、D1 の画像一覧（`media_files`）から表示されます。
`wrangler pages dev` で使うローカル D1 に、`assets/img` の画像一覧を追加する手順です。
（`import_to_d1.py` は Node.js 検証用 DB 専用なので、Wrangler の D1 には反映されません）

### 何が候補になるか

- `assets/img/` の中の、jpg / jpeg / png / webp / gif / svg / avif の画像
- 次のものは **候補にしません**（プレビューに「除外」として理由が出ます）
  - 架空のサンプル画像（`sample-` で始まるもの）と `favicon`
  - ファイル名に空白・日本語・記号などを含むもの、`.` で始まる隠しファイル
  - シンボリックリンク・ジャンクション、中身が拡張子と合わないファイル
  - スクリプトや外部参照を含む SVG など、安全と判断できない SVG
  - 大文字小文字だけが違う同名ファイル

### 手順

1. 新しい画像を使う場合は、`assets/img/` に半角英数字の名前（例: `trip-2026-kyoto.jpg`）で置きます。

2. **プレビュー**（読み取り専用。何も変更しません）
   ```powershell
   python admin/scripts/import_media_wrangler.py
   ```
   次の内容が表示されます。
   - 対象DB（取り込み先のファイルの場所）
   - 追加予定 / 登録済み（変更しない）/ 除外（理由つき）/ ファイル不在（DB にだけある。削除しない）
   - **計画番号**（16桁）

3. 内容に問題がなければ、`wrangler pages dev` を **止めてから**、表示された計画番号で追加します。
   ```powershell
   python admin/scripts/import_media_wrangler.py --apply --plan <計画番号>
   ```
   - プレビューの後に画像や DB が変わっていた場合は、安全のため中止されます。もう一度プレビューからやり直してください。
   - 追加だけを行い、既存の行の変更・削除はしません。
   - 元に戻すための SQL が `%LOCALAPPDATA%\shienorica-admin-dev\media-import\rollback-*.sql` に保存されます（自動では実行されません）。

4. `wrangler pages dev` を起動し直し、管理画面のページを再読み込みすると、画像候補に表示されます。

`wrangler pages dev` を `--persist-to` で別の場所に保存している場合は、プレビュー・追加の両方に同じ `--persist-to` を付けてください（既定は `%LOCALAPPDATA%\shienorica-admin-dev\wrangler`）。

## 既存の記事・カテゴリー・タグを Wrangler のローカル D1 に移行する

`content/` にある正式記事・カテゴリー・タグを、`wrangler pages dev` で使うローカル D1 に **追加だけ** で移します。
`content/` は変更しません（引き続き正本です）。公開サイトへの反映や、本人承認の記録は行いません。

### 移行されるもの・されないもの

| 移行する | 移行しない・変更しない |
|---|---|
| 正式記事（`isSample` でないもの）と、その記事のタグ | 架空のサンプル記事 |
| `content/categories.json` のカテゴリー | D1 にすでにある記事・カテゴリー（テスト記事など）、画像一覧 |

D1 に同じ slug があって内容が違う場合は「競合」として止まり、上書きしません。

### 手順

1. **画像を先に取り込んでおく**：記事のアイキャッチ画像が D1 の画像一覧にない場合は移行できません。
   先に「画像候補を Wrangler のローカル D1 に取り込む」の手順を済ませてください。

2. **プレビュー**（読み取り専用。何も変更しません）
   ```powershell
   python admin/scripts/migrate_content_wrangler.py
   ```
   表示される内容：対象DB / 追加予定（カテゴリー・記事・タグ）/ 登録済み / 除外（サンプル記事）/ 競合 / 参照関係（カテゴリー・画像）/ **計画番号**

3. **`wrangler pages dev` を止める**（起動中は安全のため実行できません）

4. **移行**（プレビューで確認した計画番号を指定）
   ```powershell
   python admin/scripts/migrate_content_wrangler.py --apply --plan <計画番号>
   ```
   自動で次のことを行います。
   - プレビューを計算し直し、内容が違えば中止
   - D1 の保存フォルダー全体をバックアップし、全テーブルが一致することを確認
     （`%LOCALAPPDATA%\shienorica-admin-dev\backups\<日時>-<計画番号>\`）
   - 追加だけの SQL を1回で実行（途中で失敗した場合は全体が取り消され、D1 は変わりません）
   - 件数・本文・カテゴリー・タグ・画像参照・既存データが変わっていないことを検証
   - 元に戻すための SQL を保存（`%LOCALAPPDATA%\shienorica-admin-dev\content-migration\rollback-*.sql`。自動では実行しません）

5. `wrangler pages dev` を起動し直し、管理画面を再読み込みして、記事・カテゴリーを確認します。

### 元に戻したいとき

- **追加した行だけを消す**：`wrangler pages dev` を止めて、保存されたロールバック SQL を実行します。
  移行後に編集した記事（版が上がったもの）と、使用中のカテゴリーは消しません。
  ```powershell
  npx wrangler d1 execute shienorica-admin-local --local --persist-to "$env:LOCALAPPDATA\shienorica-admin-dev\wrangler" --file "<rollback-…sql のパス>"
  ```
  （`admin` フォルダーで実行してください）
- **移行前の状態に丸ごと戻す**：`wrangler pages dev` を止め、
  `%LOCALAPPDATA%\shienorica-admin-dev\wrangler` フォルダーを別名に変えてから、
  バックアップフォルダーを `wrangler` という名前でコピーして戻します。

## 広告・PR表示の設定

記事の編集画面の「広告・PR表示」で、記事ごとに広告区分と提携先を設定できます。

| 広告区分 | 使う場面 | 公開サイトの表示 |
|---|---|---|
| なし（既定） | 広告を含まない記事 | 何も表示しない |
| アフィリエイト | Amazon などのアフィリエイトリンクを含む記事。提携先を1つ以上選ぶ | 記事冒頭に「広告・PR」、記事カードに「PR」。該当リンクに `rel="sponsored"` |
| 企業PR | 企業・団体からの依頼や商品提供による記事 | 記事冒頭に「広告・PR」、記事カードに「PR」 |

- 記事一覧では、広告ありの記事に「PR」の印が付きます。プレビューにも同じ表示が出ます（保存はされません）。
- 下書きは広告設定なしでも保存できます。**公開する（公開中の記事を保存する）ときは**、本文に登録済み提携先のアフィリエイトリンクがあるのに広告設定が無いと保存できません（`scripts/build.py` と同じ確認）。
- 提携先の一覧は `content/ad-programs.json`（公開サイト）と `admin/lib/ad-programs.js`（管理画面）の2か所にあります。
  追加するときは両方に同じ内容を書いてください（自動テストで一致を確認しています）。
- D1 には `posts.ads_json` 列（JSON 文字列。`NULL` = 広告なし）として保存します。取り込み（`import_to_d1.py`・`migrate_content_wrangler.py`）と
  書き出し（`export_from_d1.py`）でも引き継がれます。古い D1（列なし）から書き出す場合は、現在の `content/posts.json` の設定を引き継ぎます。

### Wrangler のローカル D1 に広告設定の列を追加する（0002_post_ads.sql）

`wrangler pages dev` で使うローカル D1 に、まだ適用していないマイグレーションを適用します（ローカル専用。本番 D1 には接続しません）。
既存の記事は「広告なし」（`NULL`）のまま変わりません。

1. **プレビュー**（読み取り専用。何も変更しません）
   ```powershell
   python admin/scripts/apply_migrations_wrangler.py
   ```
   対象DB・適用済み/未適用のマイグレーション・現在の件数・**計画番号**が表示されます。
2. **`wrangler pages dev` を止める**（起動中は安全のため実行できません）
3. **適用**（プレビューで確認した計画番号を指定）
   ```powershell
   python admin/scripts/apply_migrations_wrangler.py --apply --plan <計画番号>
   ```
   適用前に D1 の保存フォルダー全体を `%LOCALAPPDATA%\shienorica-admin-dev\backups\<日時>-migrate-<計画番号>\` へバックアップし、
   適用後に「既存の全テーブル・既存の列が変わっていない」「追加した列がすべて NULL」であることを確認します。
4. `wrangler pages dev` を起動し直し、管理画面を再読み込みします。

**元に戻すとき**（`wrangler pages dev` を止めてから）
```powershell
python admin/scripts/apply_migrations_wrangler.py --restore "<バックアップフォルダー>"
```
現在のフォルダーは削除せず `wrangler.before-restore-<日時>` という名前で残し、バックアップを書き戻して内容の一致を確認します。

## サイトプレビュー

記事を公開前に、公開サイトと同じデザインで確認できます。**プレビューしても保存・公開・送信はされません。**

- **メニュー「サイトプレビュー」**：保存済みの記事（下書き・公開・非公開）を選んで確認します。
- **編集画面の「プレビュー」ボタン**：入力中（未保存）のタイトル・要約・本文・カテゴリー・画像・タグをそのまま確認します。
  閉じると編集画面に戻り、入力内容も「未保存」の状態もそのまま残ります。
- 「記事詳細 / 記事カード」「PC / スマートフォン」を切り替えられます。
- 下書き・非公開の記事には「未公開プレビュー」と表示されます。
- 「公開サイトを別タブで開く」のリンク先は `PUBLIC_SITE_URL`（`wrangler.toml` の `[vars]`。秘密情報ではありません）です。

### 公開サイトのデザインや画像を変えたとき

プレビューは、公開サイトの CSS・表示処理・画像を管理画面にコピーして使っています。
公開サイトの `assets/css`・`assets/js`・`post.html`・`index.html`・`assets/img` を変えたら、次を実行してください
（`admin/public/preview/` と `admin/public/_headers` の CSP 行だけを書き換えます。公開サイトのファイルは読むだけです）。

```powershell
python admin/scripts/sync_preview_assets.py
```

同期できているかの確認だけなら `--check` を付けます（自動テストでも確認しています）。

**同期のあとは `wrangler pages dev` を再起動してください。** Wrangler は `_headers`（CSP）を起動時にだけ読み込みます。
再起動しないと、新しいプレビュー用ファイルが古い CSP に止められ、プレビューが「読み込み中…」のまま止まります
（管理画面にも「プレビューを表示できませんでした…再起動してください」と表示されます）。再起動後、管理画面を再読み込みしてください。

### 安全のしくみ（概要）

- プレビューは `sandbox="allow-scripts"` の iframe の中で動きます（`allow-same-origin` 等は付けません）。
  iframe はどこの origin にも属さないため、Cookie・API・管理画面の内容に触れられません。
- iframe には記事データを含まない骨組みだけを入れ、記事データは自分で作った iframe にだけ `postMessage` で渡します（合言葉と送信元を確認）。
- iframe 内の CSP は、埋め込んだ公開サイトの CSS・表示処理（ハッシュで指定）だけを許可し、外部への接続・画像の読み込みはすべて禁止しています。
  画像は管理画面が読み込んで `data:` 画像として渡します。記事内の外部画像は読み込まず、リンクを押しても移動しません。

## 自動テスト

```powershell
python admin/tests/run_all.py
```

テストはダミートークン（`TEST_ONLY_DUMMY`）で認証を検証します。本物のトークンは使いません。
`admin/.dev.vars` があってもテストは影響を受けません（読み込まない設定で起動します）。

## セキュリティの要点

- ログイン：トークンの SHA-256 を一定時間比較。IP ごと15分で5回、全体で1時間に30回失敗するとロック
- セッション：`__Host-shn_session`（HttpOnly / Secure / SameSite=Strict）。DB には ID のハッシュのみ。24時間無操作・7日で失効
- CSRF：書き込みは Origin 完全一致 + `application/json` + `X-CSRF-Token` の3つを必須
- 管理 API：許可リスト方式のルーター。ログイン以外はすべてセッション確認
- 完全削除：ゴミ箱の記事のみ、ログインから15分以内のみ
- サンプル記事：API と DB 制約の両方で公開不可
- 同時編集：version による楽観ロック（409 で保存中止、上書きしない）

## 第1段階の制約・未確認事項

- **Wrangler は未導入**のため、Cloudflare 実行環境（workerd / `wrangler pages dev`）での動作は未確認です。
  ローカルでは Node.js 標準の `node:sqlite` で D1 の API を再現して検証しています（`dev/d1-shim.mjs`）。
- Cloudflare Access・D1・Pages Functions の無料枠、カード登録の要否、デプロイ方法は公式確認前のため未確認です。
- 無料プランの CPU 時間制限での動作は未確認です（トークン照合は SHA-256 1回のため軽量な設計）。

-- SHIENORICA 管理画面 D1 スキーマ（第1段階：ローカル検証用）
-- 正本は content/posts.json と Markdown。D1 はローカル検証用のコピー。
-- 画像は assets/img 方式を維持するため、画像本体は保存しない（パス一覧のみ）。

CREATE TABLE categories (
  slug        TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sort_order  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE posts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  slug        TEXT NOT NULL UNIQUE,
  title       TEXT NOT NULL,
  category    TEXT NOT NULL REFERENCES categories(slug),
  excerpt     TEXT NOT NULL DEFAULT '',
  cover       TEXT NOT NULL,
  body_md     TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'private')),
  is_sample   INTEGER NOT NULL DEFAULT 0 CHECK (is_sample IN (0, 1)),
  date        TEXT NOT NULL,
  updated     TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  edit_token  TEXT NOT NULL DEFAULT '',
  deleted_at  INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  -- 架空のサンプル記事は、DB の制約としても公開状態にできない
  CHECK (NOT (is_sample = 1 AND status = 'published'))
);
CREATE INDEX idx_posts_list ON posts (deleted_at, status, date DESC);

CREATE TABLE post_tags (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  tag     TEXT NOT NULL,
  PRIMARY KEY (post_id, tag)
);
CREATE INDEX idx_post_tags_tag ON post_tags (tag);

-- assets/img に存在する画像パスの一覧（取り込み時に作成。画像本体は持たない）
CREATE TABLE media_files (
  path TEXT PRIMARY KEY
);

-- セッション：Cookie の値そのものは保存せず SHA-256 ハッシュのみ保存
CREATE TABLE sessions (
  id_hash    TEXT PRIMARY KEY,
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  auth_at    INTEGER NOT NULL
);

-- ログイン試行（IP はハッシュ化して保存）
CREATE TABLE login_attempts (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ip_hash TEXT NOT NULL,
  at      INTEGER NOT NULL,
  success INTEGER NOT NULL
);
CREATE INDEX idx_login_ip ON login_attempts (ip_hash, at);
CREATE INDEX idx_login_at ON login_attempts (at);

CREATE TABLE audit_log (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     INTEGER NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT ''
);

CREATE TABLE sync_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

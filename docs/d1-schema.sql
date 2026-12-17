-- SHIENORICA: 将来の Cloudflare D1 移行用テーブル設計案（現時点では未使用・未作成）
-- content/posts.json / content/categories.json のフィールドと対応しています。

CREATE TABLE IF NOT EXISTS categories (
  slug        TEXT PRIMARY KEY,           -- photo, travel, diy, gadget, appdev, etsy
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sort_order  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS posts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  slug        TEXT NOT NULL UNIQUE,
  title       TEXT NOT NULL,
  category    TEXT NOT NULL REFERENCES categories(slug),
  excerpt     TEXT NOT NULL DEFAULT '',
  cover       TEXT NOT NULL DEFAULT '',   -- 将来は R2 の公開URL
  body_md     TEXT NOT NULL DEFAULT '',   -- content/posts/*.md の中身
  status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  is_sample   INTEGER NOT NULL DEFAULT 0,
  date        TEXT NOT NULL,              -- 公開日 YYYY-MM-DD
  updated     TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS post_tags (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  tag     TEXT NOT NULL,
  PRIMARY KEY (post_id, tag)
);

CREATE INDEX IF NOT EXISTS idx_posts_status_date ON posts(status, date DESC);
CREATE INDEX IF NOT EXISTS idx_posts_category ON posts(category, date DESC);

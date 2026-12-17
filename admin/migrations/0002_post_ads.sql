-- 広告・PR表示（記事ごとの広告区分と提携先）
-- 値は JSON 文字列：{"kind":"affiliate"|"sponsored","programs":["amazon", ...]}
-- NULL = 広告なし。既存の記事はすべて NULL（広告なし）のまま変わらない。
-- 追加だけの変更（既存の列・行は変更しない）。
ALTER TABLE posts ADD COLUMN ads_json TEXT DEFAULT NULL;

// カテゴリー・タグ・画像一覧の API
import { ApiError, json, readJson, nowSec, audit } from './http.js';
import { LIMITS, validateTagName } from './validate.js';

const CAT_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function validateCategory(input, { requireSlug }) {
  const errors = {};
  const out = {};
  if (requireSlug) {
    out.slug = typeof input.slug === 'string' ? input.slug.trim() : '';
    if (!out.slug || out.slug.length > LIMITS.catSlug || !CAT_SLUG_RE.test(out.slug)) errors.slug = `半角英小文字・数字・ハイフンで${LIMITS.catSlug}文字以内`;
  }
  out.name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!out.name || out.name.length > LIMITS.catName) errors.name = `1〜${LIMITS.catName}文字で入力してください`;
  out.description = typeof input.description === 'string' ? input.description.trim() : '';
  if (out.description.length > LIMITS.catDesc) errors.description = `${LIMITS.catDesc}文字以内で入力してください`;
  if (Object.keys(errors).length) throw new ApiError(422, 'validation_failed', '入力内容を確認してください', { fields: errors });
  return out;
}

export async function listCategories({ env }) {
  const r = await env.DB.prepare(`SELECT c.slug, c.name, c.description, c.sort_order,
      (SELECT COUNT(*) FROM posts p WHERE p.category = c.slug AND p.deleted_at IS NULL) AS count
      FROM categories c ORDER BY c.sort_order, c.slug`).all();
  return json({ categories: r.results });
}

export async function createCategory({ request, env }) {
  const v = validateCategory(await readJson(request), { requireSlug: true });
  const exists = await env.DB.prepare('SELECT 1 FROM categories WHERE slug = ?').bind(v.slug).first();
  if (exists) throw new ApiError(409, 'category_exists', 'このカテゴリー slug はすでにあります', { fields: { slug: 'すでに使われています' } });
  await env.DB.batch([
    env.DB.prepare('INSERT INTO categories (slug, name, description, sort_order) VALUES (?, ?, ?, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM categories))')
      .bind(v.slug, v.name, v.description),
    audit(env, 'category_create', v.slug),
  ]);
  return json({ ok: true }, 201);
}

export async function updateCategory({ request, env, params }) {
  const v = validateCategory(await readJson(request), { requireSlug: false });
  const res = await env.DB.prepare('UPDATE categories SET name = ?, description = ? WHERE slug = ?').bind(v.name, v.description, params.slug).run();
  if (res.meta.changes !== 1) throw new ApiError(404, 'not_found', 'カテゴリーが見つかりません');
  await audit(env, 'category_update', params.slug).run();
  return json({ ok: true });
}

export async function deleteCategory({ env, params }) {
  const used = await env.DB.prepare('SELECT COUNT(*) AS n FROM posts WHERE category = ?').bind(params.slug).first();
  if (used.n > 0) throw new ApiError(409, 'category_in_use', `このカテゴリーは ${used.n} 件の記事（ゴミ箱を含む）で使われているため削除できません`);
  const res = await env.DB.prepare('DELETE FROM categories WHERE slug = ?').bind(params.slug).run();
  if (res.meta.changes !== 1) throw new ApiError(404, 'not_found', 'カテゴリーが見つかりません');
  await audit(env, 'category_delete', params.slug).run();
  return json({ ok: true });
}

export async function listTags({ env }) {
  const r = await env.DB.prepare(`SELECT t.tag AS tag, COUNT(*) AS count FROM post_tags t
      JOIN posts p ON p.id = t.post_id WHERE p.deleted_at IS NULL
      GROUP BY t.tag ORDER BY count DESC, t.tag`).all();
  return json({ tags: r.results });
}

/** タグ名の変更。影響する記事の version を上げ、編集中の画面との競合を検出できるようにする */
export async function renameTag({ request, env }) {
  const input = await readJson(request);
  const from = typeof input.from === 'string' ? input.from.trim() : '';
  const to = validateTagName(input.to);
  if (!from) throw new ApiError(422, 'validation_failed', '入力内容を確認してください', { fields: { from: '変更前のタグを指定してください' } });
  if (from === to) throw new ApiError(422, 'validation_failed', '入力内容を確認してください', { fields: { to: '同じ名前です' } });
  const exists = await env.DB.prepare('SELECT 1 FROM post_tags WHERE tag = ?').bind(from).first();
  if (!exists) throw new ApiError(404, 'not_found', 'タグが見つかりません');
  await env.DB.batch([
    env.DB.prepare('UPDATE posts SET version = version + 1, updated_at = ? WHERE id IN (SELECT post_id FROM post_tags WHERE tag = ?)').bind(nowSec(), from),
    env.DB.prepare('INSERT OR IGNORE INTO post_tags (post_id, tag) SELECT post_id, ? FROM post_tags WHERE tag = ?').bind(to, from),
    env.DB.prepare('DELETE FROM post_tags WHERE tag = ?').bind(from),
    audit(env, 'tag_rename', from, to),
  ]);
  return json({ ok: true });
}

export async function deleteTag({ request, env }) {
  const input = await readJson(request);
  const tag = typeof input.tag === 'string' ? input.tag.trim() : '';
  const exists = tag && await env.DB.prepare('SELECT 1 FROM post_tags WHERE tag = ?').bind(tag).first();
  if (!exists) throw new ApiError(404, 'not_found', 'タグが見つかりません');
  await env.DB.batch([
    env.DB.prepare('UPDATE posts SET version = version + 1, updated_at = ? WHERE id IN (SELECT post_id FROM post_tags WHERE tag = ?)').bind(nowSec(), tag),
    env.DB.prepare('DELETE FROM post_tags WHERE tag = ?').bind(tag),
    audit(env, 'tag_delete', tag),
  ]);
  return json({ ok: true });
}

export async function listMedia({ env }) {
  const r = await env.DB.prepare('SELECT path FROM media_files ORDER BY path').all();
  return json({ media: r.results.map((x) => x.path) });
}

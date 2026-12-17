// 記事 API：一覧・取得・作成・編集・状態変更・ゴミ箱・完全削除
// 同時編集の競合は version（楽観ロック）で検出し、409 を返す。
// タグの更新は edit_token（リクエストごとの乱数）で、記事本体の更新に成功した場合だけ反映する。
import { ApiError, json, readJson, nowSec, todayJst, audit } from './http.js';
import { validatePost, parseAdsJson, adsMissingError } from './validate.js';
import { requireRecentAuth } from './auth.js';

const STATUSES = ['draft', 'published', 'private'];

export async function loadRefs(env) {
  const [cats, media] = await env.DB.batch([
    env.DB.prepare('SELECT slug FROM categories'),
    env.DB.prepare('SELECT path FROM media_files'),
  ]);
  return {
    categories: new Set(cats.results.map((r) => r.slug)),
    media: new Set(media.results.map((r) => r.path)),
  };
}

async function tagsOf(env, postId) {
  const r = await env.DB.prepare('SELECT tag FROM post_tags WHERE post_id = ? ORDER BY rowid').bind(postId).all();
  return r.results.map((x) => x.tag);
}

function toPost(row, tags) {
  return {
    slug: row.slug,
    title: row.title,
    category: row.category,
    excerpt: row.excerpt,
    cover: row.cover,
    body: row.body_md,
    status: row.status,
    isSample: row.is_sample === 1,
    date: row.date,
    updated: row.updated,
    version: row.version,
    deletedAt: row.deleted_at,
    ads: parseAdsJson(row.ads_json),
    tags,
  };
}

async function fetchPost(env, slug) {
  const row = await env.DB.prepare('SELECT * FROM posts WHERE slug = ?').bind(slug).first();
  if (!row) return null;
  return toPost(row, await tagsOf(env, row.id));
}

/** 広告設定を DB に保存する形（JSON 文字列）にする。広告なしは NULL */
function adsJson(ads) {
  return ads ? JSON.stringify({ kind: ads.kind, programs: ads.programs }) : null;
}

function requireVersion(input) {
  if (!Number.isInteger(input.version) || input.version < 1) {
    throw new ApiError(422, 'validation_failed', '入力内容を確認してください', { fields: { version: 'version が必要です' } });
  }
  return input.version;
}

/** 更新が 0 件だった理由を判定して適切なエラーを投げる */
async function explainNoChange(env, slug, { expectTrash = false } = {}) {
  const row = await env.DB.prepare('SELECT version, deleted_at FROM posts WHERE slug = ?').bind(slug).first();
  if (!row) throw new ApiError(404, 'not_found', '記事が見つかりません');
  if (!expectTrash && row.deleted_at != null) throw new ApiError(409, 'in_trash', 'この記事はゴミ箱にあります');
  if (expectTrash && row.deleted_at == null) throw new ApiError(409, 'not_in_trash', 'この記事はゴミ箱にありません');
  throw new ApiError(409, 'version_conflict', 'ほかの画面で更新されています。最新の内容を読み込んでください', { currentVersion: row.version });
}

function tagStatements(env, slug, editToken, tags) {
  const stmts = [
    env.DB.prepare('DELETE FROM post_tags WHERE post_id = (SELECT id FROM posts WHERE slug = ? AND edit_token = ?)').bind(slug, editToken),
  ];
  for (const tag of tags) {
    stmts.push(env.DB.prepare('INSERT OR IGNORE INTO post_tags (post_id, tag) SELECT id, ? FROM posts WHERE slug = ? AND edit_token = ?').bind(tag, slug, editToken));
  }
  return stmts;
}

export async function list({ env, url }) {
  const status = url.searchParams.get('status') || 'all';
  const trash = url.searchParams.get('trash') === '1';
  if (status !== 'all' && !STATUSES.includes(status)) {
    throw new ApiError(422, 'validation_failed', '状態の指定が正しくありません');
  }
  let sql = `SELECT slug, title, category, status, is_sample, date, updated, version, deleted_at, cover, ads_json
             FROM posts WHERE deleted_at IS ${trash ? 'NOT NULL' : 'NULL'}`;
  const binds = [];
  if (status !== 'all') { sql += ' AND status = ?'; binds.push(status); }
  sql += ' ORDER BY date DESC, id DESC';
  const r = await env.DB.prepare(sql).bind(...binds).all();
  return json({
    posts: r.results.map((row) => ({
      slug: row.slug, title: row.title, category: row.category, status: row.status,
      isSample: row.is_sample === 1, date: row.date, updated: row.updated,
      version: row.version, deletedAt: row.deleted_at, cover: row.cover,
      hasAds: row.ads_json != null && row.ads_json !== '',
    })),
  });
}

export async function get({ env, params }) {
  const post = await fetchPost(env, params.slug);
  if (!post) throw new ApiError(404, 'not_found', '記事が見つかりません');
  return json({ post });
}

export async function create({ request, env }) {
  const input = await readJson(request);
  const status = input.status == null ? 'draft' : input.status;
  if (status !== 'draft' && status !== 'published') {
    throw new ApiError(422, 'validation_failed', '入力内容を確認してください', { fields: { status: '新規作成時は「下書き」か「公開」を選んでください' } });
  }
  const refs = await loadRefs(env);
  // 下書きはアイキャッチ画像なしで保存できる。公開として作成する場合は必須
  const v = validatePost(input, refs, { requireSlug: true, requireCover: status === 'published' });
  const exists = await env.DB.prepare('SELECT 1 FROM posts WHERE slug = ?').bind(v.slug).first();
  if (exists) throw new ApiError(409, 'slug_exists', 'この slug はすでに使われています（ゴミ箱の記事を含む）', { fields: { slug: 'この slug はすでに使われています' } });

  const t = nowSec();
  const editToken = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO posts (slug, title, category, excerpt, cover, body_md, status, is_sample, date, updated, version, edit_token, created_at, updated_at, ads_json)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, ?, ?, ?, ?)`)
      .bind(v.slug, v.title, v.category, v.excerpt, v.cover, v.body, status, v.date, todayJst(), editToken, t, t, adsJson(v.ads)),
    ...tagStatements(env, v.slug, editToken, v.tags),
    audit(env, 'post_create', v.slug, status),
  ]);
  return json({ ok: true, post: await fetchPost(env, v.slug) }, 201);
}

export async function update({ request, env, params }) {
  const input = await readJson(request);
  const version = requireVersion(input);
  if (input.slug != null && input.slug !== params.slug) {
    throw new ApiError(422, 'validation_failed', '入力内容を確認してください', { fields: { slug: 'slug は変更できません' } });
  }
  const current = await env.DB.prepare('SELECT status, ads_json FROM posts WHERE slug = ?').bind(params.slug).first();
  if (!current) throw new ApiError(404, 'not_found', '記事が見つかりません');
  const refs = await loadRefs(env);
  // 公開中の記事はアイキャッチ画像を外せない。下書き・非公開は画像なしを許可
  const v = validatePost(input, refs, { requireSlug: false, requireCover: current.status === 'published' });
  if (!v.adsGiven && current.status === 'published') {
    // ads を送らない保存（変更しない）でも、公開中の記事の付け忘れは止める
    const e = adsMissingError(v.body, parseAdsJson(current.ads_json));
    if (e) throw new ApiError(422, 'validation_failed', '入力内容を確認してください', { fields: { ads: e } });
  }
  const editToken = crypto.randomUUID();
  const t = nowSec();
  const res = await env.DB.batch([
    // 読み取り後に別の画面で公開された場合に備え、SQL でも「公開中なのに画像なし」を防ぐ
    // ads_json：ads を送った場合だけ書き換える（送らなければ今の設定を残す）
    env.DB.prepare(`UPDATE posts SET title = ?, category = ?, excerpt = ?, cover = ?, body_md = ?, date = ?, updated = ?,
                    version = version + 1, edit_token = ?, updated_at = ?,
                    ads_json = CASE WHEN ? = 1 THEN ? ELSE ads_json END
                    WHERE slug = ? AND version = ? AND deleted_at IS NULL AND NOT (status = 'published' AND ? = '')`)
      .bind(v.title, v.category, v.excerpt, v.cover, v.body, v.date, todayJst(), editToken, t,
        v.adsGiven ? 1 : 0, adsJson(v.ads), params.slug, version, v.cover),
    ...tagStatements(env, params.slug, editToken, v.tags),
  ]);
  if (res[0].meta.changes !== 1) await explainNoChange(env, params.slug);
  await audit(env, 'post_update', params.slug).run();
  return json({ ok: true, post: await fetchPost(env, params.slug) });
}

export async function setStatus({ request, env, params }) {
  const input = await readJson(request);
  const version = requireVersion(input);
  const status = input.status;
  if (!STATUSES.includes(status)) {
    throw new ApiError(422, 'validation_failed', '入力内容を確認してください', { fields: { status: '状態は「下書き」「公開」「非公開」のいずれかです' } });
  }
  const row = await env.DB.prepare('SELECT * FROM posts WHERE slug = ?').bind(params.slug).first();
  if (!row) throw new ApiError(404, 'not_found', '記事が見つかりません');
  if (row.deleted_at != null) throw new ApiError(409, 'in_trash', 'この記事はゴミ箱にあります');
  if (status === 'published') {
    if (row.is_sample === 1) throw new ApiError(422, 'sample_not_publishable', '架空のサンプル記事は公開できません');
    // 公開前に、保存済みの内容が現在のルールを満たすか再確認（アイキャッチ必須・画像の削除などに備える）
    const refs = await loadRefs(env);
    validatePost({ ...toPost(row, await tagsOf(env, row.id)) }, refs, { requireSlug: false, requireCover: true });
  }
  const res = await env.DB.prepare(`UPDATE posts SET status = ?, version = version + 1, edit_token = ?, updated_at = ?
      WHERE slug = ? AND version = ? AND deleted_at IS NULL AND NOT (is_sample = 1 AND ? = 'published')
        AND NOT (? = 'published' AND cover = '')`)
    .bind(status, crypto.randomUUID(), nowSec(), params.slug, version, status, status).run();
  if (res.meta.changes !== 1) await explainNoChange(env, params.slug);
  await audit(env, 'post_status', params.slug, status).run();
  return json({ ok: true, post: await fetchPost(env, params.slug) });
}

export async function trash({ request, env, params }) {
  const version = requireVersion(await readJson(request));
  const res = await env.DB.prepare(`UPDATE posts SET deleted_at = ?, version = version + 1, updated_at = ?
      WHERE slug = ? AND version = ? AND deleted_at IS NULL`)
    .bind(nowSec(), nowSec(), params.slug, version).run();
  if (res.meta.changes !== 1) await explainNoChange(env, params.slug);
  await audit(env, 'post_trash', params.slug).run();
  return json({ ok: true, post: await fetchPost(env, params.slug) });
}

/** ゴミ箱から戻すと、安全のため必ず「下書き」になる */
export async function restore({ request, env, params }) {
  const version = requireVersion(await readJson(request));
  const res = await env.DB.prepare(`UPDATE posts SET deleted_at = NULL, status = 'draft', version = version + 1, updated_at = ?
      WHERE slug = ? AND version = ? AND deleted_at IS NOT NULL`)
    .bind(nowSec(), params.slug, version).run();
  if (res.meta.changes !== 1) await explainNoChange(env, params.slug, { expectTrash: true });
  await audit(env, 'post_restore', params.slug).run();
  return json({ ok: true, post: await fetchPost(env, params.slug) });
}

/** 完全削除：ゴミ箱にある記事のみ・ログインから一定時間以内のみ */
export async function destroy({ request, env, params, session }) {
  const version = requireVersion(await readJson(request));
  requireRecentAuth(session, env);
  const res = await env.DB.batch([
    env.DB.prepare('DELETE FROM post_tags WHERE post_id = (SELECT id FROM posts WHERE slug = ? AND version = ? AND deleted_at IS NOT NULL)').bind(params.slug, version),
    env.DB.prepare('DELETE FROM posts WHERE slug = ? AND version = ? AND deleted_at IS NOT NULL').bind(params.slug, version),
  ]);
  if (res[1].meta.changes !== 1) await explainNoChange(env, params.slug, { expectTrash: true });
  await audit(env, 'post_destroy', params.slug).run();
  return json({ ok: true });
}

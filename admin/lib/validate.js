// 入力検証：scripts/build.py の公開安全ルールと同じ基準に合わせています。
//  - slug は半角英小文字・数字・ハイフン
//  - カテゴリーは登録済みのもののみ
//  - 日付は YYYY-MM-DD の実在日
//  - 画像は assets/img/ 内の既存ファイル（外部 http(s) は build.py と同様に許可）
//  - サンプル記事（is_sample）は公開不可（posts.js / DB 制約で実施）
import { ApiError } from './http.js';
import { AD_PROGRAMS, AD_KINDS, detectAdPrograms } from './ad-programs.js';

export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IMG_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.svg', '.avif'];
const MD_IMAGE_RE = /!\[[^\]]*\]\(([^)\s]+)\)/g;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export const LIMITS = { slug: 80, title: 120, excerpt: 300, body: 200000, tag: 30, tags: 10, catSlug: 40, catName: 30, catDesc: 200 };

export function isValidDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** 画像参照を検証し、問題があればメッセージを返す（問題なしは null） */
export function imageRefError(ref, media) {
  if (/^https?:\/\/[^\s"'<>]+$/i.test(ref)) return null;
  if (ref.includes(':') || ref.startsWith('/') || ref.includes('\\') || ref.split('/').includes('..')) {
    return '画像は assets/img/ からの相対パスで指定してください';
  }
  if (!ref.startsWith('assets/img/')) return '画像は assets/img/ 内のファイルを指定してください';
  const lower = ref.toLowerCase();
  if (!IMG_EXT.some((e) => lower.endsWith(e))) return '対応していない画像形式です';
  if (!media.has(ref)) return `画像が見つかりません: ${ref}（assets/img に追加してから取り込み直してください）`;
  return null;
}

export function normalizeTags(value, errors) {
  let list = [];
  if (Array.isArray(value)) list = value;
  else if (typeof value === 'string') list = value.split(/[,、]/);
  else if (value != null) { errors.tags = 'タグの形式が正しくありません'; return []; }
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') { errors.tags = 'タグの形式が正しくありません'; return []; }
    const t = raw.trim();
    if (!t) continue;
    if (t.length > LIMITS.tag || CONTROL_RE.test(t)) { errors.tags = `タグは1つ${LIMITS.tag}文字以内で入力してください`; return []; }
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > LIMITS.tags) errors.tags = `タグは${LIMITS.tags}個までです`;
  return out;
}

export function validateTagName(value) {
  const errors = {};
  const tags = normalizeTags([value], errors);
  if (errors.tags || tags.length !== 1) throw new ApiError(422, 'validation_failed', '入力内容を確認してください', { fields: { tag: errors.tags || 'タグを入力してください' } });
  return tags[0];
}

/**
 * 広告・PR表示の設定を検証して正規化する。
 * null / undefined / {kind:"none"} → null（広告なし）。それ以外は {kind, programs}。
 */
export function normalizeAds(value, errors) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) { errors.ads = '広告設定の形式が正しくありません'; return null; }
  if (value.kind === 'none') return null;
  const unknown = Object.keys(value).filter((k) => k !== 'kind' && k !== 'programs');
  if (unknown.length) { errors.ads = '広告設定の形式が正しくありません'; return null; }
  if (!AD_KINDS.includes(value.kind)) { errors.ads = '広告区分は「なし」「アフィリエイト」「企業PR」から選んでください'; return null; }
  const programs = value.programs == null ? [] : value.programs;
  if (!Array.isArray(programs) || !programs.every((p) => typeof p === 'string') || new Set(programs).size !== programs.length) {
    errors.ads = '提携先の形式が正しくありません'; return null;
  }
  const bad = programs.find((p) => !Object.prototype.hasOwnProperty.call(AD_PROGRAMS, p));
  if (bad) { errors.ads = `登録されていない提携先です: ${bad}`; return null; }
  if (value.kind === 'affiliate' && !programs.length) { errors.ads = 'アフィリエイトの場合は提携先を1つ以上選んでください'; return null; }
  // 並び順は提携先一覧の順にそろえる（同じ設定なら同じ値になるように）
  const ordered = Object.keys(AD_PROGRAMS).filter((p) => programs.includes(p));
  return { kind: value.kind, programs: ordered };
}

/**
 * 公開時の確認：本文にアフィリエイトリンクがあるのに広告設定が無い（または提携先が足りない）場合のエラー文。問題なしは null。
 * build.py と同じ基準（公開記事はこの確認に通らないとビルドできない）。
 */
export function adsMissingError(body, ads) {
  const found = detectAdPrograms(body);
  const declared = new Set(ads ? ads.programs : []);
  const missing = [...found].filter((p) => !declared.has(p));
  if (!missing.length) return null;
  return `本文にアフィリエイトリンク（${missing.map((p) => AD_PROGRAMS[p].name).join('、')}）があります。広告区分を「アフィリエイト」にして提携先を選んでください`;
}

/** DB の ads_json を読み取る。壊れた値は null（広告なし扱い）にせず、例外にして気付けるようにする */
export function parseAdsJson(text) {
  if (text == null || text === '') return null;
  let v;
  try { v = JSON.parse(text); } catch { throw new ApiError(500, 'invalid_ads', '保存されている広告設定を読み取れません'); }
  const errors = {};
  const ads = normalizeAds(v, errors);
  if (errors.ads) throw new ApiError(500, 'invalid_ads', '保存されている広告設定が正しくありません');
  return ads;
}

export const COVER_REQUIRED_MESSAGE = '公開するにはアイキャッチ画像が必要です';

/**
 * 記事入力を検証して正規化した値を返す。
 * refs = { categories: Set, media: Set }
 * requireCover: 公開する（公開中の記事を保存する）場合は true。下書きは画像なしを許可する。
 *               画像を指定した場合は、下書きでも assets/img の既存ファイルかどうかを検証する。
 */
export function validatePost(input, refs, { requireSlug, requireCover = true }) {
  const errors = {};
  const str = (key, max, { required = false, multiline = false } = {}) => {
    let v = input[key];
    if (v == null) v = '';
    if (typeof v !== 'string') { errors[key] = '文字列で入力してください'; return ''; }
    v = multiline ? v.replace(/\r\n?/g, '\n') : v.trim();
    if (!multiline && CONTROL_RE.test(v)) errors[key] = '使用できない文字が含まれています';
    else if (required && !v.trim()) errors[key] = '必須項目です';
    else if (v.length > max) errors[key] = `${max}文字以内で入力してください`;
    return v;
  };

  const out = {};
  if (requireSlug) {
    out.slug = str('slug', LIMITS.slug, { required: true });
    if (!errors.slug && !SLUG_RE.test(out.slug)) errors.slug = '半角英小文字・数字・ハイフンのみ使えます（例: my-first-post）';
  }
  out.title = str('title', LIMITS.title, { required: true });
  out.category = str('category', 40, { required: true });
  if (!errors.category && !refs.categories.has(out.category)) errors.category = '存在しないカテゴリーです';
  out.excerpt = str('excerpt', LIMITS.excerpt);
  out.date = str('date', 10, { required: true });
  if (!errors.date && !isValidDate(out.date)) errors.date = '日付は YYYY-MM-DD 形式の実在する日付にしてください';
  out.cover = str('cover', 300);
  if (!errors.cover) {
    if (!out.cover) {
      if (requireCover) errors.cover = COVER_REQUIRED_MESSAGE;
    } else {
      const e = imageRefError(out.cover, refs.media);
      if (e) errors.cover = e;
    }
  }
  let body = str('body', LIMITS.body, { multiline: true });
  if (!errors.body) {
    body = body.replace(/\s+$/, '');
    body = body ? body + '\n' : '';
    for (const m of body.matchAll(MD_IMAGE_RE)) {
      const e = imageRefError(m[1], refs.media);
      if (e) { errors.body = `本文の画像: ${e}`; break; }
    }
  }
  out.body = body;
  out.tags = normalizeTags(input.tags, errors);
  // ads を送らなかった場合（古い画面など）は「変更しない」。null を送ると「広告なし」に戻す
  out.adsGiven = Object.prototype.hasOwnProperty.call(input, 'ads');
  out.ads = out.adsGiven ? normalizeAds(input.ads, errors) : null;
  if (!errors.ads && !errors.body && requireCover && out.adsGiven) {
    // 公開する・公開中の記事を保存する場合は、広告表示の付け忘れを止める（下書きは保存できる）
    const e = adsMissingError(out.body, out.ads);
    if (e) errors.ads = e;
  }

  if (Object.keys(errors).length) {
    throw new ApiError(422, 'validation_failed', '入力内容を確認してください', { fields: errors });
  }
  return out;
}

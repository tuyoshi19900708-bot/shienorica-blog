/*
 * SHIENORICA 公開サイト：Cloudflare Pages「advanced mode」の Worker（ZIP 直接アップロードでも使える _worker.js）
 *
 * - /api/contact          … お問い合わせフォームの受付（POST）。サーバー側で入力検証・Turnstile 検証を行い、
 *                           Google Apps Script（運営者の Gmail に通知）へ中継する
 * - /api/contact-config   … フォームの公開設定（Turnstile のサイトキー＝公開して問題ない値）を返す
 * - それ以外              … 静的ファイル（env.ASSETS）をそのまま返し、セキュリティヘッダーを付ける
 *
 * 秘密情報（Turnstile のシークレット、中継先 URL・合言葉）は Cloudflare の環境変数（暗号化）にだけ置き、
 * HTML・JavaScript には含めない。お問い合わせ内容は保存せず、ログにも出さない。
 *
 * 環境変数（Cloudflare Pages の Settings > Variables and Secrets）
 *   TURNSTILE_SITE_KEY       公開キー（暗号化不要）
 *   TURNSTILE_SECRET_KEY     秘密（Encrypt）
 *   CONTACT_RELAY_URL        Google Apps Script ウェブアプリの URL（Encrypt 推奨）
 *   CONTACT_RELAY_SECRET     中継の合言葉（Encrypt）
 *   CONTACT_ALLOWED_ORIGINS  任意。カンマ区切り。未設定ならリクエスト先と同じ origin のみ
 */

// _headers と同じ内容（_headers は Worker が返す応答には適用されないため、ここでも付ける）
export const SITE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https:; style-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};
const API_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'X-Robots-Tag': 'noindex',
};

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const MAX_BODY = 16 * 1024;
export const LIMITS = { name: 100, email: 254, subject: 150, message: 5000, token: 2048 };
// eslint-disable-next-line no-control-regex
const CONTROL_LINE = /[\u0000-\u001f\u007f]/;            // 1行項目：改行を含む制御文字は不可（メールヘッダー注入対策）
// eslint-disable-next-line no-control-regex
const CONTROL_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/; // 本文：改行・タブ以外の制御文字は不可
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: API_HEADERS });
}
function fail(status, error, message, fields) {
  return json(fields ? { ok: false, error, message, fields } : { ok: false, error, message }, status);
}

/** 入力検証（サーバー側）。問題があれば { fields } を返す */
export function validateContact(input) {
  const fields = {};
  const out = {};
  const str = (key, max, { multiline = false } = {}) => {
    const v = input[key];
    if (typeof v !== 'string') { fields[key] = '入力してください'; return ''; }
    const t = multiline ? v.replace(/\r\n?/g, '\n').trim() : v.trim();
    if (!t) fields[key] = '入力してください';
    else if (t.length > max) fields[key] = `${max}文字以内で入力してください`;
    else if ((multiline ? CONTROL_TEXT : CONTROL_LINE).test(t)) fields[key] = '使用できない文字が含まれています';
    return t;
  };
  out.name = str('name', LIMITS.name);
  out.email = str('email', LIMITS.email);
  if (!fields.email && !EMAIL_RE.test(out.email)) fields.email = 'メールアドレスの形式が正しくありません';
  out.subject = str('subject', LIMITS.subject);
  out.message = str('message', LIMITS.message, { multiline: true });
  if (input.consent !== true) fields.consent = 'プライバシーポリシーへの同意が必要です';
  return { value: out, fields };
}

async function readJsonBody(request) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY) return { error: 'too_large' };
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY) return { error: 'too_large' };
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: 'invalid_json' };
    return { value: v };
  } catch {
    return { error: 'invalid_json' };
  }
}

function allowedOrigins(request, env) {
  const own = new URL(request.url).origin;
  const extra = String(env.CONTACT_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  return new Set([own, ...extra]);
}

function configured(env) {
  return Boolean(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY && env.CONTACT_RELAY_SECRET && relayUrl(env));
}

/** ローカル検証のときだけ、Turnstile の検証先・中継先を 127.0.0.1 の模擬サーバーに向けられる */
function siteverifyUrl(env) {
  const u = String(env.TURNSTILE_VERIFY_URL || '');
  return /^http:\/\/127\.0\.0\.1:\d+\//.test(u) ? u : SITEVERIFY_URL;
}
function relayUrl(env) {
  const u = String(env.CONTACT_RELAY_URL || '');
  if (/^https:\/\//.test(u)) return u;
  if (/^http:\/\/127\.0\.0\.1:\d+\//.test(u) && env.CONTACT_LOCAL_TEST === '1') return u;
  return null;
}

async function verifyTurnstile(token, request, env) {
  const body = {
    secret: env.TURNSTILE_SECRET_KEY,
    response: token,
    idempotency_key: crypto.randomUUID(),
  };
  const ip = request.headers.get('CF-Connecting-IP');
  if (ip) body.remoteip = ip;
  try {
    const res = await fetch(siteverifyUrl(env), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return false;
    const r = await res.json();
    if (r.success !== true) return false;
    const expected = new URL(request.url).hostname;
    if (r.hostname && r.hostname !== expected && !(env.TURNSTILE_ALLOWED_HOSTNAMES || '').split(',').map((s) => s.trim()).includes(r.hostname)) return false;
    if (r.action && r.action !== 'contact') return false;
    return true;
  } catch {
    return false;
  }
}

async function relay(value, env) {
  const url = relayUrl(env);
  if (!url) return false;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: env.CONTACT_RELAY_SECRET, ...value, receivedAt: new Date().toISOString() }),
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return false;
    const r = await res.json();
    return r && r.ok === true; // 中継先が「送信した」と明確に返したときだけ成功
  } catch {
    return false;
  }
}

export async function handleContact(request, env) {
  if (request.method !== 'POST') return fail(405, 'method_not_allowed', '許可されていない操作です');
  if (!allowedOrigins(request, env).has(request.headers.get('Origin') || '')) {
    return fail(403, 'forbidden', '送信できませんでした。ページを再読み込みしてお試しください');
  }
  if (!(request.headers.get('Content-Type') || '').toLowerCase().startsWith('application/json')) {
    return fail(415, 'unsupported_media_type', '送信形式が正しくありません');
  }
  if (!configured(env)) return fail(503, 'not_configured', '現在フォームからは送信できません。メールでお問い合わせください');

  const body = await readJsonBody(request);
  if (body.error === 'too_large') return fail(413, 'too_large', '送信内容が大きすぎます');
  if (body.error) return fail(400, 'invalid_json', '送信形式が正しくありません');
  const input = body.value;

  // 迷惑送信対策：人には見えない項目（honeypot）に入力があれば受け付けない（成功とは返さない）
  if (typeof input.website === 'string' && input.website !== '') return fail(400, 'rejected', '送信できませんでした');

  const { value, fields } = validateContact(input);
  if (Object.keys(fields).length) return fail(422, 'validation_failed', '入力内容を確認してください', fields);

  const token = typeof input.token === 'string' ? input.token : '';
  if (!token || token.length > LIMITS.token) return fail(403, 'verification_failed', '迷惑メール対策の確認ができませんでした。もう一度お試しください');
  if (!(await verifyTurnstile(token, request, env))) {
    return fail(403, 'verification_failed', '迷惑メール対策の確認ができませんでした。もう一度お試しください');
  }

  if (!(await relay(value, env))) {
    return fail(502, 'delivery_failed', '送信できませんでした。時間をおいて再度お試しいただくか、メールでお問い合わせください');
  }
  return json({ ok: true, message: 'お問い合わせを送信しました' });
}

export function contactConfig(env) {
  if (!configured(env)) return json({ enabled: false });
  return json({ enabled: true, siteKey: String(env.TURNSTILE_SITE_KEY) });
}

/** 静的ファイルの応答に、_headers と同じセキュリティヘッダーを（無ければ）付ける */
function withSiteHeaders(res) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SITE_HEADERS)) {
    if (!out.headers.has(k)) out.headers.set(k, v);
  }
  return out;
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === '/api/contact') return await handleContact(request, env);
      if (pathname === '/api/contact-config') {
        return request.method === 'GET' ? contactConfig(env) : fail(405, 'method_not_allowed', '許可されていない操作です');
      }
      if (pathname.startsWith('/api/')) return fail(404, 'not_found', '見つかりません');
    } catch {
      // 例外の詳細（入力内容を含む可能性がある）は記録しない
      return fail(500, 'internal_error', '送信できませんでした。時間をおいて再度お試しください');
    }
    return withSiteHeaders(await env.ASSETS.fetch(request));
  },
};

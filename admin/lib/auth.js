// 認証・セッション・CSRF・試行制限
// 方式：256ビットの管理トークン（"shn_admin_" + base64url 43文字）。
// サーバーにはトークンの SHA-256 ハッシュ（環境変数 ADMIN_TOKEN_HASH）だけを置く。
// 高エントロピーな乱数トークンのため、総当たりは現実的に不可能で、低速ハッシュは不要。
import { ApiError, json, readJson, nowSec, audit } from './http.js';

const enc = new TextEncoder();
export const TOKEN_RE = /^shn_admin_[A-Za-z0-9_-]{43}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{43}$/;
export const COOKIE_NAME = '__Host-shn_session';

export function config(env) {
  const n = (key, def) => {
    const v = Number(env[key]);
    return Number.isFinite(v) && v > 0 ? v : def;
  };
  return {
    idle: n('SESSION_IDLE_SECONDS', 24 * 3600),      // 24時間操作がなければ失効
    max: n('SESSION_MAX_SECONDS', 7 * 24 * 3600),    // ログインから7日で必ず失効
    reauth: n('REAUTH_SECONDS', 15 * 60),            // 完全削除はログインから15分以内のみ
    ipMax: n('LOGIN_IP_MAX', 5),
    ipWindow: n('LOGIN_IP_WINDOW_SECONDS', 15 * 60),
    globalMax: n('LOGIN_GLOBAL_MAX', 30),
    globalWindow: n('LOGIN_GLOBAL_WINDOW_SECONDS', 3600),
  };
}

export function assertConfigured(env) {
  if (!env.DB) throw new ApiError(503, 'not_configured', 'データベースが設定されていません');
  if (!/^[0-9a-f]{64}$/i.test(String(env.ADMIN_TOKEN_HASH || ''))) {
    throw new ApiError(503, 'not_configured', '管理トークンが設定されていません');
  }
  if (!/^https?:\/\/[^/\s]+$/.test(String(env.ADMIN_ORIGIN || ''))) {
    throw new ApiError(503, 'not_configured', 'ADMIN_ORIGIN が設定されていません');
  }
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function base64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomId() {
  const a = new Uint8Array(32);
  crypto.getRandomValues(a);
  return base64url(a); // 43文字
}

/** 一定時間比較（Workers では crypto.subtle.timingSafeEqual、それ以外は XOR 累積） */
export function safeEqual(a, b) {
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  if (x.length !== y.length) return false;
  if (crypto.subtle && typeof crypto.subtle.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(x, y);
  }
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function readCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function sessionCookie(value, maxAge) {
  return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

const CSRF_ERROR = () => new ApiError(403, 'csrf_rejected', '不正なリクエストのため拒否しました');

/** Origin の完全一致と JSON 形式を要求（ログイン前後の両方で使用） */
function checkOriginAndType(request, env) {
  if (request.headers.get('Origin') !== env.ADMIN_ORIGIN) throw CSRF_ERROR();
  const ct = (request.headers.get('Content-Type') || '').toLowerCase();
  if (!ct.startsWith('application/json')) throw CSRF_ERROR();
}

export function verifyCsrf(request, env, session) {
  checkOriginAndType(request, env);
  const token = request.headers.get('X-CSRF-Token') || '';
  if (!token || !safeEqual(token, session.csrf_token)) throw CSRF_ERROR();
}

export async function requireSession(request, env) {
  const id = readCookie(request, COOKIE_NAME);
  if (!id || !SESSION_ID_RE.test(id)) throw new ApiError(401, 'unauthenticated', 'ログインが必要です');
  const c = config(env);
  const t = nowSec();
  const idHash = await sha256Hex(id);
  const row = await env.DB.prepare('SELECT * FROM sessions WHERE id_hash = ?').bind(idHash).first();
  if (!row) throw new ApiError(401, 'unauthenticated', 'ログインが必要です');
  if (t >= row.expires_at || t - row.last_seen > c.idle) {
    await env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(idHash).run();
    throw new ApiError(401, 'session_expired', 'ログインの有効期限が切れました。もう一度ログインしてください');
  }
  if (row.last_seen !== t) {
    await env.DB.prepare('UPDATE sessions SET last_seen = ? WHERE id_hash = ?').bind(t, idHash).run();
  }
  return row;
}

export function requireRecentAuth(session, env) {
  if (nowSec() - session.auth_at > config(env).reauth) {
    throw new ApiError(403, 'reauth_required', '安全のため、ログインし直してから操作してください');
  }
}

export async function login({ request, env }) {
  checkOriginAndType(request, env);
  const c = config(env);
  const t = nowSec();
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const ipHash = await sha256Hex('shienorica-login-ip:' + ip);

  const [ipFails, globalFails] = await env.DB.batch([
    env.DB.prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE ip_hash = ? AND success = 0 AND at > ?').bind(ipHash, t - c.ipWindow),
    env.DB.prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE success = 0 AND at > ?').bind(t - c.globalWindow),
  ]);
  if (ipFails.results[0].n >= c.ipMax || globalFails.results[0].n >= c.globalMax) {
    throw new ApiError(429, 'login_locked', 'ログインの試行回数が上限に達しました。しばらく時間をおいてください');
  }

  const body = await readJson(request, 4096);
  const token = typeof body.token === 'string' ? body.token : '';
  let ok = false;
  if (TOKEN_RE.test(token)) {
    ok = safeEqual(await sha256Hex(token), String(env.ADMIN_TOKEN_HASH).toLowerCase());
  }

  await env.DB.batch([
    env.DB.prepare('INSERT INTO login_attempts (ip_hash, at, success) VALUES (?, ?, ?)').bind(ipHash, t, ok ? 1 : 0),
    env.DB.prepare('DELETE FROM login_attempts WHERE at < ?').bind(t - 86400),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ? OR last_seen < ?').bind(t, t - c.idle),
  ]);
  if (!ok) throw new ApiError(401, 'invalid_credentials', 'ログインできませんでした');

  const sessionId = randomId();
  const csrf = randomId();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO sessions (id_hash, csrf_token, created_at, last_seen, expires_at, auth_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(await sha256Hex(sessionId), csrf, t, t, t + c.max, t),
    audit(env, 'login'),
  ]);
  return json({ ok: true, csrfToken: csrf, publicSiteUrl: publicSiteUrl(env) }, 200, { 'Set-Cookie': sessionCookie(sessionId, c.max) });
}

/** 公開サイトの URL（秘密情報ではない設定値。http(s) の形式のときだけ返す） */
export function publicSiteUrl(env) {
  const u = String(env.PUBLIC_SITE_URL || '');
  return /^https?:\/\/[^\s"'<>]+$/.test(u) ? u : null;
}

export async function sessionInfo({ request, env }) {
  try {
    const s = await requireSession(request, env);
    return json({ authenticated: true, csrfToken: s.csrf_token, publicSiteUrl: publicSiteUrl(env) });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return json({ authenticated: false });
    throw e;
  }
}

export async function logout({ env, session }) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(session.id_hash),
    audit(env, 'logout'),
  ]);
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0) });
}

export async function logoutAll({ env }) {
  await env.DB.batch([env.DB.prepare('DELETE FROM sessions'), audit(env, 'logout_all')]);
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0) });
}

// 共通：エラー型、JSON レスポンス、セキュリティヘッダー、時刻
export class ApiError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra || {};
  }
}

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

export function json(data, status = 200, extraHeaders = {}) {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
  for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
  return new Response(JSON.stringify(data), { status, headers });
}

export function errorResponse(err) {
  if (err instanceof ApiError) {
    return json({ error: err.code, message: err.message, ...err.extra }, err.status);
  }
  console.error('internal error', err && err.stack ? err.stack : err);
  return json({ error: 'internal_error', message: 'サーバーでエラーが発生しました' }, 500);
}

const MAX_BODY_BYTES = 256 * 1024;

export async function readJson(request, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > maxBytes) throw new ApiError(413, 'payload_too_large', '送信データが大きすぎます');
  const text = await request.text();
  if (new TextEncoder().encode(text).length > maxBytes) {
    throw new ApiError(413, 'payload_too_large', '送信データが大きすぎます');
  }
  if (!text.trim()) return {};
  let value;
  try { value = JSON.parse(text); } catch { value = undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ApiError(400, 'invalid_json', '送信データの形式が正しくありません');
  }
  return value;
}

export const nowSec = () => Math.floor(Date.now() / 1000);

/** 日本時間の今日（YYYY-MM-DD） */
export function todayJst() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

export function audit(env, action, target = '', detail = '') {
  return env.DB.prepare('INSERT INTO audit_log (at, action, target, detail) VALUES (?, ?, ?, ?)')
    .bind(nowSec(), action, target, String(detail).slice(0, 500));
}

// お問い合わせフォームの送信処理（_worker.js）とブラウザ側の検証（assets/js/contact.js）の自動テスト
//   node --test tests/contact.test.mjs
// 外部への通信は行わない：Turnstile の検証と中継先（Apps Script）は、すべて fetch の差し替えで模擬する。
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import worker, { SITE_HEADERS, validateContact } from '../_worker.js';

const ORIGIN = 'https://shienorica.pages.dev';
const ENV = {
  TURNSTILE_SITE_KEY: '1x00000000000000000000AA',            // Cloudflare 公式のテスト用キー
  TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
  CONTACT_RELAY_URL: 'https://script.google.com/macros/s/TEST/exec',
  CONTACT_RELAY_SECRET: 'test-relay-secret-0123456789abcdef0123456789',
};
const VALID = { name: '山田 花子', email: 'hanako@example.com', subject: '撮影のご相談', message: '来月の撮影について\nご相談です。', consent: true, website: '', token: 'XXXX.DUMMY.TOKEN.XXXX' };

let calls;
let realFetch;
let siteverify;   // (body) => JSON
let relayReply;   // (body) => Response
let logs;

beforeEach(() => {
  calls = [];
  logs = [];
  siteverify = () => ({ success: true, hostname: 'shienorica.pages.dev', action: 'contact' });
  relayReply = () => new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), body });
    if (String(url).startsWith('https://challenges.cloudflare.com/turnstile/v0/siteverify')) {
      return new Response(JSON.stringify(siteverify(body)), { headers: { 'Content-Type': 'application/json' } });
    }
    if (String(url) === ENV.CONTACT_RELAY_URL) return relayReply(body);
    throw new Error('想定外の外部通信: ' + url);
  };
  for (const k of ['log', 'info', 'warn', 'error']) {
    const orig = console[k];
    console[k] = (...a) => { logs.push(a.join(' ')); };
    console[k].__orig = orig;
  }
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ['log', 'info', 'warn', 'error']) console[k] = console[k].__orig;
});

const ASSETS = { fetch: async (req) => new Response('<html>' + new URL(req.url).pathname + '</html>', { headers: { 'Content-Type': 'text/html' } }) };

function post(body, { origin = ORIGIN, ctype = 'application/json', env = ENV, raw, method = 'POST', ip = '203.0.113.7' } = {}) {
  const headers = new Headers();
  if (origin) headers.set('Origin', origin);
  if (ctype) headers.set('Content-Type', ctype);
  if (ip) headers.set('CF-Connecting-IP', ip);
  const init = { method, headers };
  if (method !== 'GET') init.body = raw !== undefined ? raw : JSON.stringify(body);
  return worker.fetch(new Request(ORIGIN + '/api/contact', init), { ...env, ASSETS });
}
async function result(resPromise) {
  const res = await resPromise;
  return { status: res.status, data: await res.json(), headers: res.headers };
}

// =====================================================================
describe('送信成功', () => {
  test('正しい入力・Turnstile 合格・中継成功のときだけ ok:true', async () => {
    const r = await result(post(VALID));
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { ok: true, message: 'お問い合わせを送信しました' });
    const [sv, relay] = calls;
    assert.equal(sv.url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(sv.body.secret, ENV.TURNSTILE_SECRET_KEY);
    assert.equal(sv.body.response, VALID.token);
    assert.equal(sv.body.remoteip, '203.0.113.7');
    assert.match(sv.body.idempotency_key, /^[0-9a-f-]{36}$/);
    assert.equal(relay.url, ENV.CONTACT_RELAY_URL);
    assert.equal(relay.body.secret, ENV.CONTACT_RELAY_SECRET);
    assert.equal(relay.body.message, '来月の撮影について\nご相談です。');
    assert.ok(!('token' in relay.body) && !('website' in relay.body) && !('consent' in relay.body), '中継先に余計な値を渡さない');
  });

  test('応答に秘密情報を含めず、キャッシュさせない', async () => {
    const r = await post(VALID);
    const text = await r.text();
    for (const s of [ENV.TURNSTILE_SECRET_KEY, ENV.CONTACT_RELAY_SECRET, ENV.CONTACT_RELAY_URL]) assert.ok(!text.includes(s));
    assert.equal(r.headers.get('cache-control'), 'no-store');
  });

  test('お問い合わせ内容をログに出さない', async () => {
    await post(VALID);
    relayReply = () => new Response('boom', { status: 500 });
    await post(VALID);
    assert.ok(!logs.some((l) => l.includes('花子') || l.includes('hanako') || l.includes('撮影')), logs.join('\n'));
  });
});

// =====================================================================
describe('失敗時に成功と表示しない', () => {
  const cases = {
    '中継先が 500': () => new Response('error', { status: 500 }),
    '中継先が JSON 以外（ログイン画面など）': () => new Response('<html>Sign in</html>', { headers: { 'Content-Type': 'text/html' } }),
    '中継先が ok:false（上限・重複など）': () => new Response(JSON.stringify({ ok: false, error: 'daily_limit' })),
    '中継先が ok:"true"（文字列）': () => new Response(JSON.stringify({ ok: 'true' })),
    '中継先に接続できない': () => { throw new TypeError('network'); },
  };
  for (const [name, reply] of Object.entries(cases)) {
    test(name + ' → 502・ok:false', async () => {
      relayReply = reply;
      const r = await result(post(VALID));
      assert.equal(r.status, 502);
      assert.equal(r.data.ok, false);
      assert.equal(r.data.error, 'delivery_failed');
    });
  }

  test('Turnstile 不合格 → 403、中継しない', async () => {
    siteverify = () => ({ success: false, 'error-codes': ['invalid-input-response'] });
    const r = await result(post(VALID));
    assert.equal(r.status, 403);
    assert.equal(r.data.error, 'verification_failed');
    assert.equal(calls.filter((c) => c.url === ENV.CONTACT_RELAY_URL).length, 0);
  });

  test('Turnstile のホスト名・アクションが違う → 403', async () => {
    siteverify = () => ({ success: true, hostname: 'evil.example', action: 'contact' });
    assert.equal((await post(VALID)).status, 403);
    siteverify = () => ({ success: true, hostname: 'shienorica.pages.dev', action: 'login' });
    assert.equal((await post(VALID)).status, 403);
  });

  test('トークンなし・長すぎるトークン → 403（Turnstile に問い合わせない）', async () => {
    assert.equal((await post({ ...VALID, token: '' })).status, 403);
    assert.equal((await post({ ...VALID, token: 'x'.repeat(2049) })).status, 403);
    assert.equal(calls.length, 0);
  });

  test('設定が無いとき → 503（フォームは使えない扱い）', async () => {
    const r = await result(post(VALID, { env: { ...ENV, TURNSTILE_SECRET_KEY: '' } }));
    assert.equal(r.status, 503);
    assert.equal(r.data.error, 'not_configured');
    const http = await result(post(VALID, { env: { ...ENV, CONTACT_RELAY_URL: 'http://script.google.com/x' } }));
    assert.equal(http.status, 503, '中継先は https のみ');
  });
});

// =====================================================================
describe('サーバー側の入力検証と迷惑送信対策', () => {
  const invalid = [
    ['名前なし', { name: '  ' }, 'name'],
    ['名前が長すぎる', { name: 'あ'.repeat(101) }, 'name'],
    ['名前に改行（ヘッダー注入）', { name: 'a\nBcc: x@example.com' }, 'name'],
    ['件名に改行', { subject: '件名\r\nBcc: x@example.com' }, 'subject'],
    ['メール形式違い', { email: 'not-an-email' }, 'email'],
    ['メールに空白', { email: 'a b@example.com' }, 'email'],
    ['メールが長すぎる', { email: 'a'.repeat(250) + '@example.com' }, 'email'],
    ['本文なし', { message: '\n\n' }, 'message'],
    ['本文が長すぎる', { message: 'あ'.repeat(5001) }, 'message'],
    ['本文に制御文字', { message: 'abc\u0007' }, 'message'],
    ['同意なし', { consent: false }, 'consent'],
    ['同意が文字列', { consent: 'true' }, 'consent'],
    ['型の不一致', { name: 123 }, 'name'],
  ];
  for (const [label, patch, field] of invalid) {
    test(`422：${label}`, async () => {
      const r = await result(post({ ...VALID, ...patch }));
      assert.equal(r.status, 422);
      assert.ok(r.data.fields[field], JSON.stringify(r.data));
      assert.equal(calls.length, 0, '検証で止まり、外部に送らない');
    });
  }

  test('ボット用の隠し項目に入力があれば受け付けない（成功と返さない）', async () => {
    const r = await result(post({ ...VALID, website: 'http://spam.example' }));
    assert.equal(r.status, 400);
    assert.equal(r.data.ok, false);
    assert.equal(calls.length, 0);
  });

  test('ほかのサイトからの送信・JSON 以外・壊れた JSON・大きすぎる送信を拒否', async () => {
    assert.equal((await post(VALID, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await post(VALID, { origin: null })).status, 403);
    assert.equal((await post(VALID, { ctype: 'application/x-www-form-urlencoded' })).status, 415);
    assert.equal((await post(null, { raw: '{bad' })).status, 400);
    assert.equal((await post(null, { raw: '[1,2]' })).status, 400);
    assert.equal((await post({ ...VALID, message: 'あ'.repeat(6000) })).status, 413);
    assert.equal(calls.length, 0);
  });

  test('POST 以外は 405、未定義の /api は 404', async () => {
    assert.equal((await post(null, { method: 'GET' })).status, 405);
    const r = await worker.fetch(new Request(ORIGIN + '/api/other'), { ...ENV, ASSETS });
    assert.equal(r.status, 404);
  });

  test('validateContact は前後の空白を除いて値を返す', () => {
    const { value, fields } = validateContact({ ...VALID, name: '  山田  ' });
    assert.deepEqual(fields, {});
    assert.equal(value.name, '山田');
  });
});

// =====================================================================
describe('設定 API と静的ファイル', () => {
  test('contact-config は公開キーだけを返す', async () => {
    const r = await worker.fetch(new Request(ORIGIN + '/api/contact-config'), { ...ENV, ASSETS });
    const text = await r.text();
    assert.deepEqual(JSON.parse(text), { enabled: true, siteKey: ENV.TURNSTILE_SITE_KEY });
    for (const s of [ENV.TURNSTILE_SECRET_KEY, ENV.CONTACT_RELAY_SECRET, ENV.CONTACT_RELAY_URL]) assert.ok(!text.includes(s));
  });

  test('設定が無ければ enabled:false', async () => {
    const r = await worker.fetch(new Request(ORIGIN + '/api/contact-config'), { ASSETS });
    assert.deepEqual(await r.json(), { enabled: false });
  });

  test('静的ファイルはそのまま返し、セキュリティヘッダーを付ける', async () => {
    const r = await worker.fetch(new Request(ORIGIN + '/contact'), { ...ENV, ASSETS });
    assert.equal(await r.text(), '<html>/contact</html>');
    for (const [k, v] of Object.entries(SITE_HEADERS)) assert.equal(r.headers.get(k), v, k);
  });

  test('_worker.js のヘッダーと _headers の内容が一致している', () => {
    const headers = readFileSync(new URL('../_headers', import.meta.url), 'utf8');
    for (const [k, v] of Object.entries(SITE_HEADERS)) assert.ok(headers.includes(`  ${k}: ${v}\n`), `_headers の ${k} が _worker.js と違う`);
    assert.match(SITE_HEADERS['Content-Security-Policy'], /script-src 'self' https:\/\/challenges\.cloudflare\.com;/);
    assert.match(SITE_HEADERS['Content-Security-Policy'], /frame-src https:\/\/challenges\.cloudflare\.com;/);
    assert.ok(!/unsafe-inline|unsafe-eval/.test(SITE_HEADERS['Content-Security-Policy']));
  });

  test('_routes.json は /api/* だけで Worker を動かす', () => {
    assert.deepEqual(JSON.parse(readFileSync(new URL('../_routes.json', import.meta.url), 'utf8')), { version: 1, include: ['/api/*'], exclude: [] });
  });

  test('公開ファイルに秘密情報らしき値を書いていない', () => {
    for (const f of ['../contact.html', '../assets/js/contact.js', '../_worker.js', '../_headers']) {
      const t = readFileSync(new URL(f, import.meta.url), 'utf8');
      assert.ok(!/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}/.test(t), f + ' に中継先 URL');
      assert.ok(!/0x4AAAA[A-Za-z0-9_-]{10,}/.test(t), f + ' に本番の Turnstile キー');
    }
  });
});

// =====================================================================
describe('ブラウザ側の入力検証（contact.js）', () => {
  function loadValidate() {
    const ctx = { window: {}, document: { readyState: 'complete', getElementById: () => null } };
    ctx.window.document = ctx.document;
    vm.createContext(ctx);
    vm.runInContext(readFileSync(new URL('../assets/js/contact.js', import.meta.url), 'utf8').replace('})(window);', '})(this.window);'), ctx);
    return ctx.window.ShnContact.validate;
  }
  const validate = loadValidate();
  const ok = { name: '山田', email: 'a@example.com', subject: '件名', message: '本文', consent: true, token: 't' };

  test('正しい入力はエラーなし', () => { assert.deepEqual({ ...validate(ok) }, {}); });
  test('サーバーと同じ基準でエラーを出す', () => {
    const e = validate({ name: '', email: 'x', subject: 'a\nb', message: 'あ'.repeat(5001), consent: false, token: '' });
    assert.deepEqual(Object.keys(e).sort(), ['consent', 'email', 'message', 'name', 'subject', 'token']);
  });
});

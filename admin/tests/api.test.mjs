// 管理 API の自動テスト（Node.js 標準の node:test。依存パッケージ・外部通信なし）
//   node --test admin/tests/
// 認証はテスト専用のダミートークンで検証する（本物のトークンは使わない）。
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { D1Shim } from '../dev/d1-shim.mjs';
import { applyMigrations } from '../dev/migrate.mjs';
import { handle } from '../lib/app.js';

const DUMMY_TOKEN = 'shn_admin_' + 'TEST_ONLY_DUMMY_TOKEN_' + '0'.repeat(21);
const DUMMY_HASH = createHash('sha256').update(DUMMY_TOKEN).digest('hex');
const ORIGIN = 'http://admin.test';

// ---- 時計の差し替え（セッション期限などを待たずに検証する） ----
const realNow = Date.now;
let fakeNow = realNow();
const advance = (sec) => { fakeNow += sec * 1000; };

let db;
let env;

function seed(raw) {
  raw.exec(`
    INSERT INTO categories (slug, name, description, sort_order) VALUES ('photo','写真','',1),('travel','旅行','',2),('news','お知らせ','',3);
    INSERT INTO media_files (path) VALUES ('assets/img/ok.svg'),('assets/img/other.webp'),('assets/img/sample-photo.svg');
    INSERT INTO posts (slug,title,category,excerpt,cover,body_md,status,is_sample,date,updated,version,edit_token,created_at,updated_at) VALUES
      ('real-post','正式記事','photo','','assets/img/ok.svg','本文\n','published',0,'2026-11-21','2026-11-21',1,'import',0,0),
      ('sample-post','架空のサンプル','photo','','assets/img/sample-photo.svg','本文\n','draft',1,'2026-11-01','2026-11-01',1,'import',0,0);
    INSERT INTO post_tags (post_id, tag) SELECT id, 'お知らせ' FROM posts WHERE slug = 'real-post';
  `);
}

beforeEach(() => {
  fakeNow = realNow();
  Date.now = () => fakeNow;
  db = new D1Shim(':memory:');
  applyMigrations(db.raw);
  seed(db.raw);
  env = { DB: db, ADMIN_TOKEN_HASH: DUMMY_HASH, ADMIN_ORIGIN: ORIGIN };
});
afterEach(() => {
  Date.now = realNow;
  db.close();
});

function client() {
  const c = { cookie: null, csrf: null };
  c.req = async (method, path, body, o = {}) => {
    const headers = new Headers();
    if (c.cookie && o.cookie !== false) headers.set('Cookie', o.cookieValue || c.cookie);
    if (method !== 'GET') {
      if (o.origin !== null) headers.set('Origin', o.origin || ORIGIN);
      if (o.ctype !== null) headers.set('Content-Type', o.ctype || 'application/json');
      const token = o.csrf === undefined ? c.csrf : o.csrf;
      if (token) headers.set('X-CSRF-Token', token);
    }
    if (o.ip) headers.set('CF-Connecting-IP', o.ip);
    const init = { method, headers };
    if (method !== 'GET') init.body = o.raw !== undefined ? o.raw : JSON.stringify(body ?? {});
    const res = await handle(new Request(ORIGIN + path, init), o.env || env);
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data, headers: res.headers };
  };
  c.login = async (token = DUMMY_TOKEN, o = {}) => {
    const r = await c.req('POST', '/api/login', { token }, { csrf: null, ...o });
    if (r.status === 200) {
      c.cookie = r.headers.get('set-cookie').split(';')[0];
      c.csrf = r.data.csrfToken;
    }
    return r;
  };
  return c;
}

async function authed() {
  const c = client();
  const r = await c.login();
  assert.equal(r.status, 200);
  return c;
}

const validPost = (o = {}) => ({
  slug: 'new-post', title: '新しい記事', category: 'travel', date: '2026-11-22', cover: 'assets/img/ok.svg',
  excerpt: '要約', body: '# 見出し\n本文\n\n![写真](assets/img/other.webp)', tags: '旅行, 写真', ...o,
});

// =====================================================================
describe('未認証・ルーティング', () => {
  test('ログインなしでは管理APIをすべて拒否する（401）', async () => {
    const c = client();
    const cases = [
      ['GET', '/api/posts'], ['POST', '/api/posts'], ['GET', '/api/posts/real-post'], ['PUT', '/api/posts/real-post'],
      ['DELETE', '/api/posts/real-post'], ['POST', '/api/posts/real-post/status'], ['POST', '/api/posts/real-post/trash'],
      ['POST', '/api/posts/real-post/restore'], ['GET', '/api/categories'], ['POST', '/api/categories'],
      ['PUT', '/api/categories/photo'], ['DELETE', '/api/categories/photo'], ['GET', '/api/tags'],
      ['POST', '/api/tags/rename'], ['POST', '/api/tags/delete'], ['GET', '/api/media'], ['POST', '/api/logout'], ['POST', '/api/logout-all'],
    ];
    for (const [m, p] of cases) {
      const r = await c.req(m, p, {});
      assert.equal(r.status, 401, `${m} ${p}`);
    }
  });

  test('偽のセッションCookieは拒否する', async () => {
    const c = client();
    c.cookie = '__Host-shn_session=' + 'A'.repeat(43);
    assert.equal((await c.req('GET', '/api/posts')).status, 401);
    c.cookie = '__Host-shn_session=../../etc';
    assert.equal((await c.req('GET', '/api/posts')).status, 401);
  });

  test('セッション確認は未ログインなら authenticated:false', async () => {
    const r = await client().req('GET', '/api/session');
    assert.equal(r.status, 200);
    assert.equal(r.data.authenticated, false);
    assert.equal(r.data.csrfToken, undefined);
  });

  test('未定義のパスは404、未定義のメソッドは405', async () => {
    const c = await authed();
    assert.equal((await c.req('GET', '/api/unknown')).status, 404);
    assert.equal((await c.req('PATCH', '/api/posts')).status, 405);
  });

  test('設定が無い場合は503で止まる（ログイン不可）', async () => {
    const c = client();
    const r = await c.login(DUMMY_TOKEN, { env: { DB: db, ADMIN_ORIGIN: ORIGIN } });
    assert.equal(r.status, 503);
  });

  test('APIの応答にセキュリティヘッダーが付く', async () => {
    const r = await client().req('GET', '/api/session');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.match(r.headers.get('x-robots-tag'), /noindex/);
  });
});

// =====================================================================
describe('ログイン', () => {
  test('正しいダミートークンでログインでき、Cookie は安全な属性付き', async () => {
    const c = client();
    const r = await c.login();
    assert.equal(r.status, 200);
    const sc = r.headers.get('set-cookie');
    assert.match(sc, /^__Host-shn_session=[A-Za-z0-9_-]{43};/);
    for (const attr of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict']) assert.ok(sc.includes(attr), attr);
    assert.match(r.data.csrfToken, /^[A-Za-z0-9_-]{43}$/);
    const s = await c.req('GET', '/api/session');
    assert.equal(s.data.authenticated, true);
  });

  test('セッションIDそのものはDBに保存しない（ハッシュのみ）', async () => {
    const c = await authed();
    const id = c.cookie.split('=')[1];
    const rows = db.raw.prepare('SELECT id_hash FROM sessions').all();
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].id_hash, id);
    assert.equal(rows[0].id_hash, createHash('sha256').update(id).digest('hex'));
  });

  test('誤ったトークン・形式違いは同じエラー（401）', async () => {
    const wrong = 'shn_admin_' + 'x'.repeat(43);
    for (const t of [wrong, 'password', '', DUMMY_TOKEN + 'a']) {
      const r = await client().login(t);
      assert.equal(r.status, 401);
      assert.equal(r.data.error, 'invalid_credentials');
    }
  });

  test('ログインも Origin と JSON を要求する', async () => {
    assert.equal((await client().login(DUMMY_TOKEN, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await client().login(DUMMY_TOKEN, { origin: null })).status, 403);
    assert.equal((await client().login(DUMMY_TOKEN, { ctype: 'text/plain' })).status, 403);
  });

  test('同じIPから5回失敗すると、正しいトークンでも15分間ログインできない', async () => {
    for (let i = 0; i < 5; i++) assert.equal((await client().login('nope', { ip: '203.0.113.5' })).status, 401);
    const locked = await client().login(DUMMY_TOKEN, { ip: '203.0.113.5' });
    assert.equal(locked.status, 429);
    assert.equal((await client().login(DUMMY_TOKEN, { ip: '198.51.100.7' })).status, 200, '別IPは影響なし');
    advance(15 * 60 + 1);
    assert.equal((await client().login(DUMMY_TOKEN, { ip: '203.0.113.5' })).status, 200, '時間経過で解除');
  });

  test('全体で失敗が上限に達すると全IPのログインを止める', async () => {
    env.LOGIN_GLOBAL_MAX = '4';
    for (let i = 0; i < 4; i++) await client().login('nope', { ip: `192.0.2.${i + 1}` });
    assert.equal((await client().login(DUMMY_TOKEN, { ip: '192.0.2.200' })).status, 429);
  });

  test('ログイン試行のIPはハッシュで保存する', async () => {
    await client().login('nope', { ip: '203.0.113.9' });
    const row = db.raw.prepare('SELECT ip_hash FROM login_attempts').get();
    assert.ok(!row.ip_hash.includes('203.0.113.9'));
    assert.match(row.ip_hash, /^[0-9a-f]{64}$/);
  });
});

// =====================================================================
describe('セッション', () => {
  test('ログアウトすると同じCookieは使えない', async () => {
    const c = await authed();
    const old = c.cookie;
    assert.equal((await c.req('POST', '/api/logout')).status, 200);
    assert.equal((await c.req('GET', '/api/posts', null, { cookieValue: old })).status, 401);
  });

  test('すべての端末からログアウト', async () => {
    const a = await authed();
    const b = await authed();
    assert.equal((await a.req('POST', '/api/logout-all')).status, 200);
    assert.equal((await b.req('GET', '/api/posts')).status, 401);
  });

  test('24時間操作がないと失効する', async () => {
    const c = await authed();
    advance(24 * 3600 + 1);
    const r = await c.req('GET', '/api/posts');
    assert.equal(r.status, 401);
    assert.equal(r.data.error, 'session_expired');
  });

  test('操作を続けていても7日で失効する', async () => {
    const c = await authed();
    for (let d = 0; d < 7; d++) { advance(23 * 3600); assert.equal((await c.req('GET', '/api/posts')).status, 200); }
    advance(8 * 3600); // ログインから169時間（7日超）・最終操作から8時間
    assert.equal((await c.req('GET', '/api/posts')).status, 401);
  });
});

// =====================================================================
describe('CSRF', () => {
  test('CSRFトークン・Origin・JSON のいずれかが欠けると書き込みを拒否する（403）', async () => {
    const c = await authed();
    const variants = [
      { csrf: null }, { csrf: 'A'.repeat(43) }, { origin: 'http://evil.example' }, { origin: null },
      { ctype: 'text/plain' }, { ctype: 'application/x-www-form-urlencoded' },
    ];
    for (const v of variants) {
      const r = await c.req('POST', '/api/posts', validPost(), v);
      assert.equal(r.status, 403, JSON.stringify(v));
      assert.equal(r.data.error, 'csrf_rejected');
    }
    const count = db.raw.prepare("SELECT COUNT(*) AS n FROM posts WHERE slug = 'new-post'").get().n;
    assert.equal(count, 0, '拒否された書き込みは保存されていない');
  });

  test('別のセッションのCSRFトークンは使えない', async () => {
    const a = await authed();
    const b = await authed();
    const r = await a.req('POST', '/api/posts', validPost(), { csrf: b.csrf });
    assert.equal(r.status, 403);
  });
});

// =====================================================================
describe('記事の作成と入力検証', () => {
  test('下書きとして作成できる（version 1、タグ・カテゴリー付き）', async () => {
    const c = await authed();
    const r = await c.req('POST', '/api/posts', validPost());
    assert.equal(r.status, 201);
    assert.equal(r.data.post.status, 'draft');
    assert.equal(r.data.post.version, 1);
    assert.equal(r.data.post.isSample, false);
    assert.deepEqual(r.data.post.tags, ['旅行', '写真']);
  });

  test('クライアントから isSample を指定しても無視される', async () => {
    const c = await authed();
    const r = await c.req('POST', '/api/posts', validPost({ isSample: true, is_sample: 1 }));
    assert.equal(r.status, 201);
    assert.equal(r.data.post.isSample, false);
  });

  test('slug の重複（ゴミ箱・サンプルを含む）は409', async () => {
    const c = await authed();
    assert.equal((await c.req('POST', '/api/posts', validPost({ slug: 'real-post' }))).status, 409);
    assert.equal((await c.req('POST', '/api/posts', validPost({ slug: 'sample-post' }))).status, 409);
  });

  const invalid = [
    ['slug が不正', { slug: 'Bad Slug' }, 'slug'],
    ['slug の末尾ハイフン', { slug: 'bad-' }, 'slug'],
    ['存在しないカテゴリー', { category: 'nope' }, 'category'],
    ['実在しない日付', { date: '2026-02-30' }, 'date'],
    ['日付の形式違い', { date: '2026/11/22' }, 'date'],
    ['公開として作成するのにアイキャッチ未指定', { cover: '', status: 'published' }, 'cover'],
    ['未登録の画像', { cover: 'assets/img/missing.png' }, 'cover'],
    ['パストラバーサル', { cover: 'assets/img/../../secret.png' }, 'cover'],
    ['絶対パス', { cover: '/etc/passwd.png' }, 'cover'],
    ['javascript: URL', { cover: 'javascript:alert(1)' }, 'cover'],
    ['本文の不正な画像', { body: '![x](javascript:alert(1))' }, 'body'],
    ['本文の未登録画像', { body: '![x](assets/img/nope.jpg)' }, 'body'],
    ['タイトルなし', { title: '   ' }, 'title'],
    ['タイトルが長すぎる', { title: 'あ'.repeat(121) }, 'title'],
    ['制御文字', { title: 'abc\u0007' }, 'title'],
    ['タグが多すぎる', { tags: Array.from({ length: 11 }, (_, i) => 't' + i) }, 'tags'],
    ['タグが長すぎる', { tags: ['あ'.repeat(31)] }, 'tags'],
    ['型の不一致', { title: 123 }, 'title'],
    ['作成時に非公開', { status: 'private' }, 'status'],
  ];
  for (const [name, patch, field] of invalid) {
    test(`入力検証: ${name} → 422`, async () => {
      const c = await authed();
      const r = await c.req('POST', '/api/posts', validPost(patch));
      assert.equal(r.status, 422, JSON.stringify(r.data));
      assert.ok(r.data.fields && r.data.fields[field], `fields.${field}: ${JSON.stringify(r.data)}`);
    });
  }

  test('外部の https 画像は build.py と同様に許可する', async () => {
    const c = await authed();
    const r = await c.req('POST', '/api/posts', validPost({ body: '![x](https://example.com/a.jpg)' }));
    assert.equal(r.status, 201);
  });

  test('壊れたJSONは400、大きすぎる送信は413', async () => {
    const c = await authed();
    assert.equal((await c.req('POST', '/api/posts', null, { raw: '{bad' })).status, 400);
    assert.equal((await c.req('POST', '/api/posts', null, { raw: '[1,2]' })).status, 400);
    const big = JSON.stringify(validPost({ body: 'あ'.repeat(100000) }));
    assert.equal((await c.req('POST', '/api/posts', null, { raw: big })).status, 413);
  });

  test('HTMLを含むタイトルもそのまま文字列として保存される（表示側でエスケープ）', async () => {
    const c = await authed();
    const r = await c.req('POST', '/api/posts', validPost({ title: '<img src=x onerror=alert(1)>' }));
    assert.equal(r.status, 201);
    assert.equal(r.data.post.title, '<img src=x onerror=alert(1)>');
  });
});

// =====================================================================
describe('アイキャッチ画像なしの下書き（回帰テスト）', () => {
  test('画像候補が0件でも、画像なしで下書き保存できる', async () => {
    db.raw.exec('DELETE FROM media_files');
    const c = await authed();
    assert.deepEqual((await c.req('GET', '/api/media')).data.media, []);
    const r = await c.req('POST', '/api/posts', validPost({ cover: '', body: '本文のみ' }));
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.post.status, 'draft');
    assert.equal(r.data.post.cover, '');
  });

  test('cover を送らなくても（キーなし）下書き保存できる', async () => {
    const c = await authed();
    const r = await c.req('POST', '/api/posts', validPost({ cover: undefined }));
    assert.equal(r.status, 201);
    assert.equal(r.data.post.cover, '');
  });

  test('画像なしの下書きは、そのまま公開できない（422・状態は下書きのまま）', async () => {
    const c = await authed();
    const v = (await c.req('POST', '/api/posts', validPost({ cover: '' }))).data.post.version;
    const r = await c.req('POST', '/api/posts/new-post/status', { status: 'published', version: v });
    assert.equal(r.status, 422);
    assert.ok(r.data.fields.cover);
    assert.equal((await c.req('GET', '/api/posts/new-post')).data.post.status, 'draft');
  });

  test('画像を設定してから公開できる', async () => {
    const c = await authed();
    let v = (await c.req('POST', '/api/posts', validPost({ cover: '' }))).data.post.version;
    const u = await c.req('PUT', '/api/posts/new-post', validPost({ slug: undefined, version: v }));
    assert.equal(u.status, 200);
    v = u.data.post.version;
    const r = await c.req('POST', '/api/posts/new-post/status', { status: 'published', version: v });
    assert.equal(r.status, 200);
    assert.equal(r.data.post.status, 'published');
  });

  test('下書きの編集で画像を外すことはできる', async () => {
    const c = await authed();
    const v = (await c.req('POST', '/api/posts', validPost())).data.post.version;
    const r = await c.req('PUT', '/api/posts/new-post', validPost({ slug: undefined, cover: '', version: v }));
    assert.equal(r.status, 200);
    assert.equal(r.data.post.cover, '');
  });

  test('公開中の記事から画像を外す保存は422（公開中は必須）', async () => {
    const c = await authed();
    const r = await c.req('PUT', '/api/posts/real-post', validPost({ slug: undefined, cover: '', version: 1 }));
    assert.equal(r.status, 422);
    assert.ok(r.data.fields.cover);
    assert.equal((await c.req('GET', '/api/posts/real-post')).data.post.cover, 'assets/img/ok.svg');
  });

  test('非公開の記事は画像なしで保存できるが、再公開はできない', async () => {
    const c = await authed();
    const p = await c.req('POST', '/api/posts/real-post/status', { status: 'private', version: 1 });
    const u = await c.req('PUT', '/api/posts/real-post', validPost({ slug: undefined, cover: '', version: p.data.post.version }));
    assert.equal(u.status, 200);
    const r = await c.req('POST', '/api/posts/real-post/status', { status: 'published', version: u.data.post.version });
    assert.equal(r.status, 422);
    assert.ok(r.data.fields.cover);
  });

  test('下書きでも、指定した画像が不正・未登録なら422', async () => {
    const c = await authed();
    for (const cover of ['assets/img/missing.png', '../secret.png', 'javascript:alert(1)']) {
      const r = await c.req('POST', '/api/posts', validPost({ cover }));
      assert.equal(r.status, 422, cover);
      assert.ok(r.data.fields.cover, cover);
    }
  });

  test('SQL でも「公開中なのに画像なし」にはならない（読み取り後に公開された場合）', async () => {
    const c = await authed();
    const v = (await c.req('POST', '/api/posts', validPost())).data.post.version;
    // 別の画面で公開され、version もそろっている状況を直接作る
    db.raw.exec("UPDATE posts SET status = 'published' WHERE slug = 'new-post'");
    const r = await c.req('PUT', '/api/posts/new-post', validPost({ slug: undefined, cover: '', version: v }));
    assert.equal(r.status, 422);
    assert.equal((await c.req('GET', '/api/posts/new-post')).data.post.cover, 'assets/img/ok.svg');
  });
});

// =====================================================================
describe('要約・本文の保存→取得→再表示（回帰テスト）', () => {
  const EXCERPT = '要約のテキスト（一覧に表示）';
  const BODY = '# 見出し\n\n本文の1段落目です。\n\n- 箇条書き\n- 2つ目\n';

  test('画像なしの下書きで保存した要約・本文が、そのまま取得できる', async () => {
    const c = await authed();
    const created = await c.req('POST', '/api/posts', validPost({ slug: 'test-article-001', cover: '', excerpt: EXCERPT, body: BODY, status: 'draft' }));
    assert.equal(created.status, 201);
    assert.equal(created.data.post.excerpt, EXCERPT);
    assert.equal(created.data.post.body, BODY);
    const got = await c.req('GET', '/api/posts/test-article-001');
    assert.equal(got.data.post.excerpt, EXCERPT, '取得時の要約');
    assert.equal(got.data.post.body, BODY, '取得時の本文');
    const row = db.raw.prepare("SELECT excerpt, body_md FROM posts WHERE slug = 'test-article-001'").get();
    assert.equal(row.excerpt, EXCERPT, 'DB の要約');
    assert.equal(row.body_md, BODY, 'DB の本文');
  });

  test('編集で変更した要約・本文が、次の取得に反映される', async () => {
    const c = await authed();
    const v = (await c.req('POST', '/api/posts', validPost({ cover: '', excerpt: '', body: '' }))).data.post.version;
    const u = await c.req('PUT', '/api/posts/new-post', validPost({ slug: undefined, cover: '', excerpt: EXCERPT, body: BODY, version: v }));
    assert.equal(u.status, 200);
    const got = await c.req('GET', '/api/posts/new-post');
    assert.equal(got.data.post.excerpt, EXCERPT);
    assert.equal(got.data.post.body, BODY);
  });

  test('改行コード（CRLF）は LF にそろえて保存し、内容は失われない', async () => {
    const c = await authed();
    await c.req('POST', '/api/posts', validPost({ body: '1行目\r\n2行目\r\n' }));
    assert.equal((await c.req('GET', '/api/posts/new-post')).data.post.body, '1行目\n2行目\n');
  });

  test('画面が読む項目名と、API が返す項目名が一致している', async () => {
    // 画面（admin.js）は post.excerpt / post.body を表示し、fields.excerpt / fields.body の値を送信する
    const src = readFileSync(new URL('../public/admin.js', import.meta.url), 'utf8');
    for (const s of ['post.excerpt', 'post.body', 'excerpt: fields.excerpt.value', 'body: fields.body.value']) {
      assert.ok(src.includes(s), `admin.js に ${s} がありません`);
    }
    const c = await authed();
    const r = await c.req('GET', '/api/posts/real-post');
    assert.ok('excerpt' in r.data.post && 'body' in r.data.post, 'API の応答に excerpt / body がある');
    assert.ok(!('body_md' in r.data.post), 'DB の列名（body_md）をそのまま返していない');
  });
});

// =====================================================================
describe('編集と同時編集の競合', () => {
  test('同じ version からの2回目の保存は409（上書きしない）', async () => {
    const c = await authed();
    await c.req('POST', '/api/posts', validPost());
    const first = await c.req('PUT', '/api/posts/new-post', validPost({ title: 'PCで編集', tags: ['PC'], version: 1 }));
    assert.equal(first.status, 200);
    assert.equal(first.data.post.version, 2);
    const second = await c.req('PUT', '/api/posts/new-post', validPost({ title: 'スマホで編集', tags: ['スマホ'], version: 1 }));
    assert.equal(second.status, 409);
    assert.equal(second.data.error, 'version_conflict');
    assert.equal(second.data.currentVersion, 2);
    const now = await c.req('GET', '/api/posts/new-post');
    assert.equal(now.data.post.title, 'PCで編集');
    assert.deepEqual(now.data.post.tags, ['PC'], '失敗した保存のタグは反映されない');
  });

  test('version なしの更新は422、slug の変更は不可', async () => {
    const c = await authed();
    assert.equal((await c.req('PUT', '/api/posts/real-post', validPost({ slug: undefined }))).status, 422);
    const r = await c.req('PUT', '/api/posts/real-post', validPost({ slug: 'renamed', version: 1 }));
    assert.equal(r.status, 422);
    assert.ok(r.data.fields.slug);
  });

  test('存在しない記事は404', async () => {
    const c = await authed();
    assert.equal((await c.req('PUT', '/api/posts/nothing', validPost({ slug: undefined, version: 1 }))).status, 404);
    assert.equal((await c.req('GET', '/api/posts/nothing')).status, 404);
  });

  test('一覧は状態で絞り込める', async () => {
    const c = await authed();
    const all = await c.req('GET', '/api/posts');
    assert.equal(all.data.posts.length, 2);
    const pub = await c.req('GET', '/api/posts?status=published');
    assert.deepEqual(pub.data.posts.map((p) => p.slug), ['real-post']);
    assert.equal((await c.req('GET', '/api/posts?status=bad')).status, 422);
  });
});

// =====================================================================
describe('下書き・公開・非公開', () => {
  test('下書き → 公開 → 非公開 → 公開 → 下書き', async () => {
    const c = await authed();
    let v = (await c.req('POST', '/api/posts', validPost())).data.post.version;
    for (const st of ['published', 'private', 'published', 'draft']) {
      const r = await c.req('POST', '/api/posts/new-post/status', { status: st, version: v });
      assert.equal(r.status, 200, st);
      assert.equal(r.data.post.status, st);
      v = r.data.post.version;
    }
  });

  test('古い version での状態変更は409、不正な状態は422', async () => {
    const c = await authed();
    assert.equal((await c.req('POST', '/api/posts/real-post/status', { status: 'private', version: 99 })).status, 409);
    assert.equal((await c.req('POST', '/api/posts/real-post/status', { status: 'deleted', version: 1 })).status, 422);
  });

  test('架空のサンプル記事は公開できない（API）', async () => {
    const c = await authed();
    const r = await c.req('POST', '/api/posts/sample-post/status', { status: 'published', version: 1 });
    assert.equal(r.status, 422);
    assert.equal(r.data.error, 'sample_not_publishable');
    assert.equal(db.raw.prepare("SELECT status FROM posts WHERE slug='sample-post'").get().status, 'draft');
  });

  test('架空のサンプル記事は公開できない（DB制約でも拒否）', () => {
    assert.throws(() => db.raw.prepare("UPDATE posts SET status='published' WHERE slug='sample-post'").run(), /CHECK constraint/);
  });

  test('公開時に、保存済みの画像が使えなくなっていたら公開しない', async () => {
    const c = await authed();
    const v = (await c.req('POST', '/api/posts', validPost())).data.post.version;
    db.raw.exec("DELETE FROM media_files WHERE path='assets/img/other.webp'");
    const r = await c.req('POST', '/api/posts/new-post/status', { status: 'published', version: v });
    assert.equal(r.status, 422);
  });
});

// =====================================================================
describe('ゴミ箱と完全削除', () => {
  test('ゴミ箱へ移動 → 一覧から消える → ゴミ箱一覧に出る → 編集・状態変更は409', async () => {
    const c = await authed();
    const r = await c.req('POST', '/api/posts/real-post/trash', { version: 1 });
    assert.equal(r.status, 200);
    assert.ok(!(await c.req('GET', '/api/posts')).data.posts.some((p) => p.slug === 'real-post'));
    assert.ok((await c.req('GET', '/api/posts?trash=1')).data.posts.some((p) => p.slug === 'real-post'));
    const v = r.data.post.version;
    assert.equal((await c.req('POST', '/api/posts/real-post/status', { status: 'published', version: v })).data.error, 'in_trash');
    assert.equal((await c.req('PUT', '/api/posts/real-post', validPost({ slug: undefined, version: v }))).data.error, 'in_trash');
  });

  test('ゴミ箱から戻すと必ず「下書き」になる', async () => {
    const c = await authed();
    const t = await c.req('POST', '/api/posts/real-post/trash', { version: 1 });
    const r = await c.req('POST', '/api/posts/real-post/restore', { version: t.data.post.version });
    assert.equal(r.status, 200);
    assert.equal(r.data.post.status, 'draft');
    assert.equal(r.data.post.deletedAt, null);
  });

  test('完全削除はゴミ箱の記事のみ', async () => {
    const c = await authed();
    const r = await c.req('DELETE', '/api/posts/real-post', { version: 1 });
    assert.equal(r.status, 409);
    assert.equal(r.data.error, 'not_in_trash');
  });

  test('ログイン直後なら完全削除でき、タグも消える', async () => {
    const c = await authed();
    const t = await c.req('POST', '/api/posts/real-post/trash', { version: 1 });
    const r = await c.req('DELETE', '/api/posts/real-post', { version: t.data.post.version });
    assert.equal(r.status, 200);
    assert.equal((await c.req('GET', '/api/posts/real-post')).status, 404);
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM post_tags").get().n, 0);
  });

  test('ログインから15分を過ぎると完全削除は再ログインが必要（403）', async () => {
    const c = await authed();
    const t = await c.req('POST', '/api/posts/real-post/trash', { version: 1 });
    advance(16 * 60);
    const r = await c.req('DELETE', '/api/posts/real-post', { version: t.data.post.version });
    assert.equal(r.status, 403);
    assert.equal(r.data.error, 'reauth_required');
    assert.equal((await c.req('GET', '/api/posts/real-post')).status, 200, '削除されていない');
  });

  test('古い version では完全削除しない', async () => {
    const c = await authed();
    await c.req('POST', '/api/posts/real-post/trash', { version: 1 });
    assert.equal((await c.req('DELETE', '/api/posts/real-post', { version: 1 })).status, 409);
  });
});

// =====================================================================
describe('カテゴリー・タグ・画像一覧', () => {
  test('カテゴリーの追加・重複・不正・更新・削除', async () => {
    const c = await authed();
    assert.equal((await c.req('POST', '/api/categories', { slug: 'event', name: 'イベント' })).status, 201);
    assert.equal((await c.req('POST', '/api/categories', { slug: 'event', name: '重複' })).status, 409);
    assert.equal((await c.req('POST', '/api/categories', { slug: 'Bad', name: 'x' })).status, 422);
    assert.equal((await c.req('POST', '/api/categories', { slug: 'ok', name: '' })).status, 422);
    assert.equal((await c.req('PUT', '/api/categories/event', { name: 'イベント情報', description: '説明' })).status, 200);
    assert.equal((await c.req('PUT', '/api/categories/none', { name: 'x' })).status, 404);
    assert.equal((await c.req('DELETE', '/api/categories/event')).status, 200);
  });

  test('記事で使われているカテゴリー（ゴミ箱を含む）は削除できない', async () => {
    const c = await authed();
    assert.equal((await c.req('DELETE', '/api/categories/photo')).status, 409);
    await c.req('POST', '/api/posts/real-post/trash', { version: 1 });
    assert.equal((await c.req('DELETE', '/api/categories/photo')).status, 409);
  });

  test('タグの一覧・名前変更・削除（関係する記事の version が上がる）', async () => {
    const c = await authed();
    assert.deepEqual((await c.req('GET', '/api/tags')).data.tags, [{ tag: 'お知らせ', count: 1 }]);
    assert.equal((await c.req('POST', '/api/tags/rename', { from: 'お知らせ', to: 'ニュース' })).status, 200);
    let p = (await c.req('GET', '/api/posts/real-post')).data.post;
    assert.deepEqual(p.tags, ['ニュース']);
    assert.equal(p.version, 2);
    assert.equal((await c.req('POST', '/api/tags/rename', { from: 'ニュース', to: 'あ'.repeat(31) })).status, 422);
    assert.equal((await c.req('POST', '/api/tags/rename', { from: 'none', to: 'x' })).status, 404);
    assert.equal((await c.req('POST', '/api/tags/delete', { tag: 'ニュース' })).status, 200);
    p = (await c.req('GET', '/api/posts/real-post')).data.post;
    assert.deepEqual(p.tags, []);
    assert.equal(p.version, 3);
  });

  test('画像は assets/img の一覧のみ（アップロード機能なし）', async () => {
    const c = await authed();
    const r = await c.req('GET', '/api/media');
    assert.deepEqual(r.data.media, ['assets/img/ok.svg', 'assets/img/other.webp', 'assets/img/sample-photo.svg']);
  });

  test('操作は監査ログに記録される', async () => {
    const c = await authed();
    await c.req('POST', '/api/posts', validPost());
    const actions = db.raw.prepare('SELECT action FROM audit_log ORDER BY id').all().map((r) => r.action);
    assert.deepEqual(actions, ['login', 'post_create']);
  });
});

// =====================================================================
describe('広告・PR表示（ads）', () => {
  const AFF = { kind: 'affiliate', programs: ['amazon'] };
  const LINK = '\n\n[商品](https://amzn.to/abc)\n';
  const adsOf = (slug) => db.raw.prepare('SELECT ads_json FROM posts WHERE slug = ?').get(slug).ads_json;

  test('既存の記事は広告なし（ads: null・ads_json は NULL）', async () => {
    const c = await authed();
    const r = await c.req('GET', '/api/posts/real-post');
    assert.equal(r.data.post.ads, null);
    assert.equal(adsOf('real-post'), null);
    const l = await c.req('GET', '/api/posts');
    assert.ok(l.data.posts.every((p) => p.hasAds === false));
  });

  test('提携先の一覧を返す（content/ad-programs.json と同じ内容）', async () => {
    const c = await authed();
    const r = await c.req('GET', '/api/ad-programs');
    assert.equal(r.status, 200);
    const reg = JSON.parse(readFileSync(new URL('../../content/ad-programs.json', import.meta.url), 'utf8')).programs;
    assert.deepEqual(r.data.programs, Object.keys(reg).map((id) => ({ id, name: reg[id].name, linkPatterns: reg[id].linkPatterns })));
    const anon = await client().req('GET', '/api/ad-programs');
    assert.equal(anon.status, 401);
  });

  test('作成→取得→編集→再取得で広告設定が保たれる', async () => {
    const c = await authed();
    let r = await c.req('POST', '/api/posts', validPost({ ads: AFF, body: '本文' + LINK }));
    assert.equal(r.status, 201);
    assert.deepEqual(r.data.post.ads, AFF);
    assert.equal(adsOf('new-post'), '{"kind":"affiliate","programs":["amazon"]}');
    r = await c.req('GET', '/api/posts/new-post');
    assert.deepEqual(r.data.post.ads, AFF);
    // ads を送らない保存（古い画面など）では変更しない
    r = await c.req('PUT', '/api/posts/new-post', { ...validPost({ title: '題名変更', body: '本文' + LINK }), slug: undefined, ads: undefined, version: 1 });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.post.ads, AFF);
    // 企業PR に変更
    r = await c.req('PUT', '/api/posts/new-post', { ...validPost({ body: '本文' }), ads: { kind: 'sponsored', programs: [] }, version: 2 });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.post.ads, { kind: 'sponsored', programs: [] });
    // 「なし」に戻す（null / kind:none）
    r = await c.req('PUT', '/api/posts/new-post', { ...validPost({ body: '本文' }), ads: { kind: 'none' }, version: 3 });
    assert.equal(r.data.post.ads, null);
    assert.equal(adsOf('new-post'), null);
    const l = await c.req('GET', '/api/posts');
    assert.equal(l.data.posts.find((p) => p.slug === 'new-post').hasAds, false);
  });

  test('一覧に広告ありの印（hasAds）が付く', async () => {
    const c = await authed();
    await c.req('POST', '/api/posts', validPost({ ads: { kind: 'sponsored', programs: [] } }));
    const l = await c.req('GET', '/api/posts');
    assert.equal(l.data.posts.find((p) => p.slug === 'new-post').hasAds, true);
    assert.equal(l.data.posts.find((p) => p.slug === 'real-post').hasAds, false);
  });

  test('形式の誤りは422（保存されない）', async () => {
    const c = await authed();
    for (const ads of ['affiliate', [], { kind: 'banner' }, { kind: 'affiliate', programs: [] }, { kind: 'affiliate', programs: ['unknown'] },
      { kind: 'affiliate', programs: ['amazon', 'amazon'] }, { kind: 'affiliate', programs: ['amazon'], extra: 1 }]) {
      const r = await c.req('POST', '/api/posts', validPost({ ads }));
      assert.equal(r.status, 422, JSON.stringify(ads));
      assert.ok(r.data.fields.ads);
    }
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM posts WHERE slug = 'new-post'").get().n, 0);
  });

  test('下書きはアフィリエイトリンクだけでも保存できるが、広告設定なしでは公開できない', async () => {
    const c = await authed();
    let r = await c.req('POST', '/api/posts', validPost({ body: '本文' + LINK }));
    assert.equal(r.status, 201);
    r = await c.req('POST', '/api/posts/new-post/status', { status: 'published', version: 1 });
    assert.equal(r.status, 422);
    assert.match(r.data.fields.ads, /Amazonアソシエイト/);
    r = await c.req('PUT', '/api/posts/new-post', { ...validPost({ body: '本文' + LINK }), ads: AFF, version: 1 });
    r = await c.req('POST', '/api/posts/new-post/status', { status: 'published', version: 2 });
    assert.equal(r.status, 200);
    assert.equal(r.data.post.status, 'published');
  });

  test('公開中の記事：リンクを残したまま広告設定を外す保存は422', async () => {
    const c = await authed();
    let r = await c.req('PUT', '/api/posts/real-post', { ...validPost({ body: '本文' + LINK, slug: undefined }), ads: AFF, version: 1 });
    assert.equal(r.status, 200);
    r = await c.req('PUT', '/api/posts/real-post', { ...validPost({ body: '本文' + LINK, slug: undefined }), ads: null, version: 2 });
    assert.equal(r.status, 422);
    r = await c.req('PUT', '/api/posts/real-post', { ...validPost({ body: '本文' + LINK, slug: undefined }), ads: undefined, version: 2 });
    assert.equal(r.status, 200); // 送らなければ今の設定（アフィリエイト）のまま
    assert.deepEqual(r.data.post.ads, AFF);
  });

  test('普通の Amazon リンクやコード内のリンクはアフィリエイト扱いしない', async () => {
    const c = await authed();
    const body = '[普通](https://www.amazon.co.jp/dp/B0)\n\n`[x](https://amzn.to/a)`\n\n```\n[y](https://amzn.to/b)\n```\n';
    const r = await c.req('PUT', '/api/posts/real-post', { ...validPost({ body, slug: undefined }), version: 1 });
    assert.equal(r.status, 200);
  });

  test('admin/lib/ad-programs.js は content/ad-programs.json と一致している', async () => {
    const { AD_PROGRAMS } = await import('../lib/ad-programs.js');
    const reg = JSON.parse(readFileSync(new URL('../../content/ad-programs.json', import.meta.url), 'utf8')).programs;
    assert.deepEqual(JSON.parse(JSON.stringify(AD_PROGRAMS)), reg);
  });
});

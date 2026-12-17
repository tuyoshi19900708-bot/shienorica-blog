// サイトプレビュー（管理画面側）の回帰テスト：実際の admin.js を疑似 DOM で動かし、API はプロセス内で直結
//   node --test tests/preview.test.mjs
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { D1Shim } from '../dev/d1-shim.mjs';
import { applyMigrations } from '../dev/migrate.mjs';
import { handle } from '../lib/app.js';
import { startAdminApp, settle } from './fake-dom.mjs';

const DUMMY_TOKEN = 'shn_admin_' + 'TEST_ONLY_DUMMY_TOKEN_' + '0'.repeat(21);
const ORIGIN = 'http://admin.test';
let db;
let env;
let ui;
let calls; // ブラウザから送られた API リクエスト（メソッドとパス）

async function open(hash, extraEnv = {}) {
  Object.assign(env, extraEnv);
  let cookie = null;
  calls = [];
  const fetchImpl = async (path, init = {}) => {
    calls.push(`${init.method || 'GET'} ${path}`);
    if (path.startsWith('preview/')) {
      // 管理画面の静的ファイル（同期済みのプレビュー画像）
      try { return new Response(readFileSync(new URL('../public/' + path, import.meta.url))); } catch { return new Response('', { status: 404 }); }
    }
    const headers = new Headers(init.headers || {});
    if (cookie) headers.set('Cookie', cookie);
    if ((init.method || 'GET') !== 'GET') headers.set('Origin', ORIGIN);
    const res = await handle(new Request(ORIGIN + path, { method: init.method || 'GET', headers, body: init.body }), env);
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    return res;
  };
  await fetchImpl('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: DUMMY_TOKEN }) });
  calls = [];
  ui = startAdminApp({ fetchImpl, hash, confirmAnswer: () => false });
  await settle();
  return ui;
}

function nonceOf(frame) {
  return /data-nonce="([0-9a-f]{32})"/.exec(frame.getAttribute('srcdoc'))[1];
}

/** iframe から「準備完了」が届いたことにして、親画面が送るデータを取り出す（画像の読み込みを待つ） */
async function handshake(u, frame, overrides = {}) {
  u.message({ source: frame.contentWindow, origin: 'null', data: { type: 'shn-preview-ready', nonce: nonceOf(frame) }, ...overrides });
  await settle();
  return frame.contentWindow.posted;
}

function writes() { return calls.filter((c) => !c.startsWith('GET ')); }

beforeEach(() => {
  db = new D1Shim(':memory:');
  applyMigrations(db.raw);
  db.raw.exec(`
    INSERT INTO categories (slug, name, description, sort_order) VALUES ('photo','写真','',1),('travel','旅行','',2);
    INSERT INTO media_files (path) VALUES ('assets/img/shienorica-blog-start.svg');
    INSERT INTO posts (slug,title,category,excerpt,cover,body_md,status,is_sample,date,updated,version,edit_token,created_at,updated_at) VALUES
      ('draft-post','下書きの記事','photo','下書きの要約','assets/img/shienorica-blog-start.svg','下書きの本文\n','draft',0,'2026-11-22','2026-11-22',1,'',0,0),
      ('pub-post','パブリック記事','travel','公開の要約','assets/img/shienorica-blog-start.svg','公開の本文\n','published',0,'2026-11-21','2026-11-21',1,'',0,0),
      ('priv-post','非公開の記事','photo','','','非公開の本文\n','private',0,'2026-11-20','2026-11-20',1,'',0,0),
      ('trash-post','ゴミ箱の記事','photo','','','x\n','draft',0,'2026-11-19','2026-11-19',1,'',5,0,0);
  `.replace(",5,0,0)", ",0,0)"));
  db.raw.exec("UPDATE posts SET deleted_at = 5 WHERE slug = 'trash-post'");
  env = { DB: db, ADMIN_TOKEN_HASH: createHash('sha256').update(DUMMY_TOKEN).digest('hex'), ADMIN_ORIGIN: ORIGIN,
          PUBLIC_SITE_URL: 'http://localhost:8080/' };
});
afterEach(async () => {
  await settle();
  if (ui) ui.stop();
  ui = null;
  db.close();
});

// =====================================================================
describe('メニューのサイトプレビュー', () => {
  test('メニューに「サイトプレビュー」がある', async () => {
    const u = await open('#/posts');
    assert.ok(u.$$('a').some((a) => a.getAttribute('href') === '#/preview' && a.textContent === 'サイトプレビュー'));
  });

  test('下書き・公開・非公開の保存済み記事を選べ、ゴミ箱の記事は出ない', async () => {
    const u = await open('#/preview');
    assert.equal(u.heading(), 'サイトプレビュー');
    const opts = u.$('preview-post').children.map((o) => o.textContent);
    assert.deepEqual(opts.sort(), ['［下書き］下書きの記事', '［公開］パブリック記事', '［非公開］非公開の記事'].sort());
  });

  for (const [slug, label] of [['draft-post', '未公開プレビュー（下書き）'], ['priv-post', '未公開プレビュー（非公開）'], ['pub-post', '公開中の記事のプレビュー']]) {
    test(`状態の表示：${slug} → ${label}`, async () => {
      const u = await open('#/preview');
      u.type('preview-post', slug);
      u.$('preview-post').dispatchEvent({ type: 'change' });
      await settle();
      assert.equal(u.doc.body.querySelector('.preview-status').textContent, label);
      const [msg] = await handshake(u, u.doc.body.querySelector('iframe'));
      assert.equal(msg.data.post.status, slug === 'draft-post' ? 'draft' : slug === 'priv-post' ? 'private' : 'published');
      assert.equal(msg.data.post.unsaved, false);
    });
  }

  test('公開サイトを別タブで開くリンク（noopener noreferrer）', async () => {
    const u = await open('#/preview');
    const a = u.$$('a').find((x) => x.textContent === '公開サイトを別タブで開く');
    assert.ok(a);
    assert.equal(a.getAttribute('href'), 'http://localhost:8080/');
    assert.equal(a.getAttribute('target'), '_blank');
    assert.equal(a.getAttribute('rel'), 'noopener noreferrer');
  });

  test('公開サイトの URL が不正・未設定ならリンクを作らない', async () => {
    const u = await open('#/preview', { PUBLIC_SITE_URL: 'javascript:alert(1)' });
    assert.ok(!u.$$('a').some((x) => x.textContent === '公開サイトを別タブで開く'));
    assert.match(u.doc.body.textContent, /公開サイトの URL が未設定です/);
  });

  test('プレビュー操作では GET 以外の API を呼ばず、DB も変わらない', async () => {
    const before = JSON.stringify(db.raw.prepare('SELECT * FROM posts ORDER BY id').all());
    const u = await open('#/preview');
    for (const slug of ['pub-post', 'priv-post']) {
      u.type('preview-post', slug);
      u.$('preview-post').dispatchEvent({ type: 'change' });
      await settle();
    }
    u.button('記事カード').click();
    u.button('スマートフォン').click();
    await handshake(u, u.doc.body.querySelector('iframe'));
    await settle();
    assert.deepEqual(writes(), []);
    assert.equal(JSON.stringify(db.raw.prepare('SELECT * FROM posts ORDER BY id').all()), before);
  });
});

// =====================================================================
describe('iframe の隔離と postMessage', () => {
  test('sandbox は allow-scripts だけ。srcdoc に記事データを含まない', async () => {
    const u = await open('#/preview');
    const frame = u.doc.body.querySelector('iframe');
    assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
    assert.equal(frame.getAttribute('referrerpolicy'), 'no-referrer');
    const srcdoc = frame.getAttribute('srcdoc');
    // 記事データ・認証情報（セッション Cookie 名、CSRF トークンの値、トークン）が入っていないこと
    const session = await handle(new Request(ORIGIN + '/api/login', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: DUMMY_TOKEN }) }), env);
    const csrfValue = (await session.json()).csrfToken;
    for (const text of ['下書きの記事', '下書きの要約', '下書きの本文', 'パブリック記事', '__Host-shn_session', csrfValue, 'shn_admin_', 'X-CSRF-Token']) {
      assert.ok(!srcdoc.includes(text), `srcdoc に ${text} が含まれている`);
    }
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(srcdoc)[1];
    assert.match(csp, /^default-src 'none'; script-src ('sha256-[A-Za-z0-9+/=]+' ?){4}; style-src ('sha256-[A-Za-z0-9+/=]+' ?){2}; img-src data:; connect-src 'none'/);
    assert.ok(!/https?:/.test(csp), 'iframe から読み込める外部の場所はない');
    assert.ok(!/<script src=|<link /.test(srcdoc), '外部ファイルを読み込まない（すべて埋め込み）');
    assert.ok(!srcdoc.includes('{{NONCE}}'));
    assert.match(srcdoc, new RegExp(`data-nonce="${nonceOf(frame)}"`));
    assert.ok(!/BlogData\s*=\s*\{[^}]*fetch/.test(srcdoc), '公開サイトのデータ取得処理（data.js）は使わない');
  });

  test('準備完了の合図が届くまでデータを送らない', async () => {
    const u = await open('#/preview');
    const frame = u.doc.body.querySelector('iframe');
    assert.equal(frame.contentWindow.posted.length, 0);
    const posted = await handshake(u, frame);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].data.type, 'shn-preview-data');
    assert.equal(posted[0].data.nonce, nonceOf(frame));
    assert.equal(posted[0].target, '*');
    const img = posted[0].data.images['assets/img/shienorica-blog-start.svg'];
    assert.match(img, /^data:image\/svg\+xml;base64,/, 'アイキャッチ画像を data: 画像で渡す');
    assert.equal(Buffer.from(img.split(',')[1], 'base64').toString('utf8'),
      readFileSync(new URL('../../assets/img/shienorica-blog-start.svg', import.meta.url), 'utf8'));
    assert.ok(!JSON.stringify(posted[0].data).includes('csrf'), '認証情報を渡さない');
  });

  test('送信元・合言葉・origin・形式が違う合図は無視する', async () => {
    const u = await open('#/preview');
    const frame = u.doc.body.querySelector('iframe');
    const nonce = nonceOf(frame);
    const other = { postMessage() { throw new Error('ほかのウィンドウに送ってはいけない'); } };
    u.message({ source: other, origin: 'null', data: { type: 'shn-preview-ready', nonce } });
    u.message({ source: frame.contentWindow, origin: 'null', data: { type: 'shn-preview-ready', nonce: 'f'.repeat(32) } });
    u.message({ source: frame.contentWindow, origin: 'http://evil.example', data: { type: 'shn-preview-ready', nonce } });
    u.message({ source: frame.contentWindow, origin: 'null', data: { type: 'other', nonce } });
    u.message({ source: frame.contentWindow, origin: 'null', data: 'shn-preview-ready' });
    assert.equal(frame.contentWindow.posted.length, 0);
    await handshake(u, frame);
    await handshake(u, frame);
    assert.equal(frame.contentWindow.posted.length, 1, '同じ iframe に二度は送らない');
  });
});

// =====================================================================
describe('プレビューが表示できないとき（古い CSP など）', () => {
  test('一定時間「準備完了」が届かなければ、再起動の案内を表示する', async () => {
    const u = await open('#/preview');
    assert.equal(u.doc.body.querySelector('.preview-timeout'), null);
    u.runTimers();
    const notice = u.doc.body.querySelector('.preview-timeout');
    assert.ok(notice, '案内が出る');
    assert.match(notice.textContent, /wrangler pages dev を再起動/);
    assert.equal(notice.getAttribute('role'), 'alert');
  });

  test('正常に表示されたときは案内を出さない', async () => {
    const u = await open('#/preview');
    await handshake(u, u.doc.body.querySelector('iframe'));
    u.runTimers();
    assert.equal(u.doc.body.querySelector('.preview-timeout'), null);
  });

  test('切り替え済みの古い iframe の時間切れでは案内を出さない', async () => {
    const u = await open('#/preview');
    u.button('記事カード').click();           // 新しい iframe に置き換わる（古い iframe は外れる）
    await handshake(u, u.doc.body.querySelector('iframe'));
    u.runTimers();
    assert.equal(u.doc.body.querySelector('.preview-timeout'), null);
  });

  test('案内が出た後に表示を切り替えると、案内は消えて再試行する', async () => {
    const u = await open('#/preview');
    u.runTimers();
    assert.ok(u.doc.body.querySelector('.preview-timeout'));
    u.button('記事カード').click();
    assert.equal(u.doc.body.querySelector('.preview-timeout'), null);
  });
});

// =====================================================================
describe('編集画面のプレビュー', () => {
  async function editAndPreview(u) {
    u.type('f-title', '未保存のタイトル<script>');
    u.type('f-excerpt', '未保存の要約');
    u.type('f-body', '# 未保存の本文\n\n![外部](https://evil.example/x.png)');
    u.type('f-category', 'travel');
    u.type('f-cover', 'assets/img/shienorica-blog-start.svg');
    u.type('f-tags', 'タグA, タグB、タグA');
    u.button('プレビュー').click();
    await settle();
  }

  test('未保存の入力をそのままプレビューに渡す（保存はしない）', async () => {
    const u = await open('#/edit/draft-post');
    await editAndPreview(u);
    const overlay = u.doc.body.querySelector('.preview-overlay');
    assert.ok(overlay, 'プレビューが開く');
    assert.match(overlay.querySelector('.preview-status').textContent, /未公開プレビュー（下書き）（未保存の変更を含む）/);
    const [msg] = await handshake(u, overlay.querySelector('iframe'));
    assert.deepEqual(
      JSON.parse(JSON.stringify(msg.data.post)),
      { title: '未保存のタイトル<script>', category: 'travel', excerpt: '未保存の要約', cover: 'assets/img/shienorica-blog-start.svg',
        body: '# 未保存の本文\n\n![外部](https://evil.example/x.png)', date: '2026-11-22', updated: '2026-11-22',
        status: 'draft', isSample: false, unsaved: true, tags: ['タグA', 'タグB'] });
    assert.deepEqual(msg.data.categories.map((c) => c.slug), ['photo', 'travel']);
    assert.deepEqual(writes(), [], 'プレビューで書き込み API を呼ばない');
    assert.equal(db.raw.prepare("SELECT title FROM posts WHERE slug='draft-post'").get().title, '下書きの記事', 'DB は変わらない');
  });

  test('プレビューを閉じても入力内容と未保存の状態が残る', async () => {
    const u = await open('#/edit/draft-post');
    await editAndPreview(u);
    u.button('プレビューを閉じる').click();
    assert.equal(u.doc.body.querySelector('.preview-overlay'), null);
    assert.equal(u.$('f-title').value, '未保存のタイトル<script>');
    assert.equal(u.$('f-body').value, '# 未保存の本文\n\n![外部](https://evil.example/x.png)');
    assert.equal(u.beforeUnload(), true, '再読み込みの警告は有効なまま');
    u.navigate('#/posts');
    await settle();
    assert.equal(u.confirms.length, 1, '画面移動の確認も有効なまま');
    assert.equal(u.heading(), '記事の編集');
  });

  test('Esc キーでも閉じられる', async () => {
    const u = await open('#/edit/draft-post');
    await editAndPreview(u);
    u.doc.body.querySelector('.preview-overlay').dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(u.doc.body.querySelector('.preview-overlay'), null);
    assert.equal(u.$('f-excerpt').value, '未保存の要約');
  });

  test('新規作成（未保存）もプレビューでき、記事は作られない', async () => {
    const u = await open('#/new');
    u.type('f-slug', 'brand-new');
    u.type('f-title', '新しい記事');
    u.type('f-body', '本文');
    u.button('プレビュー').click();
    await settle();
    const [msg] = await handshake(u, u.doc.body.querySelector('.preview-overlay iframe'));
    assert.equal(msg.data.post.title, '新しい記事');
    assert.equal(msg.data.post.status, 'draft');
    assert.equal(msg.data.post.unsaved, true);
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM posts WHERE slug='brand-new'").get().n, 0);
    assert.deepEqual(writes(), []);
  });

  test('PC・スマートフォン、記事詳細・記事カードを切り替えられる', async () => {
    const u = await open('#/edit/pub-post');
    u.button('プレビュー').click();
    await settle();
    const stage = u.doc.body.querySelector('.preview-stage');
    assert.equal(stage.getAttribute('data-device'), 'pc');
    const first = stage.querySelector('iframe');
    u.button('スマートフォン').click();
    assert.equal(stage.getAttribute('data-device'), 'mobile');
    assert.equal(stage.querySelector('iframe'), first, '表示サイズの切り替えでは作り直さない');
    u.button('記事カード').click();
    const card = stage.querySelector('iframe');
    assert.notEqual(card, first);
    assert.match(card.getAttribute('srcdoc'), /data-page="home"/);
    assert.match(first.getAttribute('srcdoc'), /data-page="post"/);
    const [msg] = await handshake(u, card);
    assert.equal(msg.data.view, 'card');
    assert.equal(u.button('記事カード').getAttribute('aria-pressed'), 'true');
    assert.equal(u.button('PC').getAttribute('aria-pressed'), 'false');
  });

  test('サンプル記事も公開せずにプレビューできる', async () => {
    db.raw.exec("UPDATE posts SET is_sample = 1 WHERE slug = 'draft-post'");
    const u = await open('#/edit/draft-post');
    u.button('プレビュー').click();
    await settle();
    const [msg] = await handshake(u, u.doc.body.querySelector('iframe'));
    assert.equal(msg.data.post.isSample, true);
    assert.equal(db.raw.prepare("SELECT status FROM posts WHERE slug='draft-post'").get().status, 'draft');
  });
});

// =====================================================================
describe('API と構成', () => {
  test('セッション確認は公開サイトの URL を返す（未ログインでは返さない・不正な値は null）', async () => {
    const r = await handle(new Request(ORIGIN + '/api/session'), env);
    assert.equal((await r.json()).publicSiteUrl, undefined);
    const login = await handle(new Request(ORIGIN + '/api/login', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: DUMMY_TOKEN }) }), env);
    assert.equal((await login.json()).publicSiteUrl, 'http://localhost:8080/');
    env.PUBLIC_SITE_URL = 'javascript:alert(1)';
    const login2 = await handle(new Request(ORIGIN + '/api/login', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: DUMMY_TOKEN }) }), env);
    assert.equal((await login2.json()).publicSiteUrl, null);
  });

  test('admin.js の iframe に危険な sandbox 許可がない', () => {
    // コメント（説明文）を除いたコード部分だけを調べる
    const src = readFileSync(new URL('../public/admin.js', import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const bad of ['allow-same-origin', 'allow-forms', 'allow-popups', 'allow-top-navigation', 'allow-modals']) {
      assert.ok(!src.includes(bad), `admin.js に ${bad} がある`);
    }
    assert.match(src, /sandbox: 'allow-scripts'/);
  });

  test('管理画面の CSP（frame-ancestors none など）は緩めていない', () => {
    const headers = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
    assert.match(headers, /frame-ancestors 'none'/);
    assert.match(headers, /X-Frame-Options: DENY/);
    assert.match(headers, /img-src 'self' data:;/);
    assert.match(headers, /connect-src 'self'/);
  });
});

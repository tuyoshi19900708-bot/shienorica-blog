// 広告・PR表示（管理画面の編集画面・一覧・プレビュー）の回帰テスト
//   node --test tests/ads-ui.test.mjs
// 実際の admin.js を疑似 DOM で動かし、API はプロセス内で直結する（DB はメモリ上の使い捨て。ファイル・本物の D1 は使わない）
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { D1Shim } from '../dev/d1-shim.mjs';
import { applyMigrations } from '../dev/migrate.mjs';
import { handle } from '../lib/app.js';
import { startAdminApp, settle } from './fake-dom.mjs';

const DUMMY_TOKEN = 'shn_admin_' + 'TEST_ONLY_DUMMY_TOKEN_' + '0'.repeat(21);
const ORIGIN = 'http://admin.test';
let db;
let env;
let ui;
let calls;
let answer; // 確認ダイアログへの答え

async function open(hash) {
  let cookie = null;
  calls = [];
  const fetchImpl = async (path, init = {}) => {
    calls.push(`${init.method || 'GET'} ${path}`);
    if (path.startsWith('preview/')) return new Response('', { status: 404 }); // 画像は読み込まない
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
  if (ui) ui.stop();
  ui = startAdminApp({ fetchImpl, hash, confirmAnswer: () => answer });
  await settle();
  return ui;
}

function writes() { return calls.filter((c) => !c.startsWith('GET ')); }
const adsJson = (slug) => db.raw.prepare('SELECT ads_json FROM posts WHERE slug = ?').get(slug).ads_json;
const inputs = (u, name) => u.$$('input').filter((i) => i.getAttribute('name') === name);
const kind = (u, v) => inputs(u, 'ads-kind').find((i) => i.value === v);
const prog = (u, v) => inputs(u, 'ads-program').find((i) => i.value === v);
/** ブラウザで選択肢を選んだときと同じ（ラジオは同じ名前のほかの選択を外す）。change イベントを発生させる */
function choose(u, el, on = true) {
  if (el.getAttribute('type') === 'radio') for (const r of inputs(u, el.getAttribute('name'))) r.checked = false;
  el.checked = on;
  el.dispatchEvent({ type: 'change', bubbles: true });
}

beforeEach(() => {
  answer = false;
  db = new D1Shim(':memory:');
  applyMigrations(db.raw);
  db.raw.exec(`
    INSERT INTO categories (slug, name, description, sort_order) VALUES ('photo','写真','',1),('travel','旅行','',2);
    INSERT INTO media_files (path) VALUES ('assets/img/shienorica-blog-start.svg');
    INSERT INTO posts (slug,title,category,excerpt,cover,body_md,status,is_sample,date,updated,version,edit_token,created_at,updated_at) VALUES
      ('draft-post','下書きの記事','photo','下書きの要約','assets/img/shienorica-blog-start.svg','下書きの本文\n','draft',0,'2026-11-22','2026-11-22',1,'',0,0),
      ('pub-post','パブリック記事','travel','公開の要約','assets/img/shienorica-blog-start.svg','公開の本文\n','published',0,'2026-11-21','2026-11-21',1,'',0,0);
  `);
  env = { DB: db, ADMIN_TOKEN_HASH: createHash('sha256').update(DUMMY_TOKEN).digest('hex'), ADMIN_ORIGIN: ORIGIN,
          PUBLIC_SITE_URL: 'http://localhost:8080/' };
});
afterEach(async () => {
  await settle();
  if (ui) ui.stop();
  ui = null;
  db.close();
});

describe('広告・PR表示（管理画面）', () => {
  test('既存記事は「なし」が選ばれ、提携先は選べない状態', async () => {
    const u = await open('#/edit/draft-post');
    assert.ok(u.$$('fieldset.ads-field').length === 1, '広告・PR表示の欄がある');
    assert.equal(kind(u, 'none').checked, true);
    assert.equal(kind(u, 'affiliate').checked, false);
    assert.equal(kind(u, 'sponsored').checked, false);
    assert.equal(prog(u, 'amazon').checked, false);
    assert.equal(prog(u, 'amazon').disabled, true);
    assert.equal(adsJson('draft-post'), null);
  });

  test('広告区分と提携先を設定して保存→再読み込みで残る→「なし」に戻せる', async () => {
    let u = await open('#/edit/draft-post');
    choose(u, kind(u, 'affiliate'));
    assert.equal(prog(u, 'amazon').disabled, false, 'アフィリエイトを選ぶと提携先を選べる');
    choose(u, prog(u, 'amazon'));
    u.button('保存').click();
    await settle();
    assert.equal(adsJson('draft-post'), '{"kind":"affiliate","programs":["amazon"]}');

    u = await open('#/edit/draft-post'); // 再読み込み
    assert.equal(kind(u, 'affiliate').checked, true);
    assert.equal(prog(u, 'amazon').checked, true);

    choose(u, kind(u, 'sponsored'));
    u.button('保存').click();
    await settle();
    assert.equal(adsJson('draft-post'), '{"kind":"sponsored","programs":["amazon"]}');

    choose(u, kind(u, 'none'));
    u.button('保存').click();
    await settle();
    assert.equal(adsJson('draft-post'), null);
    u = await open('#/edit/draft-post');
    assert.equal(kind(u, 'none').checked, true);
  });

  test('広告区分の変更は「未保存の変更」として扱う', async () => {
    const u = await open('#/edit/draft-post');
    choose(u, kind(u, 'sponsored'));
    answer = false; // 「移動しますか？」に「いいえ」
    u.navigate('#/posts');
    await settle();
    assert.equal(u.confirms.length, 1, '移動前に確認が出る');
    assert.equal(u.heading(), '記事の編集', '編集画面に留まる');
    assert.equal(kind(u, 'sponsored').checked, true, '選択は残る');
    assert.equal(u.beforeUnload(), true, '再読み込み・タブを閉じる前にも警告');
    assert.equal(adsJson('draft-post'), null, '保存はされていない');
  });

  test('アフィリエイトで提携先未選択なら保存できず、広告欄にエラー', async () => {
    const u = await open('#/edit/draft-post');
    choose(u, kind(u, 'affiliate'));
    u.button('保存').click();
    await settle();
    assert.match(u.$('e-ads').textContent, /提携先を1つ以上/);
    assert.equal(adsJson('draft-post'), null);
    assert.equal(db.raw.prepare("SELECT version FROM posts WHERE slug='draft-post'").get().version, 1, '記事は更新されていない');
  });

  test('プレビューに広告設定（表示名・リンク判定パターンつき）を渡し、保存はしない', async () => {
    const u = await open('#/edit/draft-post');
    choose(u, kind(u, 'affiliate'));
    choose(u, prog(u, 'amazon'));
    u.button('プレビュー').click();
    await settle();
    const frame = u.doc.body.querySelector('.preview-overlay').querySelector('iframe');
    const nonce = /data-nonce="([0-9a-f]{32})"/.exec(frame.getAttribute('srcdoc'))[1];
    u.message({ source: frame.contentWindow, origin: 'null', data: { type: 'shn-preview-ready', nonce } });
    await settle();
    const [msg] = frame.contentWindow.posted;
    const ads = JSON.parse(JSON.stringify(msg.data.post.ads));
    assert.equal(ads.kind, 'affiliate');
    assert.deepEqual(ads.programs, ['amazon']);
    assert.deepEqual(ads.programNames, ['Amazonアソシエイト']);
    assert.ok(ads.linkPatterns.length >= 1);
    assert.deepEqual(writes(), [], 'プレビューで書き込み API を呼ばない');
    assert.equal(adsJson('draft-post'), null, 'DB は変わらない');
  });

  test('一覧で広告ありの記事だけに PR の印', async () => {
    db.raw.exec(`UPDATE posts SET ads_json = '{"kind":"sponsored","programs":[]}' WHERE slug = 'pub-post'`);
    const u = await open('#/posts');
    const items = u.$$('li.item');
    const pub = items.find((li) => li.textContent.includes('パブリック記事'));
    const draft = items.find((li) => li.textContent.includes('下書きの記事'));
    assert.ok(pub.querySelector('span.st-ads'), '広告ありの記事に PR');
    assert.equal(pub.querySelector('span.st-ads').textContent, 'PR');
    assert.equal(draft.querySelector('span.st-ads'), null, '広告なしの記事には出ない');
  });
});

// 未保存データ消失防止の回帰テスト（実際の admin.js を疑似 DOM で動かし、API はプロセス内で直結）
//   node --test tests/editor-guard.test.mjs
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
let answer; // confirm() に返す値（true=移動する / false=移動をキャンセル）

/** ブラウザの fetch の代わり：Cookie を保持し、同一オリジンの Origin を付けて API へ渡す */
async function makeFetch() {
  let cookie = null;
  const fetchImpl = async (path, init = {}) => {
    const headers = new Headers(init.headers || {});
    if (cookie) headers.set('Cookie', cookie);
    if ((init.method || 'GET') !== 'GET') headers.set('Origin', ORIGIN);
    const res = await handle(new Request(ORIGIN + path, { method: init.method || 'GET', headers, body: init.body }), env);
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    return res;
  };
  const r = await fetchImpl('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: DUMMY_TOKEN }) });
  assert.equal(r.status, 200);
  return fetchImpl;
}

async function open(hash) {
  ui = startAdminApp({ fetchImpl: await makeFetch(), hash, confirmAnswer: () => answer });
  await settle();
  return ui;
}

beforeEach(() => {
  db = new D1Shim(':memory:');
  applyMigrations(db.raw);
  db.raw.exec(`
    INSERT INTO categories (slug, name, description, sort_order) VALUES ('photo','写真','',1);
    INSERT INTO posts (slug,title,category,excerpt,cover,body_md,status,is_sample,date,updated,version,edit_token,created_at,updated_at)
      VALUES ('existing','既存の記事','photo','既存の要約','','既存の本文\n','draft',0,'2026-11-21','2026-11-21',1,'',0,0);
  `);
  env = { DB: db, ADMIN_TOKEN_HASH: createHash('sha256').update(DUMMY_TOKEN).digest('hex'), ADMIN_ORIGIN: ORIGIN };
  answer = false;
});
afterEach(async () => {
  await settle(); // 画面側の非同期処理が終わってから DB を閉じる
  if (ui) ui.stop();
  ui = null;
  db.close();
});

function fillNewPost(u, slug = 'guard-test') {
  u.type('f-slug', slug);
  u.type('f-title', 'ガードの確認');
  u.type('f-category', 'photo');
  u.type('f-excerpt', '入力した要約');
  u.type('f-body', '入力した本文');
}

// =====================================================================
describe('新規作成画面', () => {
  test('未入力なら確認なしで移動できる', async () => {
    const u = await open('#/new');
    assert.equal(u.heading(), '新規作成');
    u.navigate('#/posts');
    await settle();
    assert.equal(u.confirms.length, 0);
    assert.equal(u.heading(), '記事');
  });

  test('入力後に別ページへ移動すると確認が出て、キャンセルすると入力内容が残る', async () => {
    const u = await open('#/new');
    fillNewPost(u);
    answer = false;
    u.navigate('#/categories');
    await settle();
    assert.equal(u.confirms.length, 1, '確認ダイアログが出る');
    assert.match(u.confirms[0], /保存していない変更があります/);
    assert.equal(u.heading(), '新規作成', '画面は移動しない');
    assert.equal(u.hash, '#/new', 'URL も元に戻る');
    assert.equal(u.$('f-excerpt').value, '入力した要約', '要約が残る');
    assert.equal(u.$('f-body').value, '入力した本文', '本文が残る');
    assert.equal(u.$('f-title').value, 'ガードの確認');
    assert.equal(u.beforeUnload(), true, 'キャンセル後も再読み込み警告は有効');
  });

  test('確認で「移動する」を選ぶと移動し、警告は解除される', async () => {
    const u = await open('#/new');
    fillNewPost(u);
    answer = true;
    u.navigate('#/posts');
    await settle();
    assert.equal(u.confirms.length, 1);
    assert.equal(u.heading(), '記事');
    assert.equal(u.beforeUnload(), false);
  });

  test('下書き保存に成功すると警告が解除され、確認なしで移動できる', async () => {
    const u = await open('#/new');
    fillNewPost(u);
    assert.equal(u.beforeUnload(), true, '保存前は再読み込み警告あり');
    u.button('下書き保存').click();
    await settle();
    assert.equal(u.hash, '#/edit/guard-test', '保存後は編集画面の URL');
    assert.equal(u.heading(), '記事の編集');
    assert.equal(u.$('f-excerpt').value, '入力した要約', '保存後も要約が表示される');
    assert.equal(u.$('f-body').value, '入力した本文\n', '保存後も本文が表示される');
    assert.equal(u.beforeUnload(), false, '保存後は再読み込み警告なし');
    u.navigate('#/posts');
    await settle();
    assert.equal(u.confirms.length, 0);
    assert.equal(u.heading(), '記事');
    const row = db.raw.prepare("SELECT excerpt, body_md FROM posts WHERE slug='guard-test'").get();
    assert.deepEqual({ ...row }, { excerpt: '入力した要約', body_md: '入力した本文\n' });
  });

  test('保存に失敗（入力エラー）したら警告は残り、移動をキャンセルすると入力が残る', async () => {
    const u = await open('#/new');
    fillNewPost(u, 'Bad Slug');
    u.button('下書き保存').click();
    await settle();
    assert.match(u.$('e-slug').textContent, /半角英小文字/, 'エラーが表示される');
    assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM posts').get().n, 1, '保存されていない');
    assert.equal(u.beforeUnload(), true, '失敗後も再読み込み警告あり');
    answer = false;
    u.navigate('#/trash');
    await settle();
    assert.equal(u.confirms.length, 1);
    assert.equal(u.heading(), '新規作成');
    assert.equal(u.$('f-body').value, '入力した本文');
    assert.equal(u.$('e-slug').textContent.length > 0, true, 'エラー表示も残る');
  });

  test('ログアウトも未保存なら確認し、キャンセルすると画面が残る', async () => {
    const u = await open('#/new');
    fillNewPost(u);
    answer = false;
    u.button('ログアウト').click();
    await settle();
    assert.equal(u.confirms.length, 1);
    assert.equal(u.heading(), '新規作成');
    assert.equal(u.$('f-excerpt').value, '入力した要約');
  });
});

// =====================================================================
describe('編集画面', () => {
  test('開いただけでは警告しない', async () => {
    const u = await open('#/edit/existing');
    assert.equal(u.heading(), '記事の編集');
    assert.equal(u.$('f-excerpt').value, '既存の要約');
    assert.equal(u.beforeUnload(), false);
    u.navigate('#/posts');
    await settle();
    assert.equal(u.confirms.length, 0);
  });

  test('変更後の移動は確認し、キャンセルで入力が残る。保存後は確認なし', async () => {
    const u = await open('#/edit/existing');
    u.type('f-body', '書き換えた本文');
    answer = false;
    u.navigate('#/tags');
    await settle();
    assert.equal(u.confirms.length, 1);
    assert.equal(u.hash, '#/edit/existing');
    assert.equal(u.$('f-body').value, '書き換えた本文');

    u.button('保存').click();
    await settle();
    assert.equal(u.beforeUnload(), false);
    assert.equal(db.raw.prepare("SELECT body_md FROM posts WHERE slug='existing'").get().body_md, '書き換えた本文\n');
    u.navigate('#/tags');
    await settle();
    assert.equal(u.confirms.length, 1, '保存後は新たな確認なし');
    assert.equal(u.heading(), 'タグ');
  });

  test('同時編集の競合で保存に失敗しても、警告は残り入力も消えない', async () => {
    const u = await open('#/edit/existing');
    u.type('f-excerpt', 'この画面での変更');
    db.raw.exec("UPDATE posts SET version = version + 1 WHERE slug='existing'"); // 別の端末で更新された状態
    u.button('保存').click();
    await settle();
    assert.match(u.doc.body.textContent, /ほかの画面（別の端末やタブ）でこの記事が更新されています/);
    assert.equal(u.$('f-excerpt').value, 'この画面での変更');
    assert.equal(u.beforeUnload(), true);
    answer = false;
    u.navigate('#/posts');
    await settle();
    assert.equal(u.confirms.length, 1);
    assert.equal(u.heading(), '記事の編集');
  });

  test('「移動する」を選ぶと変更は破棄され、DBは変更されない', async () => {
    const u = await open('#/edit/existing');
    u.type('f-title', '保存しないタイトル');
    answer = true;
    u.navigate('#/posts');
    await settle();
    assert.equal(u.heading(), '記事');
    assert.equal(db.raw.prepare("SELECT title FROM posts WHERE slug='existing'").get().title, '既存の記事');
  });
});

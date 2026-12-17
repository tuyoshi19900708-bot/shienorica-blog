// サイトプレビュー（iframe 側）の回帰テスト
// 骨組み（preview/shells.js）に埋め込まれた「実際に iframe 内で動くスクリプト」
// （公開サイトの markdown.js / site.js / pages.js と preview-frame.js）を簡易 DOM 上で実行し、描画結果を検証する。
//   node --test tests/preview-frame.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const NONCE = 'a'.repeat(32);
const SVG_DATA = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

function shellScripts(view) {
  const js = read('../public/preview/shells.js');
  const shells = JSON.parse(js.slice(js.indexOf('=') + 1).trim().replace(/;$/, ''));
  const scripts = [...shells[view].matchAll(/<script(?: data-nonce="\{\{NONCE\}\}")?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 4, '埋め込みスクリプトは4つ');
  return scripts;
}

/** iframe の中身を簡易 DOM で起動する */
function bootFrame(page) {
  const listeners = { doc: {}, win: {} };
  const els = {};
  const appended = [];
  const fetches = [];
  function stub(id) {
    return {
      id, innerHTML: '', hidden: false, attrs: {}, textContent: '', className: '',
      setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; },
      addEventListener() {}, classList: { toggle() {}, add() {}, remove() {} },
      querySelector(sel) { return (this.kids ||= {})[sel] ||= stub(id + ' ' + sel); },
      appendChild(c) { appended.push(c); return c; },
    };
  }
  const parentPosts = [];
  const parent = { postMessage(data, target) { parentPosts.push({ data, target }); } };
  const document = {
    title: '',
    currentScript: { getAttribute: (k) => (k === 'data-nonce' ? NONCE : null) },
    body: { getAttribute: (k) => (k === 'data-page' ? page : null), appendChild(c) { appended.push(c); return c; } },
    getElementById: (id) => (els[id] ||= stub(id)),
    querySelector: () => stub('meta'),
    querySelectorAll: () => [],
    createElement: () => stub('created'),
    addEventListener: (t, fn) => { (listeners.doc[t] ||= []).push(fn); },
  };
  const ctx = {
    document, parent, URLSearchParams, Promise, setTimeout, Object, Array, String, JSON, encodeURIComponent,
    location: { search: '' },
    fetch: (...a) => { fetches.push(a); throw new Error('プレビューからネットワークに接続してはいけない'); },
    addEventListener: (t, fn) => { (listeners.win[t] ||= []).push(fn); },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  shellScripts(page === 'home' ? 'card' : 'post').forEach((code, i) => vm.runInContext(code, ctx, { filename: `inline-${i}.js` }));
  for (const fn of listeners.doc.DOMContentLoaded || []) fn();
  return {
    ctx, els, appended, parentPosts, fetches,
    send(data, source = parent) { for (const fn of listeners.win.message || []) fn({ source, data }); },
    clickLink() {
      const ev = { target: { tagName: 'A', parentNode: null }, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      for (const fn of listeners.doc.click || []) fn(ev);
      return ev.defaultPrevented;
    },
  };
}

const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); await new Promise((r) => setTimeout(r, 5)); };
const bannerOf = (f) => f.appended.find((n) => /shn-preview-banner/.test(n.className));

function message(overrides = {}, post = {}) {
  return {
    type: 'shn-preview-data', nonce: NONCE, view: 'post',
    categories: [{ slug: 'photo', name: '写真', description: '' }],
    images: { 'assets/img/shienorica-blog-start.svg': SVG_DATA },
    post: {
      title: 'プレビュー記事', category: 'photo', excerpt: '要約', cover: 'assets/img/shienorica-blog-start.svg',
      body: '# 見出し\n本文です。', date: '2026-11-22', updated: '2026-11-22', status: 'draft', isSample: false,
      unsaved: true, tags: ['タグA'], ...post,
    },
    ...overrides,
  };
}

// =====================================================================
describe('準備完了の合図と受け取り', () => {
  test('読み込み後に、合言葉付きの「準備完了」を親へ送る', () => {
    const f = bootFrame('post');
    assert.deepEqual(JSON.parse(JSON.stringify(f.parentPosts)), [{ data: { type: 'shn-preview-ready', nonce: NONCE }, target: '*' }]);
  });

  test('正しいメッセージで、公開サイトと同じ記事ページを描画する', async () => {
    const f = bootFrame('post');
    f.send(message());
    await settle();
    const html = f.els['article-root'].innerHTML;
    assert.match(html, /<h1 class="article-title">プレビュー記事<\/h1>/);
    assert.match(html, /<div class="article-body"><h2>見出し<\/h2>/);
    assert.match(html, /<span class="badge">写真<\/span>/);
    assert.ok(html.includes(`<img src="${SVG_DATA}"`), 'アイキャッチは受け取った data: 画像で表示');
    assert.match(f.els['site-header'].innerHTML, /SHIENORICA/, '公開サイトのヘッダーも同じ処理で描画');
    assert.deepEqual(f.fetches, [], 'ネットワークには接続しない');
  });

  test('下書き・非公開・公開の表示（未公開プレビューの明示）', async () => {
    for (const [status, label] of [['draft', '未公開プレビュー（下書き）'], ['private', '未公開プレビュー（非公開）'], ['published', '公開中の記事のプレビュー']]) {
      const f = bootFrame('post');
      f.send(message({}, { status, unsaved: false }));
      await settle();
      assert.equal(bannerOf(f).textContent, label, status);
    }
  });

  test('未保存の変更を含むことを表示する', async () => {
    const f = bootFrame('post');
    f.send(message());
    await settle();
    assert.equal(bannerOf(f).textContent, '未公開プレビュー（下書き）（未保存の変更を含みます）');
  });

  test('記事カード（トップページ）を同じ処理で描画する', async () => {
    const f = bootFrame('home');
    f.send(message({ view: 'card' }));
    await settle();
    const html = f.els['latest-posts'].innerHTML;
    assert.match(html, /class="post-card"/);
    assert.match(html, /<h3 class="post-card-title">プレビュー記事<\/h3>/);
    assert.match(bannerOf(f).textContent, /トップページの記事カード/);
  });
});

// =====================================================================
describe('無害化と外部通信の制限', () => {
  test('タイトル・タグの HTML はエスケープされる', async () => {
    const f = bootFrame('post');
    f.send(message({}, { title: '<img src=x onerror=alert(1)>', tags: ['<b>t</b>'] }));
    await settle();
    const html = f.els['article-root'].innerHTML;
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(!html.includes('<img src=x'));
    assert.ok(html.includes('&lt;b&gt;t&lt;/b&gt;'));
  });

  test('本文の script・イベント属性・javascript: リンクは無害化される', async () => {
    const f = bootFrame('post');
    f.send(message({}, { body: '<script>alert(1)</script>\n\n<div onclick="x()">a</div>\n\n[危険](javascript:alert(1))\n\n[外部](https://example.com/page)' }));
    await settle();
    const html = f.els['article-root'].innerHTML;
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!/<script/i.test(html));
    assert.ok(!/<div onclick/.test(html));
    assert.match(html, /<a href="#">危険<\/a>/);
  });

  test('外部画像・同期されていない画像は読み込まない', async () => {
    const f = bootFrame('post');
    f.send(message({}, { cover: 'https://tracker.example/pixel.png',
      body: '![追跡](https://tracker.example/a.png)\n\n![未同期](assets/img/not-synced.png)\n\n![ローカル](assets/img/shienorica-blog-start.svg)' }));
    await settle();
    const html = f.els['article-root'].innerHTML;
    assert.ok(!html.includes('tracker.example'), '外部の URL が描画結果に残らない');
    assert.ok(html.includes('（外部画像はプレビューでは読み込みません）'));
    assert.ok(html.includes('（画像が同期されていないため表示できません）'));
    assert.ok(html.includes(`<img src="${f.ctx.ShnPreviewFrame.PLACEHOLDER}"`), 'アイキャッチは読み込まない画像に置き換え');
  });

  test('画像の参照先（パス検査と data: 画像の対応）', () => {
    const P = bootFrame('post').ctx.ShnPreviewFrame;
    const images = { 'assets/img/ok.png': SVG_DATA };
    assert.equal(P.imageUrl('assets/img/ok.png', images), SVG_DATA);
    assert.equal(P.imageUrl('assets/img/../../secret.png', images), P.PLACEHOLDER);
    assert.equal(P.imageUrl('/etc/passwd', images), P.PLACEHOLDER);
    assert.equal(P.imageUrl('assets/img/missing.png', images), P.PLACEHOLDER);
    assert.equal(P.rewriteMarkdown('![a](assets/img/ok.png)', images), '![a](assets/img/ok.png)');
  });

  test('リンクのクリックでは移動しない', () => {
    assert.equal(bootFrame('post').clickLink(), true);
  });
});

// =====================================================================
describe('受信メッセージの検証', () => {
  const bad = {
    '親以外から': [message(), { postMessage() {} }],
    '合言葉が違う': [message({ nonce: 'b'.repeat(32) })],
    '種類が違う': [message({ type: 'other' })],
    '画面の種類が不正': [message({ view: 'admin' })],
    '状態が不正': [message({}, { status: 'deleted' })],
    'タイトルが長すぎる': [message({}, { title: 'あ'.repeat(201) })],
    '本文が文字列でない': [message({}, { body: { toString: () => 'x' } })],
    'タグが多すぎる': [message({}, { tags: Array.from({ length: 21 }, (_, i) => 't' + i) })],
    '日付が不正': [message({}, { date: '2026/11/22' })],
    'isSample が真偽値でない': [message({}, { isSample: 'yes' })],
    '画像が data: 画像でない': [message({ images: { 'assets/img/x.png': 'https://evil.example/x.png' } })],
    '画像の種類が不正': [message({ images: { 'assets/img/x.png': 'data:text/html;base64,PHNjcmlwdD4=' } })],
    '画像のパスが不正': [message({ images: { '../secret.png': SVG_DATA } })],
    '画像が配列': [message({ images: [SVG_DATA] })],
  };
  for (const [name, [data, source]] of Object.entries(bad)) {
    test(`無視する：${name}`, async () => {
      const f = bootFrame('post');
      f.send(data, source);
      await settle();
      assert.equal(f.els['article-root'].innerHTML, '', '描画しない');
      assert.equal(f.appended.length, 0);
    });
  }

  test('最初の正しいメッセージだけを使い、後から来たものは無視する', async () => {
    const f = bootFrame('post');
    f.send(message());
    f.send(message({}, { title: '後から来た内容' }));
    await settle();
    assert.match(f.els['article-root'].innerHTML, /プレビュー記事/);
    assert.ok(!f.els['article-root'].innerHTML.includes('後から来た内容'));
  });
});

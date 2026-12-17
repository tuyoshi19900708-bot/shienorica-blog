// 広告・PR表示（記事冒頭の注記・記事カードの PR マーク・rel="sponsored"）の自動テスト
//   node --test tests/ads.test.mjs
// ブラウザ用の markdown.js / site.js を vm で読み込んで検証する（外部通信なし）
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

function load() {
  const ctx = { window: {}, document: { getElementById: () => null } };
  ctx.window.document = ctx.document;
  vm.createContext(ctx);
  for (const f of ['markdown.js', 'site.js']) {
    const src = readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8').replace(/\}\)\(window\);\s*$/, '})(this.window);');
    vm.runInContext(src, ctx);
  }
  return { Markdown: ctx.window.Markdown, Site: ctx.window.Site };
}
const { Markdown, Site } = load();
const programs = JSON.parse(readFileSync(new URL('../content/ad-programs.json', import.meta.url), 'utf8')).programs;
const AMAZON = programs.amazon.linkPatterns;

const CATS = [{ slug: 'gadget', name: 'ガジェット' }];
const BASE = { slug: 'x', title: 'タイトル', category: 'gadget', date: '2026-11-22', excerpt: '概要', cover: 'assets/img/a.svg' };
const AD_POST = { ...BASE, ads: { kind: 'affiliate', programs: ['amazon'], programNames: ['Amazonアソシエイト'], linkPatterns: AMAZON } };

describe('記事冒頭の「広告・PR」表示', () => {
  test('広告のない記事には何も出さない', () => {
    assert.equal(Site.adNotice(BASE), '');
    assert.equal(Site.adNotice({ ...BASE, ads: null }), '');
    assert.equal(Site.adNotice({ ...BASE, ads: {} }), '');
    assert.equal(Site.adNotice({ ...BASE, ads: { kind: 'unknown' } }), '');
  });
  test('アフィリエイト記事には提携先名つきで表示する', () => {
    const html = Site.adNotice(AD_POST);
    assert.match(html, /<aside class="notice notice-pr" role="note"/);
    assert.match(html, /<span class="pr-label">広告・PR<\/span>/);
    assert.match(html, /アフィリエイトリンク（Amazonアソシエイト）が含まれます/);
  });
  test('提携先名が無くても表示は出る（文言だけ変わる）', () => {
    const html = Site.adNotice({ ...BASE, ads: { kind: 'affiliate', programs: ['amazon'] } });
    assert.match(html, /この記事にはアフィリエイトリンクが含まれます/);
  });
  test('複数の提携先・PR記事（sponsored）にも対応', () => {
    assert.match(Site.adNotice({ ...BASE, ads: { kind: 'affiliate', programNames: ['Amazonアソシエイト', '楽天アフィリエイト'] } }),
      /（Amazonアソシエイト、楽天アフィリエイト）/);
    assert.match(Site.adNotice({ ...BASE, ads: { kind: 'sponsored', programs: [] } }), /広告（PR）を含みます/);
  });
  test('提携先名はエスケープする', () => {
    const html = Site.adNotice({ ...BASE, ads: { kind: 'affiliate', programNames: ['<img src=x onerror=alert(1)>'] } });
    assert.ok(!html.includes('<img'));
  });
});

describe('記事カードの PR マーク', () => {
  test('広告記事だけに PR マークを出す', () => {
    assert.match(Site.postCard(AD_POST, CATS), /<span class="pr-flag"><span aria-hidden="true">PR<\/span><span class="visually-hidden">広告・PRを含む記事<\/span><\/span>/);
    assert.ok(!Site.postCard(BASE, CATS).includes('pr-flag'));
  });
  test('既存のカード表示（カテゴリー・日付・タイトル）は変わらない', () => {
    const html = Site.postCard(BASE, CATS);
    assert.match(html, /<span class="badge">ガジェット<\/span><time datetime="2026-11-22">2026\.11\.22<\/time><\/div>/);
    assert.match(html, /<h3 class="post-card-title">タイトル<\/h3>/);
  });
});

describe('rel="sponsored"', () => {
  const md = [
    '[Amazon](https://www.amazon.co.jp/dp/B000000000?tag=shienorica-22&th=1)',
    '[短縮](https://amzn.to/abc123)',
    '[普通のAmazon](https://www.amazon.co.jp/dp/B000000000)',
    '[ほかのサイト](https://example.com/)',
    '[サイト内](about.html)',
  ].join('\n\n');

  test('アフィリエイトリンクだけに sponsored を付け、noopener noreferrer は維持する', () => {
    const html = Markdown.render(md, { sponsored: Site.adLinkPatterns(AD_POST) });
    assert.match(html, /href="https:\/\/www\.amazon\.co\.jp\/dp\/B000000000\?tag=shienorica-22&amp;th=1" target="_blank" rel="sponsored noopener noreferrer"/);
    assert.match(html, /href="https:\/\/amzn\.to\/abc123" target="_blank" rel="sponsored noopener noreferrer"/);
    assert.match(html, /href="https:\/\/www\.amazon\.co\.jp\/dp\/B000000000" target="_blank" rel="noopener noreferrer"/);
    assert.match(html, /href="https:\/\/example\.com\/" target="_blank" rel="noopener noreferrer"/);
    assert.match(html, /<a href="about\.html">サイト内<\/a>/);
  });
  test('& の後ろに tag= があっても判定できる', () => {
    const html = Markdown.render('[a](https://www.amazon.co.jp/dp/B0?th=1&tag=x-22)', { sponsored: AMAZON });
    assert.match(html, /rel="sponsored noopener noreferrer"/);
  });
  test('広告のない記事・オプションなしでは従来どおり', () => {
    assert.equal(Markdown.render(md), Markdown.render(md, { sponsored: Site.adLinkPatterns(BASE) }));
    assert.ok(!Markdown.render(md).includes('sponsored'));
  });
  test('見出し・箇条書き・引用の中のリンクにも付く', () => {
    const html = Markdown.render('## [h](https://amzn.to/a)\n\n- [li](https://amzn.to/b)\n\n> [q](https://amzn.to/c)', { sponsored: AMAZON });
    assert.equal((html.match(/rel="sponsored noopener noreferrer"/g) || []).length, 3);
  });
  test('不正なパターンは無視し、javascript: などの危険な URL は従来どおり無効化する', () => {
    const html = Markdown.render('[x](javascript:alert(1)) [y](https://amzn.to/a)', { sponsored: ['(', AMAZON[0]] });
    assert.ok(!html.includes('javascript:'));
    assert.match(html, /rel="sponsored noopener noreferrer"/);
  });
});

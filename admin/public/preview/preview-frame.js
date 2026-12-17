/*
 * サイトプレビュー：sandbox 付き iframe の中で動く処理（どこの origin にも属さない状態で動く）
 *
 * - 公開サイトの data.js の代わりに window.BlogData を用意し、記事データは親画面から postMessage で受け取る
 * - 受け取るのは「親ウィンドウからの、正しい形式・正しい合言葉（nonce）の」メッセージ1通だけ
 * - 画像は親画面から受け取った data: 画像（assets/img の同期済み画像）だけを表示し、外部画像は読み込まない
 * - リンクやフォームでの移動はすべて止める（外部へ情報を送らない）
 * - ネットワーク・Cookie・保存領域には一切触れない（CSP と sandbox でもすべて禁止している）
 */
(function (global) {
  'use strict';

  var script = document.currentScript;
  var NONCE = script ? script.getAttribute('data-nonce') : null;
  var STATUS_LABEL = {
    draft: '未公開プレビュー（下書き）',
    private: '未公開プレビュー（非公開）',
    published: '公開中の記事のプレビュー',
  };
  var PLACEHOLDER = 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800">' +
    '<rect width="1200" height="800" fill="#e6ebf3"/><text x="600" y="410" font-size="40" text-anchor="middle" fill="#7a8396">' +
    'プレビューでは表示しない画像</text></svg>');
  var LOCAL_IMG_RE = /^assets\/img\/[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
  var DATA_IMG_RE = /^data:image\/(svg\+xml|png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/]+={0,2}$/;
  var DATE_RE = /^(\d{4}-\d{2}-\d{2})?$/;
  var MAX_IMAGE = 15 * 1024 * 1024;
  var MAX_IMAGES_TOTAL = 40 * 1024 * 1024;

  function str(v, max) { return typeof v === 'string' && v.length <= max ? v : null; }

  function strList(v, maxLen, maxItem) {
    return Array.isArray(v) && v.length <= maxLen && v.every(function (x) { return str(x, maxItem) !== null; }) ? v.slice() : null;
  }
  /** 広告・PR表示の設定（公開サイトの posts.json と同じ形）を検証する */
  function validAds(a) {
    if (!a || typeof a !== 'object' || (a.kind !== 'affiliate' && a.kind !== 'sponsored')) return null;
    var programs = strList(a.programs, 10, 40), names = strList(a.programNames, 10, 60), pats = strList(a.linkPatterns, 30, 300);
    if (!programs || !names || !pats) return null;
    return { kind: a.kind, programs: programs, programNames: names, linkPatterns: pats };
  }

  /** 親画面から届いたデータの形式を検証し、正しければ整えた値を返す（だめなら null） */
  function validate(d, nonce) {
    if (!d || typeof d !== 'object' || d.type !== 'shn-preview-data') return null;
    if (typeof nonce !== 'string' || !nonce || d.nonce !== nonce) return null;
    if (d.view !== 'post' && d.view !== 'card') return null;
    var p = d.post;
    if (!p || typeof p !== 'object') return null;
    var post = {
      title: str(p.title, 200), category: str(p.category, 60), excerpt: str(p.excerpt, 400), cover: str(p.cover, 400),
      body: str(p.body, 210000), date: str(p.date, 10), updated: str(p.updated, 10),
    };
    for (var k in post) if (post[k] === null) return null;
    if (!DATE_RE.test(post.date) || !DATE_RE.test(post.updated)) return null;
    if (!Object.prototype.hasOwnProperty.call(STATUS_LABEL, p.status)) return null;
    if (typeof p.isSample !== 'boolean' || typeof p.unsaved !== 'boolean') return null;
    if (!Array.isArray(p.tags) || p.tags.length > 20 || !p.tags.every(function (t) { return str(t, 40) !== null; })) return null;
    post.status = p.status; post.isSample = p.isSample; post.unsaved = p.unsaved; post.tags = p.tags.slice();
    if (p.ads == null) post.ads = null;
    else {
      post.ads = validAds(p.ads);
      if (!post.ads) return null;
    }
    if (!Array.isArray(d.categories) || d.categories.length > 100) return null;
    var cats = [];
    for (var i = 0; i < d.categories.length; i++) {
      var c = d.categories[i];
      if (!c || str(c.slug, 60) === null || str(c.name, 60) === null) return null;
      cats.push({ slug: c.slug, name: c.name, description: str(c.description, 300) || '' });
    }
    var images = {};
    if (d.images != null) {
      if (typeof d.images !== 'object' || Array.isArray(d.images)) return null;
      var keys = Object.keys(d.images);
      if (keys.length > 30) return null;
      var total = 0;
      for (var j = 0; j < keys.length; j++) {
        var v = d.images[keys[j]];
        if (!LOCAL_IMG_RE.test(keys[j]) || typeof v !== 'string' || v.length > MAX_IMAGE || !DATA_IMG_RE.test(v)) return null;
        total += v.length;
        images[keys[j]] = v;
      }
      if (total > MAX_IMAGES_TOTAL) return null;
    }
    return { view: d.view, post: post, categories: cats, images: images };
  }

  /** 画像の参照先：受け取った同期済み画像（data:）だけを使い、それ以外は読み込まない画像に置き換える */
  function imageUrl(ref, images) {
    if (typeof ref === 'string' && LOCAL_IMG_RE.test(ref) && images && Object.prototype.hasOwnProperty.call(images, ref)) return images[ref];
    return PLACEHOLDER;
  }

  function rewriteMarkdown(md, images) {
    return md.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, function (_, alt, ref) {
      if (LOCAL_IMG_RE.test(ref) && images && Object.prototype.hasOwnProperty.call(images, ref)) {
        return '![' + alt + '](' + ref + ')';  // いったんパスのまま描画し、描画後に data: 画像へ差し替える
      }
      return LOCAL_IMG_RE.test(ref) ? '（画像が同期されていないため表示できません）' : '（外部画像はプレビューでは読み込みません）';
    });
  }

  /** 公開サイトの posts.json と同じ形にする */
  function toPublicPost(v) {
    return {
      slug: 'preview', title: v.post.title, category: v.post.category, tags: v.post.tags, excerpt: v.post.excerpt,
      cover: imageUrl(v.post.cover, v.images), date: v.post.date, updated: v.post.updated || v.post.date,
      status: v.post.status, isSample: v.post.isSample, markdown: rewriteMarkdown(v.post.body, v.images),
      ads: v.post.ads || null,
    };
  }

  var resolveData;
  var dataPromise = new Promise(function (resolve) { resolveData = resolve; });
  var received = false;

  // 公開サイトの data.js の代わり（ネットワークには一切アクセスしない）
  global.BlogData = {
    listPosts: function () { return dataPromise.then(function (d) { return [d.publicPost]; }); },
    listCategories: function () { return dataPromise.then(function (d) { return d.categories; }); },
    listPostsByCategory: function (slug) {
      return dataPromise.then(function (d) { return d.publicPost.category === slug ? [d.publicPost] : []; });
    },
    getPost: function () { return dataPromise.then(function (d) { return Object.assign({}, d.publicPost); }); },
  };

  function banner(v) {
    var el = document.createElement('div');
    el.className = 'shn-preview-banner shn-preview-' + v.post.status;
    el.setAttribute('role', 'note');
    var text = STATUS_LABEL[v.post.status];
    if (v.view === 'card') text += '：トップページの記事カード';
    if (v.post.unsaved) text += '（未保存の変更を含みます）';
    el.textContent = text;
    document.body.appendChild(el);
    return el;
  }

  /** 描画後の仕上げ：本文の画像を data: 画像へ差し替え、それ以外の画像は読み込まない・リンクから参照元を送らない */
  function harden(images) {
    var imgs = document.querySelectorAll ? document.querySelectorAll('img') : [];
    Array.prototype.forEach.call(imgs, function (img) {
      var src = img.getAttribute('src') || '';
      if (Object.prototype.hasOwnProperty.call(images, src)) img.setAttribute('src', images[src]);
      else if (src.indexOf('data:') !== 0) img.setAttribute('src', PLACEHOLDER);
    });
    var links = document.querySelectorAll ? document.querySelectorAll('a') : [];
    Array.prototype.forEach.call(links, function (a) { a.setAttribute('rel', 'noopener noreferrer'); });
  }

  // 移動・送信を止める（sandbox でも止まるが、念のため）
  document.addEventListener('click', function (e) {
    for (var n = e.target; n; n = n.parentNode) {
      if (n.tagName === 'A') { e.preventDefault(); return; }
    }
  }, true);
  document.addEventListener('submit', function (e) { e.preventDefault(); }, true);

  global.addEventListener('message', function (ev) {
    if (received || ev.source !== global.parent) return;
    var v = validate(ev.data, NONCE);
    if (!v) return;
    received = true;
    v.publicPost = toPublicPost(v);
    resolveData(v);
    // 公開サイトの描画（pages.js の Promise）が終わった後に仕上げる
    setTimeout(function () { harden(v.images); banner(v); }, 0);
  });

  document.addEventListener('DOMContentLoaded', function () {
    // 公開サイトの pages.js は URL の ?slug= / ?c= を読む。プレビューでは固定の値を返す
    if (global.Site) global.Site.param = function (name) { return name === 'slug' ? 'preview' : null; };
    global.parent.postMessage({ type: 'shn-preview-ready', nonce: NONCE }, '*');
  });

  // テスト用（関数だけを公開。データは持たない）
  global.ShnPreviewFrame = { validate: validate, imageUrl: imageUrl, rewriteMarkdown: rewriteMarkdown, toPublicPost: toPublicPost, PLACEHOLDER: PLACEHOLDER };
})(window);

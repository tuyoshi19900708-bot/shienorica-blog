/*
 * 記事データの取得レイヤー
 * ------------------------------------------------------------
 * 現在：content/posts.json（メタデータ）と content/posts/*.md（本文）を読み込む。
 * 将来：Cloudflare D1 + Pages Functions の API（例：/api/posts）に切り替える場合は、
 *       このファイルの SOURCE を "api" にし、fetchApi* の実装だけを書き換えれば
 *       各ページのコードは変更不要になるように設計しています。
 */
(function (global) {
  "use strict";

  var SOURCE = "static"; // "static" | "api"（将来用）
  var API_BASE = "/api"; // 将来 Pages Functions を使う場合のエンドポイント

  var cache = { posts: null, categories: null, bodies: {} };

  function getJson(url) {
    return fetch(url, { cache: "no-cache" }).then(function (res) {
      if (!res.ok) throw new Error("読み込みに失敗しました: " + url + " (" + res.status + ")");
      return res.json();
    });
  }

  function getText(url) {
    return fetch(url, { cache: "no-cache" }).then(function (res) {
      if (!res.ok) throw new Error("読み込みに失敗しました: " + url + " (" + res.status + ")");
      return res.text();
    });
  }

  function byDateDesc(a, b) {
    return a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
  }

  /** 公開済み記事を新しい順で返す */
  function listPosts() {
    if (cache.posts) return Promise.resolve(cache.posts);
    var p = SOURCE === "api" ? getJson(API_BASE + "/posts") : getJson("content/posts.json");
    return p.then(function (posts) {
      cache.posts = posts
        .filter(function (x) { return x.status === "published"; })
        .sort(byDateDesc);
      return cache.posts;
    });
  }

  function listCategories() {
    if (cache.categories) return Promise.resolve(cache.categories);
    var p = SOURCE === "api" ? getJson(API_BASE + "/categories") : getJson("content/categories.json");
    return p.then(function (cats) { cache.categories = cats; return cats; });
  }

  function listPostsByCategory(slug) {
    return listPosts().then(function (posts) {
      return posts.filter(function (x) { return x.category === slug; });
    });
  }

  /** 記事1件（メタデータ＋本文Markdown）を返す。見つからなければ null */
  function getPost(slug) {
    return listPosts().then(function (posts) {
      var post = posts.find(function (x) { return x.slug === slug; });
      if (!post) return null;
      if (cache.bodies[slug] != null) return Object.assign({}, post, { markdown: cache.bodies[slug] });
      var p = SOURCE === "api" ? getJson(API_BASE + "/posts/" + encodeURIComponent(slug)).then(function (r) { return r.markdown; })
                               : getText(post.body);
      return p.then(function (md) {
        cache.bodies[slug] = md;
        return Object.assign({}, post, { markdown: md });
      });
    });
  }

  global.BlogData = {
    listPosts: listPosts,
    listCategories: listCategories,
    listPostsByCategory: listPostsByCategory,
    getPost: getPost
  };
})(window);

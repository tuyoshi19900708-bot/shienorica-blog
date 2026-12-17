/*
 * ページごとの描画処理。<body data-page="..."> の値で切り替えます。
 */
(function () {
  "use strict";

  var D = window.BlogData;
  var S = window.Site;
  var PAGE_SIZE = 9;

  function setTitle(title, description) {
    document.title = title ? title + " | " + S.NAME : S.NAME;
    if (description) {
      var m = document.querySelector('meta[name="description"]');
      if (m) m.setAttribute("content", description);
    }
  }

  /* ---------- トップ：新着記事一覧 ---------- */
  function home() {
    var listEl = document.getElementById("latest-posts");
    var chipEl = document.getElementById("home-categories");
    var moreEl = document.getElementById("load-more");
    var shown = PAGE_SIZE;

    Promise.all([D.listPosts(), D.listCategories()]).then(function (r) {
      var posts = r[0], cats = r[1];
      chipEl.innerHTML = S.categoryChips(cats, null);

      function draw() {
        if (!posts.length) { listEl.innerHTML = '<p class="empty">まだ記事がありません。</p>'; return; }
        listEl.innerHTML = posts.slice(0, shown).map(function (p) { return S.postCard(p, cats); }).join("");
        moreEl.hidden = shown >= posts.length;
      }
      moreEl.querySelector("button").addEventListener("click", function () { shown += PAGE_SIZE; draw(); });
      draw();
    }).catch(function (e) { S.showError(listEl, e); });
  }

  /* ---------- カテゴリー別一覧 ---------- */
  function category() {
    var slug = S.param("c");
    var titleEl = document.getElementById("category-title");
    var descEl = document.getElementById("category-desc");
    var chipEl = document.getElementById("category-chips");
    var listEl = document.getElementById("category-posts");

    Promise.all([D.listPosts(), D.listCategories()]).then(function (r) {
      var posts = r[0], cats = r[1];
      chipEl.innerHTML = S.categoryChips(cats, slug);

      if (!slug) {
        // カテゴリー一覧（概要）
        titleEl.textContent = "カテゴリー";
        descEl.textContent = "テーマごとに記事をまとめています。";
        setTitle("カテゴリー");
        listEl.className = "category-grid";
        listEl.innerHTML = cats.map(function (c) {
          var n = posts.filter(function (p) { return p.category === c.slug; }).length;
          return '<a class="category-tile" href="category.html?c=' + encodeURIComponent(c.slug) + '">' +
            "<h3>" + S.esc(c.name) + "</h3><p>" + S.esc(c.description) + '</p><span class="count">' + n + " 件の記事</span></a>";
        }).join("");
        return;
      }

      var cat = cats.find(function (c) { return c.slug === slug; });
      if (!cat) {
        titleEl.textContent = "カテゴリーが見つかりません";
        descEl.textContent = "";
        setTitle("カテゴリーが見つかりません");
        listEl.innerHTML = '<p class="empty">指定されたカテゴリーは存在しません。<br><a href="category.html">カテゴリー一覧へ戻る</a></p>';
        return;
      }
      titleEl.textContent = cat.name;
      descEl.textContent = cat.description;
      setTitle(cat.name, cat.name + "の記事一覧。" + cat.description);
      var list = posts.filter(function (p) { return p.category === slug; });
      listEl.innerHTML = list.length
        ? list.map(function (p) { return S.postCard(p, cats); }).join("")
        : '<p class="empty">このカテゴリーの記事はまだありません。</p>';
    }).catch(function (e) { S.showError(listEl, e); });
  }

  /* ---------- 記事詳細 ---------- */
  function post() {
    var slug = S.param("slug");
    var root = document.getElementById("article-root");
    if (!slug) { notFound(root); return; }

    Promise.all([D.getPost(slug), D.listPosts(), D.listCategories()]).then(function (r) {
      var p = r[0], posts = r[1], cats = r[2];
      if (!p) { notFound(root); return; }

      var catName = S.categoryName(cats, p.category);
      setTitle(p.title, p.excerpt);

      var idx = posts.findIndex(function (x) { return x.slug === p.slug; });
      var newer = idx > 0 ? posts[idx - 1] : null;
      var older = idx < posts.length - 1 ? posts[idx + 1] : null;
      var related = posts.filter(function (x) { return x.category === p.category && x.slug !== p.slug; }).slice(0, 3);

      root.innerHTML =
        '<div class="article-cover"><img src="' + S.esc(p.cover) + '" alt="" width="1200" height="800"></div>' +
        '<article class="container narrow">' +
          '<header class="article-header">' +
            '<p class="breadcrumb breadcrumb-light"><a href="index.html">ホーム</a> / <a href="category.html?c=' + encodeURIComponent(p.category) + '">' + S.esc(catName) + "</a></p>" +
            '<div class="post-meta"><span class="badge">' + S.esc(catName) + '</span><time datetime="' + S.esc(p.date) + '">' + S.formatDate(p.date) + "</time>" +
              (p.updated && p.updated !== p.date ? '<span>更新 ' + S.formatDate(p.updated) + "</span>" : "") + "</div>" +
            '<h1 class="article-title">' + S.esc(p.title) + "</h1>" +
          "</header>" +
          S.adNotice(p) +
          (p.isSample ? '<div class="notice notice-sample"><p><strong>この記事は表示確認用の架空のサンプルです。</strong></p><p class="small">実在の出来事・実績・商品・サービスを示すものではありません。公開前に削除または差し替えてください。</p></div>' : "") +
          '<div class="article-body">' + window.Markdown.render(p.markdown, { sponsored: S.adLinkPatterns(p) }) + "</div>" +
          (p.tags && p.tags.length ? '<ul class="tag-list">' + p.tags.map(function (t) { return "<li>" + S.esc(t) + "</li>"; }).join("") + "</ul>" : "") +
          '<nav class="post-nav" aria-label="前後の記事">' +
            (older ? '<a class="prev" href="post.html?slug=' + encodeURIComponent(older.slug) + '"><span class="label">← 前の記事</span>' + S.esc(older.title) + "</a>" : "") +
            (newer ? '<a class="next" href="post.html?slug=' + encodeURIComponent(newer.slug) + '"><span class="label">次の記事 →</span>' + S.esc(newer.title) + "</a>" : "") +
          "</nav>" +
        "</article>" +
        (related.length ? '<section class="section section-alt related"><div class="container"><div class="section-head"><h2 class="section-title">関連記事</h2></div><div class="post-grid">' +
          related.map(function (x) { return S.postCard(x, cats); }).join("") + "</div></div></section>" : "");
    }).catch(function (e) { S.showError(root, e); });
  }

  function notFound(root) {
    setTitle("記事が見つかりません");
    root.innerHTML = '<div class="container narrow prose"><h2>記事が見つかりません</h2><p>URLが間違っているか、記事が削除された可能性があります。</p><p><a class="btn" href="index.html">トップへ戻る</a></p></div>';
  }

  var handlers = { home: home, category: category, post: post };

  document.addEventListener("DOMContentLoaded", function () {
    var page = document.body.getAttribute("data-page");
    var nav = document.body.getAttribute("data-nav") || page;
    S.init(nav);
    if (handlers[page]) handlers[page]();
  });
})();

/*
 * 共通処理：ヘッダー／フッターの描画、ナビゲーション、記事カードの生成
 */
(function (global) {
  "use strict";

  var SITE_NAME = "SHIENORICA";
  var esc = function (s) { return global.Markdown.escape(String(s == null ? "" : s)); };

  var NAV = [
    { href: "index.html", label: "ホーム", key: "home" },
    { href: "category.html", label: "カテゴリー", key: "category" },
    { href: "about.html", label: "事業紹介", key: "about" },
    { href: "contact.html", label: "お問い合わせ", key: "contact" }
  ];

  function renderHeader(active) {
    var el = document.getElementById("site-header");
    if (!el) return;
    var links = NAV.map(function (n) {
      return '<li><a href="' + n.href + '"' + (n.key === active ? ' aria-current="page"' : "") + ">" + n.label + "</a></li>";
    }).join("");
    el.innerHTML =
      '<div class="header-inner container">' +
        '<a class="brand" href="index.html" aria-label="' + SITE_NAME + ' ホーム">' +
          '<span class="brand-mark" aria-hidden="true"></span><span class="brand-name">' + SITE_NAME + "</span>" +
        "</a>" +
        '<button class="nav-toggle" type="button" aria-expanded="false" aria-controls="global-nav" aria-label="メニューを開く">' +
          "<span></span><span></span><span></span>" +
        "</button>" +
        '<nav id="global-nav" class="global-nav" aria-label="メインメニュー"><ul>' + links + "</ul></nav>" +
      "</div>";

    var btn = el.querySelector(".nav-toggle");
    var nav = el.querySelector(".global-nav");
    btn.addEventListener("click", function () {
      var open = btn.getAttribute("aria-expanded") === "true";
      btn.setAttribute("aria-expanded", String(!open));
      btn.setAttribute("aria-label", open ? "メニューを開く" : "メニューを閉じる");
      nav.classList.toggle("is-open", !open);
    });
  }

  function renderFooter() {
    var el = document.getElementById("site-footer");
    if (!el) return;
    var year = new Date().getFullYear();
    el.innerHTML =
      '<div class="container footer-inner">' +
        '<div class="footer-brand"><span class="brand-name">' + SITE_NAME + '</span>' +
          '<p class="footer-tagline">写真と暮らし、ものづくりの記録。</p></div>' +
        '<nav class="footer-nav" aria-label="フッターメニュー"><ul>' +
          '<li><a href="index.html">ホーム</a></li>' +
          '<li><a href="category.html">カテゴリー</a></li>' +
          '<li><a href="about.html">事業紹介</a></li>' +
          '<li><a href="contact.html">お問い合わせ</a></li>' +
          '<li><a href="privacy.html">プライバシーポリシー</a></li>' +
        "</ul></nav>" +
        '<p class="copyright">&copy; ' + year + " " + SITE_NAME + "</p>" +
      "</div>";
  }

  function formatDate(iso) {
    var p = String(iso).split("-");
    return p.length === 3 ? p[0] + "." + p[1] + "." + p[2] : iso;
  }

  function categoryName(cats, slug) {
    var c = cats.find(function (x) { return x.slug === slug; });
    return c ? c.name : slug;
  }

  // ---- 広告・PR表示（記事データの ads が設定されている記事だけ） ----
  var AD_KINDS = { affiliate: true, sponsored: true };

  function hasAds(post) {
    return !!(post && post.ads && typeof post.ads === "object" && AD_KINDS[post.ads.kind] === true);
  }

  /** 記事冒頭に出す「広告・PR」の注記。広告のない記事は空文字 */
  function adNotice(post) {
    if (!hasAds(post)) return "";
    var names = Array.isArray(post.ads.programNames)
      ? post.ads.programNames.filter(function (n) { return typeof n === "string" && n; }) : [];
    var text = post.ads.kind === "sponsored"
      ? "この記事は、企業・団体から依頼や商品提供を受けて作成した広告（PR）を含みます。"
      : "この記事にはアフィリエイトリンク" + (names.length ? "（" + esc(names.join("、")) + "）" : "") +
        "が含まれます。リンクから商品が購入されると、運営者が紹介料を受け取ることがあります。";
    return '<aside class="notice notice-pr" role="note" aria-label="広告・PRの表示"><p>' +
      '<span class="pr-label">広告・PR</span>' + text + "</p></aside>";
  }

  /** rel="sponsored" を付けるリンクの判定パターン（build.py が記事データに書き込む） */
  function adLinkPatterns(post) {
    return hasAds(post) && Array.isArray(post.ads.linkPatterns) ? post.ads.linkPatterns : [];
  }

  function postCard(post, cats) {
    return (
      '<article class="post-card">' +
        '<a class="post-card-link" href="post.html?slug=' + encodeURIComponent(post.slug) + '">' +
          '<div class="post-card-media"><img src="' + esc(post.cover) + '" alt="" loading="lazy" width="1200" height="800"></div>' +
          '<div class="post-card-body">' +
            '<div class="post-meta"><span class="badge">' + esc(categoryName(cats, post.category)) + "</span>" +
              '<time datetime="' + esc(post.date) + '">' + formatDate(post.date) + "</time>" +
              (post.isSample ? '<span class="sample-flag">架空のサンプル</span>' : "") +
              (hasAds(post) ? '<span class="pr-flag"><span aria-hidden="true">PR</span><span class="visually-hidden">広告・PRを含む記事</span></span>' : "") +
            "</div>" +
            '<h3 class="post-card-title">' + esc(post.title) + "</h3>" +
            '<p class="post-card-excerpt">' + esc(post.excerpt) + "</p>" +
          "</div>" +
        "</a>" +
      "</article>"
    );
  }

  function categoryChips(cats, active) {
    return '<ul class="chip-list">' +
      '<li><a class="chip' + (!active ? " is-active" : "") + '" href="category.html">すべて</a></li>' +
      cats.map(function (c) {
        return '<li><a class="chip' + (c.slug === active ? " is-active" : "") + '" href="category.html?c=' + encodeURIComponent(c.slug) + '">' + esc(c.name) + "</a></li>";
      }).join("") + "</ul>";
  }

  function showError(el, err) {
    el.innerHTML = '<div class="notice notice-error"><p>データを読み込めませんでした。</p>' +
      '<p class="small">ローカルで確認する場合は、ファイルを直接開かずにローカルサーバー経由で表示してください（README参照）。</p>' +
      '<p class="small muted">' + esc(err && err.message) + "</p></div>";
    if (global.console) console.error(err);
  }

  function param(name) {
    return new URLSearchParams(location.search).get(name);
  }

  function init(active) {
    renderHeader(active);
    renderFooter();
  }

  global.Site = {
    NAME: SITE_NAME,
    init: init,
    esc: esc,
    formatDate: formatDate,
    categoryName: categoryName,
    postCard: postCard,
    hasAds: hasAds,
    adNotice: adNotice,
    adLinkPatterns: adLinkPatterns,
    categoryChips: categoryChips,
    showError: showError,
    param: param
  };
})(window);

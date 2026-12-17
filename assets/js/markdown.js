/*
 * 依存なしの軽量Markdownレンダラー
 * 対応：見出し(#〜####)、段落、太字、斜体、インラインコード、コードブロック、
 *       リンク、画像、箇条書き、番号付きリスト、引用、水平線、改行
 * 入力は先にHTMLエスケープするため、本文中の生HTMLは表示されません（安全側の設計）。
 */
(function (global) {
  "use strict";

  function esc(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function safeUrl(url) {
    var u = url.trim();
    // http(s)・mailto・相対パスのみ許可（javascript: などは無効化）
    if (/^(https?:|mailto:)/i.test(u) || u.indexOf(":") === -1) return u;
    return "#";
  }

  /** 広告（アフィリエイト）リンクの判定に使う正規表現の一覧。不正なパターンは無視する */
  function compilePatterns(list) {
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (p) {
      if (typeof p !== "string") return;
      try { out.push(new RegExp(p, "i")); } catch (e) { /* 無視 */ }
    });
    return out;
  }

  function inline(text, sponsored) {
    var codes = [];
    var s = text.replace(/`([^`]+)`/g, function (_, c) { codes.push(c); return "\u0000" + (codes.length - 1) + "\u0000"; });
    s = esc(s);
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, function (_, alt, src) {
      return '<img src="' + safeUrl(src) + '" alt="' + alt + '" loading="lazy">';
    });
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (_, label, href) {
      var url = safeUrl(href);
      var ext = "";
      if (/^https?:/i.test(url)) {
        // url はエスケープ済み（& → &amp;）のため、判定用に戻してから照合する
        var raw = url.replace(/&amp;/g, "&");
        var isAd = (sponsored || []).some(function (re) { return re.test(raw); });
        ext = ' target="_blank" rel="' + (isAd ? "sponsored " : "") + 'noopener noreferrer"';
      }
      return '<a href="' + url + '"' + ext + ">" + label + "</a>";
    });
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
    s = s.replace(/ {2}$/gm, "<br>");
    s = s.replace(/\u0000(\d+)\u0000/g, function (_, i) { return "<code>" + esc(codes[+i]) + "</code>"; });
    return s;
  }

  /**
   * md: Markdown 文字列
   * options.sponsored: 広告リンクと判定する URL の正規表現（文字列の配列）。一致した外部リンクに rel="sponsored" を付ける
   */
  function render(md, options) {
    var sponsored = compilePatterns(options && options.sponsored);
    return renderBlocks(md, sponsored);
  }

  function renderBlocks(md, sponsored) {
    var lines = md.replace(/\r\n?/g, "\n").split("\n");
    var out = [];
    var i = 0;

    while (i < lines.length) {
      var line = lines[i];

      if (/^```/.test(line)) {
        var lang = line.slice(3).trim();
        var buf = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i])) { buf.push(lines[i]); i++; }
        i++;
        out.push('<pre><code' + (lang ? ' class="lang-' + esc(lang) + '"' : "") + ">" + esc(buf.join("\n")) + "</code></pre>");
        continue;
      }
      if (/^\s*$/.test(line)) { i++; continue; }

      var h = line.match(/^(#{1,4})\s+(.*)$/);
      if (h) {
        var lv = Math.max(h[1].length, 2); // 記事タイトルがh1のため、本文の # と ## はどちらも h2 として扱う
        out.push("<h" + lv + ">" + inline(h[2], sponsored) + "</h" + lv + ">");
        i++; continue;
      }
      if (/^(-{3,}|\*{3,})\s*$/.test(line)) { out.push("<hr>"); i++; continue; }

      if (/^>\s?/.test(line)) {
        var q = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) { q.push(lines[i].replace(/^>\s?/, "")); i++; }
        out.push("<blockquote>" + renderBlocks(q.join("\n"), sponsored) + "</blockquote>");
        continue;
      }
      if (/^\s*[-*]\s+/.test(line)) {
        var ul = [];
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) { ul.push("<li>" + inline(lines[i].replace(/^\s*[-*]\s+/, ""), sponsored) + "</li>"); i++; }
        out.push("<ul>" + ul.join("") + "</ul>");
        continue;
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        var ol = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) { ol.push("<li>" + inline(lines[i].replace(/^\s*\d+\.\s+/, ""), sponsored) + "</li>"); i++; }
        out.push("<ol>" + ol.join("") + "</ol>");
        continue;
      }

      var para = [];
      while (i < lines.length && !/^\s*$/.test(lines[i]) && !/^(#{1,4}\s|```|>|\s*[-*]\s+|\s*\d+\.\s+|-{3,}\s*$)/.test(lines[i])) {
        para.push(lines[i]); i++;
      }
      out.push("<p>" + inline(para.join("\n"), sponsored) + "</p>");
    }
    return out.join("\n");
  }

  global.Markdown = { render: render, escape: esc };
})(window);

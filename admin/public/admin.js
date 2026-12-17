/*
 * SHIENORICA 管理画面（第1段階・ローカル検証）
 * - 表示内容はすべて textContent で描画し、innerHTML に外部データを入れない（XSS 対策）
 * - 書き込みは JSON + X-CSRF-Token ヘッダー付きで送信
 */
(function () {
  'use strict';

  var app = document.getElementById('app');
  var state = { authed: false, csrf: null, categories: [], media: [], adPrograms: [], publicSiteUrl: null };
  var STATUS = { draft: '下書き', published: '公開', private: '非公開' };

  /* ---------- 未保存の変更の保護 ----------
   * leaveGuard: 表示中の編集画面に未保存の変更があれば true を返す関数（編集画面以外では null）
   * currentHash: 表示中のページの URL（#以降）。移動をキャンセルしたときに戻す先 */
  var leaveGuard = null;
  var currentHash = location.hash;
  var LEAVE_MESSAGE = '保存していない変更があります。このページを離れると、入力した内容は失われます。\n移動してもよろしいですか？';
  function hasUnsavedChanges() { return !!(leaveGuard && leaveGuard()); }
  /** 未保存の変更があれば確認し、移動してよければ true */
  function confirmLeave() { return !hasUnsavedChanges() || confirm(LEAVE_MESSAGE); }

  /* ---------- 小さな DOM ヘルパー ---------- */
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v == null || v === false) return;
        if (k === 'class') el.className = v;
        else if (k === 'value') el.value = v;
        else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? '' : v);
      });
    }
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }
  function append(el, c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { append(el, x); }); return; }
    el.appendChild(c.nodeType ? c : document.createTextNode(String(c)));
  }
  function toast(msg, kind) {
    var t = h('div', { class: 'toast' + (kind === 'error' ? ' toast-error' : ''), role: 'status' }, msg);
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 3500);
  }
  function today() {
    var d = new Date(Date.now() - new Date().getTimezoneOffset() * 60000);
    return d.toISOString().slice(0, 10);
  }
  function categoryName(slug) {
    var c = state.categories.find(function (x) { return x.slug === slug; });
    return c ? c.name : slug;
  }

  /* ---------- API ---------- */
  function api(method, path, body) {
    var opt = { method: method, headers: {}, credentials: 'same-origin' };
    if (method !== 'GET') {
      opt.headers['Content-Type'] = 'application/json';
      if (state.csrf) opt.headers['X-CSRF-Token'] = state.csrf;
      opt.body = JSON.stringify(body || {});
    }
    return fetch(path, opt).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var err = new Error(data.message || 'エラーが発生しました（' + res.status + '）');
          err.status = res.status; err.data = data;
          if (res.status === 401 && path !== '/api/login') { state.authed = false; state.csrf = null; }
          throw err;
        }
        return data;
      });
    });
  }
  function fail(err) {
    if (err && err.status === 401) { renderLogin(err.message); return; }
    toast(err && err.message ? err.message : 'エラーが発生しました', 'error');
  }

  /* ---------- レイアウト ---------- */
  var NAV = [['#/posts', '記事'], ['#/new', '新規作成'], ['#/preview', 'サイトプレビュー'], ['#/trash', 'ゴミ箱'], ['#/categories', 'カテゴリー'], ['#/tags', 'タグ']];
  function layout(title) {
    var cur = location.hash.split('?')[0] || '#/posts';
    var main = h('main', { class: 'wrap' }, h('h1', null, title));
    for (var i = 1; i < arguments.length; i++) append(main, arguments[i]);
    app.replaceChildren(
      h('header', { class: 'bar' }, h('div', { class: 'bar-inner' },
        h('span', { class: 'brand' }, 'SHIENORICA', h('small', null, '管理画面')),
        h('button', { class: 'link', type: 'button', onclick: logout }, 'ログアウト'))),
      h('nav', { class: 'tabs', 'aria-label': '管理メニュー' }, NAV.map(function (n) {
        var active = cur === n[0] || (n[0] === '#/posts' && cur.indexOf('#/edit/') === 0);
        return h('a', { href: n[0], class: active ? 'active' : null, 'aria-current': active ? 'page' : null }, n[1]);
      })),
      main);
    window.scrollTo(0, 0);
    return main;
  }

  /* ---------- ルーティング ---------- */
  function route() {
    currentHash = location.hash;
    leaveGuard = null; // 新しいページを表示する。編集画面なら buildEditor が設定し直す
    var parts = location.hash.slice(1).split('?');
    var path = parts[0] || '/posts';
    var params = new URLSearchParams(parts[1] || '');
    var ready = state.authed ? Promise.resolve(true) : api('GET', '/api/session').then(function (s) {
      state.authed = !!s.authenticated; state.csrf = s.csrfToken || null; state.publicSiteUrl = s.publicSiteUrl || null; return state.authed;
    });
    ready.then(function (ok) {
      if (!ok) return renderLogin();
      var refs = state.categories.length ? Promise.resolve() : loadRefs();
      return refs.then(function () {
        if (path === '/new') return renderEditor(null);
        if (path.indexOf('/edit/') === 0) return renderEditor(decodeURIComponent(path.slice(6)));
        if (path === '/trash') return renderTrash();
        if (path === '/categories') return renderCategories();
        if (path === '/tags') return renderTags();
        if (path === '/preview') return renderPreview();
        return renderList(params.get('status') || 'all');
      });
    }).catch(function (err) {
      if (err && err.status === 401) return renderLogin();
      app.replaceChildren(h('main', { class: 'wrap' }, h('p', { class: 'notice notice-error' }, err.message || '読み込みに失敗しました')));
    });
  }
  function loadRefs() {
    return Promise.all([api('GET', '/api/categories'), api('GET', '/api/media'), api('GET', '/api/ad-programs')]).then(function (r) {
      state.categories = r[0].categories; state.media = r[1].media; state.adPrograms = r[2].programs || [];
    });
  }
  function go(hash) {
    if (location.hash === hash) route(); else location.hash = hash;
  }

  /* ---------- ログイン ---------- */
  function renderLogin(message) {
    leaveGuard = null;
    var input = h('input', { type: 'password', id: 'token', name: 'token', autocomplete: 'current-password', required: true, autocapitalize: 'off', spellcheck: 'false' });
    var err = h('p', { class: 'error', role: 'alert' }, message || '');
    var btn = h('button', { class: 'btn', type: 'submit' }, 'ログイン');
    var form = h('form', { class: 'card login', novalidate: true },
      h('h1', null, 'SHIENORICA 管理画面'),
      h('div', { class: 'field' }, h('label', { for: 'token' }, '管理トークン'), input,
        h('p', { class: 'help' }, 'パスワード管理アプリなどに保存した管理トークンを貼り付けてください。')),
      err, h('div', { class: 'actions' }, btn));
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      err.textContent = ''; btn.disabled = true;
      api('POST', '/api/login', { token: input.value.trim() }).then(function (r) {
        input.value = '';
        state.authed = true; state.csrf = r.csrfToken; state.categories = []; state.publicSiteUrl = r.publicSiteUrl || null;
        go(location.hash && location.hash !== '#/login' ? location.hash : '#/posts');
      }).catch(function (e) { err.textContent = e.message; }).then(function () { btn.disabled = false; });
    });
    app.replaceChildren(h('main', { class: 'wrap' }, form));
    input.focus();
  }
  function logout() {
    if (!confirmLeave()) return;
    api('POST', '/api/logout').catch(function () {}).then(function () {
      state.authed = false; state.csrf = null; state.categories = [];
      renderLogin('ログアウトしました。');
    });
  }

  /* ---------- 記事一覧 ---------- */
  function statusBadge(st) { return h('span', { class: 'badge st-' + st }, STATUS[st] || st); }
  function renderList(status) {
    var q = status === 'all' ? '' : '?status=' + encodeURIComponent(status);
    return api('GET', '/api/posts' + q).then(function (r) {
      var chips = h('div', { class: 'chips', role: 'navigation', 'aria-label': '状態で絞り込み' },
        [['all', 'すべて'], ['draft', '下書き'], ['published', '公開'], ['private', '非公開']].map(function (c) {
          return h('a', { href: c[0] === 'all' ? '#/posts' : '#/posts?status=' + c[0], class: status === c[0] ? 'active' : null }, c[1]);
        }));
      var list = r.posts.length ? h('ul', { class: 'list' }, r.posts.map(function (p) {
        return h('li', { class: 'item' }, h('a', { class: 'item-link', href: '#/edit/' + encodeURIComponent(p.slug) },
          h('div', { class: 'meta' }, statusBadge(p.status), p.isSample ? h('span', { class: 'badge st-sample' }, '架空のサンプル') : null,
            p.hasAds ? h('span', { class: 'badge st-ads' }, 'PR') : null,
            h('span', null, categoryName(p.category)), h('span', null, p.date)),
          h('div', { class: 'item-title' }, p.title),
          h('div', { class: 'meta' }, p.slug)));
      })) : h('p', { class: 'empty' }, '該当する記事はありません。');
      layout('記事', h('div', { class: 'toolbar' }, h('a', { class: 'btn', href: '#/new' }, '＋ 新規作成')), chips, list,
        h('p', { class: 'footer-note' }, 'これはローカル検証用の管理画面です。ここでの変更は公開ブログ（content/・dist）には反映されません。',
          h('br'), h('button', { class: 'link', type: 'button', onclick: logoutAll }, 'すべての端末からログアウト')));
    });
  }
  function logoutAll() {
    if (!confirm('すべての端末のログインを無効にします。よろしいですか？')) return;
    api('POST', '/api/logout-all').then(function () {
      state.authed = false; state.csrf = null; renderLogin('すべての端末からログアウトしました。');
    }).catch(fail);
  }

  /* ---------- 記事の作成・編集 ---------- */
  function renderEditor(slug) {
    var load = slug ? api('GET', '/api/posts/' + encodeURIComponent(slug)).then(function (r) { return r.post; }) : Promise.resolve(null);
    return load.then(function (post) {
      if (post && post.deletedAt != null) {
        layout('ゴミ箱の記事', h('p', { class: 'notice' }, 'この記事はゴミ箱にあります。編集するには、ゴミ箱から戻してください。'), h('a', { class: 'btn btn-outline', href: '#/trash' }, 'ゴミ箱へ'));
        return;
      }
      buildEditor(post);
    });
  }

  function buildEditor(post) {
    var isNew = !post;
    var version = post ? post.version : null;
    var dirty = false;
    var fields = {};
    var boxes = {};
    function field(name, label, control, help) {
      control.id = 'f-' + name;
      fields[name] = control;
      control.addEventListener('input', function () { dirty = true; });
      var err = h('p', { class: 'field-error', id: 'e-' + name });
      control.setAttribute('aria-describedby', 'e-' + name);
      boxes[name] = { box: h('div', { class: 'field' }, h('label', { for: 'f-' + name }, label), control, help ? h('p', { class: 'help' }, help) : null, err), err: err };
      return boxes[name].box;
    }
    function options(list, current, placeholder) {
      var opts = placeholder ? [h('option', { value: '' }, placeholder)] : [];
      list.forEach(function (o) { opts.push(h('option', { value: o[0], selected: o[0] === current ? true : null }, o[1])); });
      return opts;
    }

    var slugInput = h('input', { type: 'text', value: post ? post.slug : '', disabled: !isNew, inputmode: 'url', autocapitalize: 'off', spellcheck: 'false', placeholder: '例: my-first-trip', maxlength: '80' });
    var mediaOpts = state.media.map(function (m) { return [m, m.replace(/^assets\/img\//, '')]; });
    var coverSelect = h('select', null, options(mediaOpts, post ? post.cover : '', '（未設定：公開するときに必須）'));
    var coverHelp = state.media.length
      ? '下書きは画像なしで保存できます。公開するときはアイキャッチ画像が必要です（画像は assets/img に追加する方式）。'
      : '画像候補がありません。下書きは画像なしで保存できます。公開するには assets/img に画像を追加し、画像一覧を取り込んでください。';
    var bodyArea = h('textarea', { class: 'body', rows: '16', value: post ? post.body : '' });
    var insertSelect = h('select', { 'aria-label': '本文に挿入する画像' }, options(mediaOpts, '', '本文に画像を挿入…'));
    var insertBtn = h('button', { class: 'btn btn-outline btn-small', type: 'button', onclick: function () {
      if (!insertSelect.value) return;
      var text = '![画像の説明](' + insertSelect.value + ')';
      var s = bodyArea.selectionStart, e = bodyArea.selectionEnd;
      bodyArea.value = bodyArea.value.slice(0, s) + text + bodyArea.value.slice(e);
      bodyArea.focus(); bodyArea.selectionStart = bodyArea.selectionEnd = s + text.length;
      dirty = true; insertSelect.value = '';
    } }, '挿入');

    // ---- 広告・PR表示 ----
    var AD_KIND_LABELS = [['none', 'なし'], ['affiliate', 'アフィリエイト'], ['sponsored', '企業PR']];
    var curAds = post && post.ads ? post.ads : null;
    var adKindInputs = AD_KIND_LABELS.map(function (k) {
      var inp = h('input', { type: 'radio', name: 'ads-kind', value: k[0] });
      inp.checked = (curAds ? curAds.kind : 'none') === k[0];
      return inp;
    });
    var adProgramInputs = state.adPrograms.map(function (pr) {
      var inp = h('input', { type: 'checkbox', name: 'ads-program', value: pr.id });
      inp.checked = !!(curAds && curAds.programs.indexOf(pr.id) >= 0);
      return inp;
    });
    function adKind() {
      var c = adKindInputs.filter(function (i) { return i.checked; })[0];
      return c ? c.value : 'none';
    }
    function syncAdPrograms() {
      var off = adKind() === 'none';
      adProgramInputs.forEach(function (i) { i.disabled = off; });
    }
    var adsErr = h('p', { class: 'field-error', id: 'e-ads' });
    var adsBox = h('fieldset', { class: 'field ads-field', 'aria-describedby': 'e-ads' },
      h('legend', null, '広告・PR表示'),
      h('div', { class: 'choice-row' }, adKindInputs.map(function (inp, i) {
        return h('label', { class: 'choice' }, inp, ' ' + AD_KIND_LABELS[i][1]);
      })),
      adProgramInputs.length ? h('div', { class: 'choice-row' }, h('span', { class: 'choice-label' }, '提携先：'), adProgramInputs.map(function (inp, i) {
        return h('label', { class: 'choice' }, inp, ' ' + state.adPrograms[i].name);
      })) : h('p', { class: 'help' }, '提携先が登録されていません。'),
      h('p', { class: 'help' }, 'アフィリエイトリンクを含む記事は「アフィリエイト」にして提携先を選んでください。公開サイトの記事冒頭に「広告・PR」、記事カードに「PR」が表示されます。'),
      adsErr);
    adKindInputs.concat(adProgramInputs).forEach(function (i) {
      i.addEventListener('change', function () { dirty = true; syncAdPrograms(); });
    });
    syncAdPrograms();
    fields.ads = adKindInputs[0];
    boxes.ads = { box: adsBox, err: adsErr };
    function collectAds() {
      var kind = adKind();
      if (kind === 'none') return null;
      return { kind: kind, programs: adProgramInputs.filter(function (i) { return i.checked; }).map(function (i) { return i.value; }) };
    }

    var conflictBox = h('div');
    var form = h('form', { class: 'card', novalidate: true },
      post && post.isSample ? h('p', { class: 'notice notice-warn' }, 'これは架空のサンプル記事です。公開することはできません。') : null,
      conflictBox,
      field('slug', 'URL用 slug', slugInput, isNew ? '半角英小文字・数字・ハイフン。作成後は変更できません。' : '作成後は変更できません。'),
      field('title', 'タイトル', h('input', { type: 'text', value: post ? post.title : '', maxlength: '120', required: true })),
      h('div', { class: 'row' },
        field('category', 'カテゴリー', h('select', null, options(state.categories.map(function (c) { return [c.slug, c.name]; }), post ? post.category : '', 'カテゴリーを選択'))),
        field('date', '公開日', h('input', { type: 'date', value: post ? post.date : today() }))),
      field('tags', 'タグ', h('input', { type: 'text', value: post ? post.tags.join(', ') : '', placeholder: '例: 旅行, 写真' }), 'カンマ区切り・10個まで'),
      field('cover', 'アイキャッチ画像（公開時は必須）', coverSelect, coverHelp),
      field('excerpt', '要約（一覧に表示）', h('textarea', { rows: '3', maxlength: '300', value: post ? post.excerpt : '' })),
      field('body', '本文（Markdown）', bodyArea),
      h('div', { class: 'inline' }, insertSelect, insertBtn),
      adsBox);

    function collect() {
      return {
        slug: slugInput.value.trim(), title: fields.title.value, category: fields.category.value, date: fields.date.value,
        tags: fields.tags.value, cover: fields.cover.value, excerpt: fields.excerpt.value, body: fields.body.value,
        ads: collectAds(),
      };
    }
    function clearErrors() {
      Object.keys(boxes).forEach(function (k) { boxes[k].err.textContent = ''; boxes[k].box.classList.remove('has-error'); });
      conflictBox.replaceChildren();
    }
    function handleError(err) {
      if (err.status === 422 && err.data && err.data.fields) {
        var first = null;
        Object.keys(err.data.fields).forEach(function (k) {
          if (boxes[k]) { boxes[k].err.textContent = err.data.fields[k]; boxes[k].box.classList.add('has-error'); first = first || fields[k]; }
        });
        toast(err.message, 'error');
        if (first) first.focus();
        return;
      }
      if (err.status === 409 && err.data && err.data.error === 'version_conflict') {
        conflictBox.replaceChildren(h('div', { class: 'notice notice-error', role: 'alert' },
          h('p', null, 'ほかの画面（別の端末やタブ）でこの記事が更新されています。上書きを防ぐため保存を中止しました。'),
          h('p', null, '最新の内容を読み込むと、この画面で入力中の変更は失われます。必要なら本文をコピーしてから読み込んでください。'),
          h('button', { class: 'btn btn-outline btn-small', type: 'button', onclick: function () { dirty = false; renderEditor(post.slug); } }, '最新の内容を読み込む')));
        conflictBox.scrollIntoView({ block: 'center' });
        return;
      }
      fail(err);
    }
    function busy(on) { Array.prototype.forEach.call(form.querySelectorAll('button'), function (b) { b.disabled = on; }); }

    /** 公開に必要なアイキャッチ画像が未設定なら、送信前に案内して止める（API 側でも同じ確認をする） */
    function coverMissingForPublish() {
      if (fields.cover.value) return false;
      clearErrors();
      boxes.cover.err.textContent = '公開するにはアイキャッチ画像が必要です';
      boxes.cover.box.classList.add('has-error');
      toast('公開するにはアイキャッチ画像を選んでください', 'error');
      fields.cover.focus();
      return true;
    }

    function save() {
      clearErrors();
      if (isNew) {
        return api('POST', '/api/posts', Object.assign(collect(), { status: 'draft' })).then(function (r) {
          // 作成済みになったので、以降は編集として扱う（公開に失敗しても二重作成しない）
          isNew = false; dirty = false; post = r.post; version = r.post.version;
          slugInput.disabled = true;
          history.replaceState(null, '', '#/edit/' + encodeURIComponent(r.post.slug));
          currentHash = location.hash;
          return r.post;
        });
      }
      return api('PUT', '/api/posts/' + encodeURIComponent(post.slug), Object.assign(collect(), { version: version })).then(function (r) {
        dirty = false; version = r.post.version; post = r.post; return r.post;
      });
    }
    function onSave() {
      if (post && post.status === 'published' && coverMissingForPublish()) return;
      var wasNew = isNew;
      busy(true);
      save().then(function (p) {
        toast(wasNew ? '下書きとして保存しました' : '保存しました');
        buildEditor(p);
      }).catch(handleError).then(function () { busy(false); });
    }
    function changeStatus(st, confirmText) {
      if (st === 'published' && coverMissingForPublish()) return;
      if (confirmText && !confirm(confirmText)) return;
      busy(true);
      var first = (isNew || dirty) ? save() : Promise.resolve(post);
      first.then(function (p) {
        return api('POST', '/api/posts/' + encodeURIComponent(p.slug) + '/status', { status: st, version: p.version });
      }).then(function (r) {
        toast('「' + STATUS[st] + '」にしました');
        buildEditor(r.post);
      }).catch(handleError).then(function () { busy(false); });
    }
    function toTrash() {
      if (!confirm('この記事をゴミ箱に移動します。公開中の場合は公開対象から外れます。よろしいですか？')) return;
      busy(true);
      api('POST', '/api/posts/' + encodeURIComponent(post.slug) + '/trash', { version: version }).then(function () {
        dirty = false; // ゴミ箱へ移した記事の編集内容は破棄してよい（本人の操作のため確認しない）
        toast('ゴミ箱に移動しました'); go('#/posts');
      }).catch(handleError).then(function () { busy(false); });
    }

    // プレビュー：入力中（未保存）の値をそのまま表示する。保存・公開・API 呼び出しは一切しない。
    // 画面の切り替え（URL の変更）をしない重ね表示なので、未保存データ保護（leaveGuard）にも影響しない
    var previewBtn = h('button', { class: 'btn btn-outline', type: 'button', onclick: function () {
      openPreviewOverlay(previewFromForm(collect(), post, dirty || isNew), previewBtn);
    } }, 'プレビュー');
    var buttons = [h('button', { class: 'btn', type: 'button', onclick: onSave }, isNew ? '下書き保存' : '保存'), previewBtn];
    var st = post ? post.status : 'draft';
    var sample = post && post.isSample;
    if (!sample && st !== 'published') buttons.push(h('button', { class: 'btn btn-outline', type: 'button', onclick: function () { changeStatus('published', '保存して「公開」にします。よろしいですか？'); } }, '公開する'));
    if (!isNew && st === 'published') buttons.push(h('button', { class: 'btn btn-outline', type: 'button', onclick: function () { changeStatus('private', '「非公開」にします。よろしいですか？'); } }, '非公開にする'));
    if (!isNew && st !== 'draft') buttons.push(h('button', { class: 'btn btn-outline', type: 'button', onclick: function () { changeStatus('draft'); } }, '下書きに戻す'));
    if (!isNew) buttons.push(h('button', { class: 'btn btn-danger', type: 'button', onclick: toTrash }, 'ゴミ箱へ'));
    append(form, h('div', { class: 'actions' }, buttons));

    var title = isNew ? '新規作成' : '記事の編集';
    var main = layout(title, post ? h('div', { class: 'meta' }, statusBadge(post.status), h('span', null, '版 ' + post.version), h('span', null, '更新 ' + post.updated)) : null, form);
    main.querySelector('form').addEventListener('submit', function (e) { e.preventDefault(); onSave(); });
    // 未保存の変更の判定をこの編集画面の状態に結び付ける（保存成功で dirty=false → 警告解除）
    leaveGuard = function () { return dirty; };
  }

  /* ---------- サイトプレビュー ----------
   * 公開サイトと同じ CSS・表示処理（admin/public/preview/site/ に同期したコピー）を、sandbox 付き iframe の中で動かす。
   * - iframe は sandbox="allow-scripts" のみ（allow-same-origin 等は付けない）→ Cookie・API・この画面に触れられない
   * - srcdoc は記事データを含まない骨組み（preview/shells.js）だけ。記事データは postMessage で渡す
   * - 渡す相手は、自分で作った iframe（合言葉 nonce と送信元ウィンドウが一致したもの）だけ
   * - プレビューでは保存・公開・削除などの書き込み API を一切呼ばない */
  var PREVIEW_LABEL = { draft: '未公開プレビュー（下書き）', private: '未公開プレビュー（非公開）', published: '公開中の記事のプレビュー' };
  var pendingFrames = {};
  var DATE_OK = /^\d{4}-\d{2}-\d{2}$/;

  function clip(v, max) { v = v == null ? '' : String(v); return v.length > max ? v.slice(0, max) : v; }
  function previewTags(v) {
    var list = Array.isArray(v) ? v : String(v || '').split(/[,、]/);
    var out = [];
    list.forEach(function (t) { t = clip(String(t).trim(), 40); if (t && out.indexOf(t) < 0 && out.length < 20) out.push(t); });
    return out;
  }
  /** 広告設定を、公開サイトの posts.json と同じ形（表示名・リンク判定パターンつき）にする。広告なしは null */
  function previewAds(ads) {
    if (!ads || (ads.kind !== 'affiliate' && ads.kind !== 'sponsored')) return null;
    var progs = state.adPrograms.filter(function (p) { return Array.isArray(ads.programs) && ads.programs.indexOf(p.id) >= 0; }).slice(0, 10);
    return {
      kind: ads.kind,
      programs: progs.map(function (p) { return clip(p.id, 40); }),
      programNames: progs.map(function (p) { return clip(p.name, 60); }),
      linkPatterns: progs.reduce(function (a, p) { return a.concat(p.linkPatterns.slice(0, 10).map(function (x) { return clip(x, 300); })); }, []).slice(0, 30),
    };
  }
  function previewCategories() {
    return state.categories.slice(0, 100).map(function (c) {
      return { slug: clip(c.slug, 60), name: clip(c.name, 60), description: clip(c.description || '', 300) };
    });
  }
  function previewData(src, post, unsaved) {
    var date = DATE_OK.test(src.date || '') ? src.date : '';
    var data = {
      post: {
        title: clip(src.title, 200), category: clip(src.category, 60), excerpt: clip(src.excerpt, 400), cover: clip(src.cover, 400),
        body: clip(src.body, 210000), date: date, updated: post && DATE_OK.test(post.updated || '') ? post.updated : date,
        status: post && PREVIEW_LABEL[post.status] ? post.status : 'draft', isSample: !!(post && post.isSample),
        unsaved: !!unsaved, tags: previewTags(src.tags),
      },
      categories: previewCategories(),
    };
    var ads = previewAds(src.ads);
    if (ads) data.post.ads = ads; // 広告なしの記事は項目自体を送らない（プレビュー側は「なし」として扱う）
    return data;
  }
  function previewFromForm(values, post, unsaved) { return previewData(values, post, unsaved); }
  function previewFromPost(post) { return previewData(post, post, false); }

  function randomNonce() {
    var a = new Uint8Array(16);
    crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }

  var PREVIEW_READY_TIMEOUT_MS = 8000;
  var PREVIEW_STALE_MESSAGE = 'プレビューを表示できませんでした。管理画面のセキュリティ設定（_headers の CSP）が、プレビュー用ファイルより古い可能性があります。'
    + 'sync_preview_assets.py を実行した後は wrangler pages dev を再起動し（_headers は起動時にだけ読み込まれます）、このページを再読み込みしてください。';

  /** onTimeout：iframe から一定時間「準備完了」が届かないとき（CSP で埋め込みが止められた場合など）に呼ぶ */
  function makePreviewFrame(view, data, onTimeout) {
    var shells = window.SHN_PREVIEW_SHELLS;
    if (!shells || typeof shells[view] !== 'string') {
      return h('p', { class: 'notice notice-error' }, 'プレビュー用のファイルがありません。admin/scripts/sync_preview_assets.py を実行してください。');
    }
    var nonce = randomNonce();
    var html = shells[view].split('{{NONCE}}').join(nonce);
    var frame = h('iframe', {
      class: 'preview-frame', sandbox: 'allow-scripts', referrerpolicy: 'no-referrer',
      title: view === 'card' ? 'サイトプレビュー（記事カード）' : 'サイトプレビュー（記事詳細）', srcdoc: html,
    });
    pendingFrames[nonce] = { frame: frame, view: view, data: data };
    setTimeout(function () {
      var p = pendingFrames[nonce];
      if (!p) return;                 // 正常に準備完了した
      delete pendingFrames[nonce];
      if (frame.parentNode && onTimeout) onTimeout(); // 表示中の iframe だけ（切り替え済みの古い iframe は無視）
    }, PREVIEW_READY_TIMEOUT_MS);
    return frame;
  }

  // 記事が参照する画像（assets/img の同期済み画像）だけを、管理画面と同じ場所から読み込んで data: 画像にする。
  // iframe は origin を持たず、どこにも接続できないため、親画面が代わりに読み込んで渡す
  var IMG_TYPES = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' };
  var LOCAL_IMG = /^assets\/img\/[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
  function toBase64(buf) {
    var bytes = new Uint8Array(buf);
    var s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function previewImages(post) {
    var refs = [post.cover];
    String(post.body).replace(/!\[[^\]]*\]\(([^)\s]+)\)/g, function (_, ref) { refs.push(ref); return ''; });
    var wanted = refs.filter(function (r, i) { return LOCAL_IMG.test(r || '') && refs.indexOf(r) === i; }).slice(0, 30);
    var images = {};
    return Promise.all(wanted.map(function (ref) {
      var type = IMG_TYPES[ref.split('.').pop().toLowerCase()];
      if (!type) return null;
      return fetch('preview/site/' + ref, { credentials: 'same-origin' }).then(function (res) {
        if (!res.ok) return null;
        return res.arrayBuffer().then(function (buf) {
          if (buf.byteLength > 10 * 1024 * 1024) return;
          images[ref] = 'data:' + type + ';base64,' + toBase64(buf);
        });
      }).catch(function () { return null; });
    })).then(function () { return images; });
  }

  // iframe からの「準備できました」を受けたら、その iframe にだけ記事データを渡す
  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d !== 'object' || d.type !== 'shn-preview-ready' || typeof d.nonce !== 'string') return;
    var p = pendingFrames[d.nonce];
    if (!p || ev.origin !== 'null' || !p.frame.contentWindow || ev.source !== p.frame.contentWindow) return;
    delete pendingFrames[d.nonce];
    previewImages(p.data.post).then(function (images) {
      if (!p.frame.contentWindow) return; // その間にプレビューが閉じられた
      // sandbox の iframe は origin を持たないため宛先は '*'。送り先は自分で作った iframe のウィンドウに限定している
      p.frame.contentWindow.postMessage({
        type: 'shn-preview-data', nonce: d.nonce, view: p.view,
        post: p.data.post, categories: p.data.categories, images: images,
      }, '*');
    });
  });

  function publicSiteLink() {
    var u = state.publicSiteUrl;
    if (!u || !/^https?:\/\/[^\s"'<>]+$/.test(u)) return h('span', { class: 'help' }, '公開サイトの URL が未設定です');
    return h('a', { class: 'btn btn-outline btn-small', href: u, target: '_blank', rel: 'noopener noreferrer' }, '公開サイトを別タブで開く');
  }

  function previewPanel(data, onClose) {
    var view = 'post';
    var device = 'pc';
    var stage = h('div', { class: 'preview-stage', 'data-device': device });
    function group(label, items, current, onPick) {
      var wrap = h('div', { class: 'seg', role: 'group', 'aria-label': label });
      items.forEach(function (it) {
        wrap.appendChild(h('button', { class: 'seg-btn', type: 'button', 'data-value': it[0], 'aria-pressed': it[0] === current ? 'true' : 'false',
          onclick: function () {
            Array.prototype.forEach.call(wrap.querySelectorAll('button'), function (b) { b.setAttribute('aria-pressed', b === this ? 'true' : 'false'); }, this);
            onPick(it[0]);
          } }, it[1]));
      });
      return wrap;
    }
    function fit() {
      if (!stage.style || !stage.clientWidth) return;
      var s = device === 'pc' ? Math.min(1, stage.clientWidth / 1200) : 1;
      stage.style.setProperty('--preview-scale', String(s));
    }
    var hint = h('div', { class: 'preview-hint' });
    function render() {
      stage.setAttribute('data-device', device);
      hint.replaceChildren();
      stage.replaceChildren(makePreviewFrame(view, data, function () {
        hint.replaceChildren(h('p', { class: 'notice notice-error preview-timeout', role: 'alert' }, PREVIEW_STALE_MESSAGE));
      }));
      setTimeout(fit, 0);
    }
    var status = h('span', { class: 'preview-status preview-status-' + data.post.status },
      PREVIEW_LABEL[data.post.status] + (data.post.unsaved ? '（未保存の変更を含む）' : ''));
    var toolbar = h('div', { class: 'preview-toolbar' }, status,
      group('表示する画面', [['post', '記事詳細'], ['card', '記事カード']], view, function (v) { view = v; render(); }),
      group('表示サイズ', [['pc', 'PC'], ['mobile', 'スマートフォン']], device, function (v) { device = v; stage.setAttribute('data-device', v); fit(); }),
      publicSiteLink(),
      onClose ? h('button', { class: 'btn btn-small preview-close', type: 'button', onclick: onClose }, 'プレビューを閉じる') : null);
    render();
    return h('div', { class: 'preview-panel' }, toolbar,
      h('p', { class: 'help' }, 'プレビューは確認用です。保存・公開はされません。外部の画像やリンクは読み込みません。'), hint, stage);
  }

  function openPreviewOverlay(data, trigger) {
    var overlay;
    function close() {
      overlay.remove();
      if (trigger) trigger.focus();
    }
    overlay = h('div', { class: 'preview-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '記事のプレビュー' }, previewPanel(data, close));
    overlay.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
    app.appendChild(overlay);
    var btn = overlay.querySelector('.preview-close');
    if (btn) btn.focus();
    return overlay;
  }

  function renderPreview() {
    return api('GET', '/api/posts').then(function (r) {
      if (!r.posts.length) {
        layout('サイトプレビュー', h('p', { class: 'empty' }, 'プレビューできる記事がありません。'), publicSiteLink());
        return;
      }
      var select = h('select', { id: 'preview-post' }, r.posts.map(function (p) {
        return h('option', { value: p.slug }, '［' + (STATUS[p.status] || p.status) + '］' + p.title);
      }));
      var holder = h('div', { class: 'preview-holder' });
      function show(slug) {
        holder.replaceChildren(h('p', { class: 'loading' }, '読み込み中…'));
        return api('GET', '/api/posts/' + encodeURIComponent(slug)).then(function (g) {
          holder.replaceChildren(previewPanel(previewFromPost(g.post), null));
        }).catch(fail);
      }
      select.addEventListener('change', function () { show(select.value); });
      layout('サイトプレビュー',
        h('p', { class: 'help' }, '保存済みの記事（下書き・公開・非公開）を、公開サイトと同じデザインで確認できます。プレビューしても保存・公開はされません。'),
        h('div', { class: 'field' }, h('label', { for: 'preview-post' }, 'プレビューする記事'), select),
        holder);
      return show(r.posts[0].slug);
    });
  }

  /* ---------- ゴミ箱 ---------- */
  function renderTrash() {
    return api('GET', '/api/posts?trash=1').then(function (r) {
      var list = r.posts.length ? h('ul', { class: 'list table-list' }, r.posts.map(function (p) {
        return h('li', { class: 'item' },
          h('div', { class: 'item-title' }, p.title), h('div', { class: 'meta' }, h('span', null, p.slug), h('span', null, categoryName(p.category))),
          h('div', { class: 'item-row' },
            h('button', { class: 'btn btn-outline btn-small', type: 'button', onclick: function () {
              api('POST', '/api/posts/' + encodeURIComponent(p.slug) + '/restore', { version: p.version }).then(function () { toast('下書きとして戻しました'); renderTrash(); }).catch(fail);
            } }, '下書きとして戻す'),
            h('button', { class: 'btn btn-danger btn-small', type: 'button', onclick: function () {
              if (!confirm('「' + p.title + '」を完全に削除します。元に戻せません。よろしいですか？')) return;
              api('DELETE', '/api/posts/' + encodeURIComponent(p.slug), { version: p.version }).then(function () { toast('完全に削除しました'); renderTrash(); }).catch(function (e) {
                if (e.status === 403 && e.data && e.data.error === 'reauth_required') { alert(e.message + '\n（完全削除はログインから15分以内に限られます）'); return; }
                fail(e);
              });
            } }, '完全に削除')));
      })) : h('p', { class: 'empty' }, 'ゴミ箱は空です。');
      layout('ゴミ箱', h('p', { class: 'help' }, 'ゴミ箱の記事は公開対象になりません。戻した記事は必ず「下書き」になります。'), list);
    });
  }

  /* ---------- カテゴリー ---------- */
  function renderCategories() {
    return api('GET', '/api/categories').then(function (r) {
      state.categories = r.categories;
      var list = h('ul', { class: 'list table-list' }, r.categories.map(function (c) {
        var name = h('input', { type: 'text', value: c.name, 'aria-label': c.slug + ' の名前', maxlength: '30' });
        var desc = h('input', { type: 'text', value: c.description, 'aria-label': c.slug + ' の説明', maxlength: '200' });
        return h('li', { class: 'item' },
          h('div', { class: 'meta' }, h('span', null, c.slug), h('span', null, c.count + ' 件')),
          h('div', { class: 'field' }, name), h('div', { class: 'field' }, desc),
          h('div', { class: 'item-row' },
            h('button', { class: 'btn btn-outline btn-small', type: 'button', onclick: function () {
              api('PUT', '/api/categories/' + encodeURIComponent(c.slug), { name: name.value, description: desc.value }).then(function () { toast('保存しました'); renderCategories(); }).catch(fail);
            } }, '保存'),
            h('button', { class: 'btn btn-danger btn-small', type: 'button', onclick: function () {
              if (!confirm('カテゴリー「' + c.name + '」を削除します。よろしいですか？')) return;
              api('DELETE', '/api/categories/' + encodeURIComponent(c.slug)).then(function () { toast('削除しました'); renderCategories(); }).catch(fail);
            } }, '削除')));
      }));
      var nslug = h('input', { type: 'text', id: 'nc-slug', placeholder: '例: news', autocapitalize: 'off', maxlength: '40' });
      var nname = h('input', { type: 'text', id: 'nc-name', placeholder: '例: お知らせ', maxlength: '30' });
      var ndesc = h('input', { type: 'text', id: 'nc-desc', maxlength: '200' });
      var add = h('form', { class: 'card', novalidate: true },
        h('div', { class: 'row' },
          h('div', { class: 'field' }, h('label', { for: 'nc-slug' }, 'slug'), nslug),
          h('div', { class: 'field' }, h('label', { for: 'nc-name' }, '名前'), nname)),
        h('div', { class: 'field' }, h('label', { for: 'nc-desc' }, '説明'), ndesc),
        h('button', { class: 'btn', type: 'submit' }, '追加'));
      add.addEventListener('submit', function (e) {
        e.preventDefault();
        api('POST', '/api/categories', { slug: nslug.value, name: nname.value, description: ndesc.value }).then(function () { toast('追加しました'); renderCategories(); }).catch(function (err) {
          if (err.data && err.data.fields) toast(Object.values(err.data.fields).join(' / '), 'error'); else fail(err);
        });
      });
      layout('カテゴリー', list, h('h2', null, 'カテゴリーを追加'), add,
        h('p', { class: 'help' }, '記事で使われているカテゴリー（ゴミ箱を含む）は削除できません。slug は後から変更できません。'));
    });
  }

  /* ---------- タグ ---------- */
  function renderTags() {
    return api('GET', '/api/tags').then(function (r) {
      var list = r.tags.length ? h('ul', { class: 'list table-list' }, r.tags.map(function (t) {
        return h('li', { class: 'item' }, h('div', { class: 'item-row' },
          h('span', null, '# ' + t.tag + '（' + t.count + '件）'),
          h('span', { class: 'inline' },
            h('button', { class: 'btn btn-outline btn-small', type: 'button', onclick: function () {
              var to = prompt('新しいタグ名', t.tag);
              if (to == null || to.trim() === t.tag) return;
              api('POST', '/api/tags/rename', { from: t.tag, to: to }).then(function () { toast('変更しました'); renderTags(); }).catch(function (err) {
                if (err.data && err.data.fields) toast(Object.values(err.data.fields).join(' / '), 'error'); else fail(err);
              });
            } }, '名前を変更'),
            h('button', { class: 'btn btn-danger btn-small', type: 'button', onclick: function () {
              if (!confirm('タグ「' + t.tag + '」をすべての記事から外します。よろしいですか？')) return;
              api('POST', '/api/tags/delete', { tag: t.tag }).then(function () { toast('削除しました'); renderTags(); }).catch(fail);
            } }, '削除'))));
      })) : h('p', { class: 'empty' }, 'タグはまだありません。');
      layout('タグ', list, h('p', { class: 'help' }, 'タグは記事の編集画面でカンマ区切りで追加できます。'));
    });
  }

  // 管理画面内の移動（メニュー・リンク・戻る/進む）：未保存の変更があれば確認し、
  // キャンセルなら URL だけ元に戻して画面（入力内容）はそのまま残す
  window.addEventListener('hashchange', function () {
    if (location.hash === currentHash) return;
    if (!confirmLeave()) {
      history.replaceState(null, '', currentHash || '#/posts');
      return;
    }
    route();
  });
  // 再読み込み・タブを閉じる：未保存の変更があればブラウザ標準の確認を出す
  window.addEventListener('beforeunload', function (e) {
    if (!hasUnsavedChanges()) return undefined;
    e.preventDefault();
    e.returnValue = LEAVE_MESSAGE;
    return LEAVE_MESSAGE;
  });
  route();
})();

/*
 * お問い合わせフォーム（contact.html）
 * - /api/contact-config でフォームが使えるか確認し、使えるときだけ Turnstile を読み込んで表示する
 * - 入力をブラウザ側でも検証（最終的な検証はサーバー側 _worker.js が行う）
 * - 送信中・成功・失敗を表示し、送信中は二重送信を防ぐ
 * - サーバーが「送信した」と明確に返したときだけ成功と表示する
 * - 入力内容をブラウザに保存しない
 */
(function (global) {
  'use strict';

  var LIMITS = { name: 100, email: 254, subject: 150, message: 5000 };
  var EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
  // eslint-disable-next-line no-control-regex
  var CONTROL_LINE = /[\u0000-\u001f\u007f]/;
  var TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

  /** 入力検証（サーバー側と同じ基準）。エラーがある項目名 → メッセージ */
  function validate(v) {
    var errors = {};
    function need(key, max) {
      var t = (v[key] || '').trim();
      if (!t) errors[key] = '入力してください';
      else if (t.length > max) errors[key] = max + '文字以内で入力してください';
      else if (key !== 'message' && CONTROL_LINE.test(t)) errors[key] = '使用できない文字が含まれています';
    }
    need('name', LIMITS.name);
    need('email', LIMITS.email);
    if (!errors.email && !EMAIL_RE.test(v.email.trim())) errors.email = 'メールアドレスの形式が正しくありません';
    need('subject', LIMITS.subject);
    need('message', LIMITS.message);
    if (v.consent !== true) errors.consent = 'プライバシーポリシーへの同意が必要です';
    if (!v.token) errors.token = '迷惑メール対策の確認が完了していません。しばらく待ってから、もう一度お試しください';
    return errors;
  }

  function init() {
    var form = document.getElementById('contact-form');
    var unavailable = document.getElementById('contact-form-unavailable');
    if (!form) return;
    var submitBtn = document.getElementById('cf-submit');
    var status = document.getElementById('cf-status');
    var widgetId = null;
    var token = '';
    var sending = false;

    function showUnavailable() { form.hidden = true; if (unavailable) unavailable.hidden = false; }

    function setStatus(kind, text) {
      status.textContent = '';
      if (!text) return;
      var p = document.createElement('p');
      p.className = 'notice ' + (kind === 'success' ? 'notice-success' : kind === 'error' ? 'notice-error' : '');
      p.textContent = text;
      status.appendChild(p);
    }
    function setFieldErrors(errors) {
      ['name', 'email', 'subject', 'message', 'consent', 'token'].forEach(function (k) {
        var el = document.getElementById('cf-' + k + '-error');
        if (el) el.textContent = errors[k] || '';
        var box = el && el.parentNode;
        if (box && box.classList) box.classList.toggle('has-error', !!errors[k]);
      });
    }
    function values() {
      return {
        name: form.elements.name.value, email: form.elements.email.value, subject: form.elements.subject.value,
        message: form.elements.message.value, consent: form.elements.consent.checked, website: form.elements.website.value,
        token: token,
      };
    }
    function resetTurnstile() {
      token = '';
      if (global.turnstile && widgetId !== null) global.turnstile.reset(widgetId);
    }

    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (sending) return; // 二重送信防止
      var v = values();
      var errors = validate(v);
      setFieldErrors(errors);
      if (Object.keys(errors).length) {
        setStatus('error', '入力内容を確認してください。');
        return;
      }
      sending = true;
      submitBtn.disabled = true;
      submitBtn.textContent = '送信中…';
      setStatus('info', '送信しています。画面を閉じずにお待ちください。');
      fetch('/api/contact', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({
          name: v.name, email: v.email, subject: v.subject, message: v.message, consent: v.consent, website: v.website, token: v.token,
        }),
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) { return { res: res, data: data }; });
      }).then(function (r) {
        if (r.res.ok && r.data && r.data.ok === true) {
          form.reset();
          setFieldErrors({});
          setStatus('success', 'お問い合わせを送信しました。内容を確認のうえ、ご連絡いたします。（自動返信メールはありません）');
        } else {
          if (r.data && r.data.fields) setFieldErrors(r.data.fields);
          setStatus('error', (r.data && r.data.message) || '送信できませんでした。時間をおいて再度お試しいただくか、メールでお問い合わせください。');
        }
      }).catch(function () {
        setStatus('error', '送信できませんでした。通信状態を確認して再度お試しいただくか、メールでお問い合わせください。');
      }).then(function () {
        sending = false;
        submitBtn.disabled = false;
        submitBtn.textContent = '送信する';
        resetTurnstile(); // トークンは1回限り。成功・失敗にかかわらず取り直す
      });
    });

    fetch('/api/contact-config', { credentials: 'same-origin' }).then(function (res) {
      return res.ok ? res.json() : { enabled: false };
    }).then(function (cfg) {
      if (!cfg || cfg.enabled !== true || typeof cfg.siteKey !== 'string' || !/^[0-9A-Za-z_-]{1,100}$/.test(cfg.siteKey)) {
        showUnavailable();
        return;
      }
      form.hidden = false;
      var s = document.createElement('script');
      s.src = TURNSTILE_SRC;
      s.async = true;
      s.onload = function () {
        if (!global.turnstile) { showUnavailable(); return; }
        widgetId = global.turnstile.render('#cf-turnstile', {
          sitekey: cfg.siteKey, action: 'contact', language: 'ja',
          callback: function (t) { token = t; setFieldErrors({}); },
          'expired-callback': function () { token = ''; },
          'error-callback': function () { token = ''; },
        });
      };
      s.onerror = function () {
        setStatus('error', '迷惑メール対策（Cloudflare Turnstile）を読み込めませんでした。メールでお問い合わせください。');
        submitBtn.disabled = true;
      };
      document.head.appendChild(s);
    }).catch(showUnavailable);
  }

  global.ShnContact = { validate: validate, LIMITS: LIMITS };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})(window);

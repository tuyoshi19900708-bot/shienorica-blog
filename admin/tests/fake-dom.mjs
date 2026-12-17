// テスト専用：admin.js を Node.js 上で動かすための最小限の疑似 DOM（依存パッケージなし）
// admin.js が使う機能（要素の生成・属性・イベント・value・location.hash・history など）だけを再現する。
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

class TextNode {
  constructor(text) { this.nodeType = 3; this.data = String(text); this.parentNode = null; }
  get textContent() { return this.data; }
}

class Element {
  constructor(tag, doc) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.disabled = false;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this._value = '';
    if (this.tagName === 'IFRAME') {
      // iframe の中身は動かさない。親画面から送られたメッセージだけを記録する
      this.contentWindow = { posted: [], postMessage(data, target) { this.posted.push({ data, target }); } };
    }
  }
  get id() { return this.attributes.id || ''; }
  set id(v) { this.attributes.id = String(v); }
  setAttribute(k, v) {
    if (k === 'class') this.className = String(v);
    else if (k === 'disabled') this.disabled = true;
    else this.attributes[k] = String(v);
  }
  getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; }
  get classList() {
    const el = this;
    const list = () => el.className.split(/\s+/).filter(Boolean);
    return {
      add: (c) => { if (!list().includes(c)) el.className = [...list(), c].join(' '); },
      remove: (c) => { el.className = list().filter((x) => x !== c).join(' '); },
      contains: (c) => list().includes(c),
    };
  }
  get value() {
    if (this.tagName === 'SELECT') {
      const opts = this.children.filter((c) => c.tagName === 'OPTION');
      const sel = opts.find((o) => o._selected) || opts[0];
      return sel ? sel.value : '';
    }
    if (this.tagName === 'OPTION') return this.getAttribute('value') ?? this.textContent; // option の value は属性と連動
    return this._value;
  }
  set value(v) {
    if (this.tagName === 'SELECT') {
      for (const o of this.children) if (o.tagName === 'OPTION') o._selected = o.value === String(v);
      return;
    }
    if (this.tagName === 'OPTION') { this.attributes.value = String(v); return; }
    this._value = String(v);
  }
  appendChild(c) {
    if (c.parentNode) c.parentNode.removeChild(c);
    if (this.tagName === 'SELECT' || c.tagName === 'OPTION') {
      if (c.attributes && 'selected' in c.attributes) c._selected = true;
    }
    this.children.push(c);
    c.parentNode = this;
    return c;
  }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    for (const n of nodes) this.appendChild(n);
  }
  get textContent() { return this.children.map((c) => c.textContent).join(''); }
  set textContent(t) { this.replaceChildren(); if (t !== '') this.appendChild(new TextNode(t)); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatchEvent(ev) {
    ev.target ??= this;
    ev.defaultPrevented ??= false;
    ev.preventDefault ??= function () { this.defaultPrevented = true; };
    for (let n = this; n; n = n.parentNode) {
      for (const fn of n.listeners?.[ev.type] || []) fn.call(n, ev);
      if (!ev.bubbles) break;
    }
    return !ev.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click', bubbles: true });
  }
  focus() { this.ownerDocument.activeElement = this; }
  scrollIntoView() {}
  *walk() { for (const c of this.children) if (c.nodeType === 1) { yield c; yield* c.walk(); } }
  matches(sel) {
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    const [tag, ...classes] = sel.split('.');
    if (tag && this.tagName !== tag.toUpperCase()) return false;
    return classes.every((c) => this.classList.contains(c));
  }
  querySelectorAll(selector) {
    const parts = selector.trim().split(/\s+/);
    return [...this.walk()].filter((el) => {
      if (!el.matches(parts[parts.length - 1])) return false;
      let i = parts.length - 2;
      for (let p = el.parentNode; p && i >= 0; p = p.parentNode) if (p.matches && p.matches(parts[i])) i--;
      return i < 0;
    });
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

/**
 * admin.js を疑似ブラウザで起動する。
 * fetchImpl(path, init) は Response を返す関数（テストでは管理 API の handle() に直結）。
 */
export function startAdminApp({ fetchImpl, hash = '#/posts', confirmAnswer = () => true }) {
  const doc = { activeElement: null };
  doc.createElement = (t) => new Element(t, doc);
  doc.createTextNode = (t) => new TextNode(t);
  doc.body = new Element('body', doc);
  const app = new Element('div', doc);
  app.id = 'app';
  doc.body.appendChild(app);
  doc.getElementById = (id) => [...doc.body.walk()].find((e) => e.id === id) || null;

  const confirms = [];
  const timers = [];
  const winListeners = {};
  let currentHash = hash;
  const pending = [];
  const window = {
    addEventListener: (t, fn) => { (winListeners[t] ||= []).push(fn); },
    scrollTo: () => {},
  };
  const location = {
    origin: 'http://admin.test',
    get hash() { return currentHash; },
    set hash(v) {
      const next = v.startsWith('#') ? v : '#' + v;
      if (next === currentHash) return;
      const oldURL = 'http://admin.test/' + currentHash;
      currentHash = next;
      // ブラウザと同様、hashchange は非同期で発生する
      pending.push(setImmediate(() => fire('hashchange', { type: 'hashchange', oldURL, newURL: 'http://admin.test/' + next })));
    },
  };
  const history = { replaceState: (_s, _t, url) => { currentHash = url.startsWith('#') ? url : '#' + url; } };
  function fire(type, ev) {
    for (const fn of winListeners[type] || []) {
      const r = fn(ev);
      if (r !== undefined) ev.returnValueFromHandler = r;
    }
    return ev;
  }

  const context = vm.createContext({
    window, document: doc, location, history, URLSearchParams, Promise, Object, Array, JSON, Error, Date, String,
    crypto: globalThis.crypto, Uint8Array, btoa: globalThis.btoa,
    fetch: trackFetch(fetchImpl),
    confirm: (msg) => { confirms.push(msg); return confirmAnswer(msg); },
    alert: () => {}, prompt: () => null,
    // タイマーは自動では動かさず、テストから runTimers() で進める
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
  });
  // index.html と同じ順番：プレビュー用の骨組み（shells.js）→ admin.js
  vm.runInContext(readFileSync(new URL('../public/preview/shells.js', import.meta.url), 'utf8'), context, { filename: 'shells.js' });
  vm.runInContext(readFileSync(new URL('../public/admin.js', import.meta.url), 'utf8'), context, { filename: 'admin.js' });

  return {
    doc, confirms,
    get hash() { return currentHash; },
    /** メニューのリンクを押したときと同じく URL の # 以降を変える */
    navigate(h) { location.hash = h; },
    /** 再読み込み・タブを閉じる操作の beforeunload を発生させ、警告が出るかを返す */
    beforeUnload() {
      const ev = { type: 'beforeunload', defaultPrevented: false, returnValue: '', preventDefault() { this.defaultPrevented = true; } };
      fire('beforeunload', ev);
      return ev.defaultPrevented || !!ev.returnValue;
    },
    /** 予約されたタイマー（setTimeout）をすべて実行する */
    runTimers() { const fns = timers.splice(0); for (const fn of fns) fn(); },
    /** window に message イベントを送る（iframe からの postMessage の代わり） */
    message(ev) { fire('message', { type: 'message', ...ev }); },
    $(id) { return doc.getElementById(id); },
    $$(sel) { return doc.body.querySelectorAll(sel); },
    heading() { const h1 = doc.body.querySelector('h1'); return h1 ? h1.textContent : null; },
    button(label) { return doc.body.querySelectorAll('button').find((b) => b.textContent === label) || null; },
    /** 利用者の入力と同じく value を変えて input イベントを発生させる */
    type(id, value) { const el = doc.getElementById(id); el.value = value; el.dispatchEvent({ type: 'input', bubbles: true }); },
    stop() { for (const p of pending) clearImmediate(p); },
  };
}

// 画面から呼ばれて、まだ応答が返っていない API 呼び出しの数（settle が完了を待つために使う）
let inflight = 0;
function trackFetch(fetchImpl) {
  return (...args) => {
    inflight++;
    return Promise.resolve().then(() => fetchImpl(...args)).finally(() => { inflight--; });
  };
}

/**
 * 非同期処理（API 呼び出し・画面描画）が落ち着くまで待つ。
 * 応答待ちの API 呼び出しが無くなってから、さらに rounds 回続けて何も起きないことを確認して戻る
 * （API 側のハッシュ計算などは実時間がかかるため、回数だけで待つと負荷が高いときに早く戻ってしまう）。
 */
export async function settle(rounds = 40, maxRounds = 20000) {
  let idle = 0;
  for (let i = 0; i < maxRounds; i++) {
    await new Promise((r) => setImmediate(r));
    if (inflight > 0) { idle = 0; continue; }
    if (++idle >= rounds) return;
  }
  throw new Error('settle: API 呼び出しが終わりません');
}

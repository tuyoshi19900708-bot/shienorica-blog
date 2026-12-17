// ローカル検証専用サーバー（Wrangler 未導入のため、Node.js 標準機能だけで管理画面と API を動かす）
//   node admin/dev/server.mjs [--port 8788] [--state <LOCALAPPDATA配下のDBファイル>]
// - 127.0.0.1 のみで待ち受け、外部通信は行わない
// - DB は PC のローカル領域（%LOCALAPPDATA%\shienorica-admin-dev）に置く。NAS 上には作らない
// - 認証設定は admin/.dev.vars（ADMIN_TOKEN_HASH=64桁の16進数）から読む。トークン本体は置かない
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync, statSync, realpathSync } from 'node:fs';
import { join, dirname, resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { D1Shim } from './d1-shim.mjs';
import { applyMigrations } from './migrate.mjs';
import { handle } from '../lib/app.js';

const ADMIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = join(ADMIN_DIR, 'public');
const LOCAL_BASE = process.env.LOCALAPPDATA ? resolve(process.env.LOCALAPPDATA, 'shienorica-admin-dev') : null;

function parseArgs(argv) {
  const args = { port: 8788, state: null, vars: {}, ignoreDevVars: false, trustTestIp: false, origin: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '--state') args.state = argv[++i];
    else if (a === '--origin') args.origin = argv[++i];
    else if (a === '--var') { const [k, ...v] = argv[++i].split('='); args.vars[k] = v.join('='); }
    else if (a === '--ignore-dev-vars') args.ignoreDevVars = true;
    else if (a === '--trust-test-ip') args.trustTestIp = true; // テスト専用：送信元IPの模擬を許可
    else throw new Error('不明な引数: ' + a);
  }
  return args;
}

function readDevVars() {
  const p = join(ADMIN_DIR, '.dev.vars');
  if (!existsSync(p)) return {};
  const out = {};
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  if (Object.values(out).some((v) => /shn_admin_[A-Za-z0-9_-]{43}/.test(v))) {
    throw new Error('.dev.vars にトークン本体が書かれています。ハッシュ（ADMIN_TOKEN_HASH）だけを置いてください');
  }
  return out;
}

function parseHeadersFile() {
  // public/_headers の "/*" ブロックだけを読む（本番の Pages と同じ見出しをローカルでも付ける）
  const p = join(PUBLIC_DIR, '_headers');
  const headers = {};
  if (!existsSync(p)) return headers;
  let inAll = false;
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) { inAll = line.trim() === '/*'; continue; }
    if (inAll) { const i = line.indexOf(':'); headers[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  }
  return headers;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png', '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif' };

function serveStatic(urlPath, res, staticHeaders) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = resolve(PUBLIC_DIR, '.' + rel);
  const name = file.split(sep).pop();
  if (!file.startsWith(PUBLIC_DIR + sep) || name.startsWith('_') || name.startsWith('.') || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...staticHeaders });
    res.end('Not Found');
    return;
  }
  res.writeHead(200, { 'Content-Type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream', ...staticHeaders });
  res.end(readFileSync(file));
}

export function startServer(opts) {
  const statePath = opts.state ? resolve(opts.state) : (LOCAL_BASE && join(LOCAL_BASE, 'state', 'admin.sqlite'));
  if (!LOCAL_BASE) throw new Error('LOCALAPPDATA が見つかりません');
  // アプリによって LOCALAPPDATA が別の実フォルダーへ振り替えられる場合があるため、実体パスでも比較する
  mkdirSync(LOCAL_BASE, { recursive: true });
  const bases = [LOCAL_BASE, realpathSync.native(LOCAL_BASE)].map((b) => b.toLowerCase() + sep);
  if (!statePath || !bases.some((b) => statePath.toLowerCase().startsWith(b))) {
    throw new Error('DB は %LOCALAPPDATA%\\shienorica-admin-dev 配下に置いてください（NAS 上には作成しません）');
  }
  mkdirSync(dirname(statePath), { recursive: true });
  const db = new D1Shim(statePath);
  applyMigrations(db.raw, (m) => console.log(m));

  const origin = opts.origin || `http://localhost:${opts.port}`;
  const env = { PUBLIC_SITE_URL: 'http://localhost:8080/', ...(opts.ignoreDevVars ? {} : readDevVars()), ADMIN_ORIGIN: origin, ...opts.vars, DB: db };
  const staticHeaders = parseHeadersFile();

  const server = createServer(async (req, res) => {
    try {
      if (req.url.startsWith('/api/') || req.url === '/api') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
        // Cloudflare と同様に、送信元IPはクライアントの申告ではなく接続元から設定する
        if (!opts.trustTestIp || !headers.get('cf-connecting-ip')) headers.set('CF-Connecting-IP', req.socket.remoteAddress || 'unknown');
        const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks);
        const response = await handle(new Request(`http://${req.headers.host || '127.0.0.1'}${req.url}`, { method: req.method, headers, body }), env);
        const out = {};
        response.headers.forEach((v, k) => { if (k !== 'set-cookie') out[k] = v; });
        const cookies = response.headers.getSetCookie();
        if (cookies.length) out['set-cookie'] = cookies;
        res.writeHead(response.status, out);
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
      serveStatic(req.url, res, staticHeaders);
    } catch (e) {
      console.error(e);
      res.writeHead(500); res.end('Internal Error');
    }
  });
  server.listen(opts.port, '127.0.0.1', () => {
    console.log(`SHIENORICA 管理画面（ローカル検証）: ${origin}/`);
    console.log(`DB: ${statePath}`);
    if (!/^[0-9a-f]{64}$/i.test(env.ADMIN_TOKEN_HASH || '')) console.log('注意: ADMIN_TOKEN_HASH が未設定のため、ログインできません（admin/README.md 参照）');
  });
  return { server, db };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer(parseArgs(process.argv.slice(2)));
}

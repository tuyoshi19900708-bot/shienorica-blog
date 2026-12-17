// 管理 API のルーター（許可リスト方式：ここに無いメソッド・パスはすべて拒否）
import { ApiError, errorResponse, json } from './http.js';
import { adProgramList } from './ad-programs.js';
import * as auth from './auth.js';
import * as posts from './posts.js';
import * as tax from './taxonomy.js';

const PUBLIC = { public: true }; // ログイン不要（この2つだけ）

const ROUTES = [
  ['POST', '/api/login', auth.login, PUBLIC],
  ['GET', '/api/session', auth.sessionInfo, PUBLIC],
  ['POST', '/api/logout', auth.logout],
  ['POST', '/api/logout-all', auth.logoutAll],
  ['GET', '/api/posts', posts.list],
  ['POST', '/api/posts', posts.create],
  ['GET', '/api/posts/:slug', posts.get],
  ['PUT', '/api/posts/:slug', posts.update],
  ['DELETE', '/api/posts/:slug', posts.destroy],
  ['POST', '/api/posts/:slug/status', posts.setStatus],
  ['POST', '/api/posts/:slug/trash', posts.trash],
  ['POST', '/api/posts/:slug/restore', posts.restore],
  ['GET', '/api/categories', tax.listCategories],
  ['POST', '/api/categories', tax.createCategory],
  ['PUT', '/api/categories/:slug', tax.updateCategory],
  ['DELETE', '/api/categories/:slug', tax.deleteCategory],
  ['GET', '/api/tags', tax.listTags],
  ['POST', '/api/tags/rename', tax.renameTag],
  ['POST', '/api/tags/delete', tax.deleteTag],
  ['GET', '/api/media', tax.listMedia],
  ['GET', '/api/ad-programs', () => json({ programs: adProgramList() })],
];

function match(pattern, path) {
  const a = pattern.split('/');
  const b = path.split('/');
  if (a.length !== b.length) return null;
  const params = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(':')) {
      if (!b[i]) return null;
      try { params[a[i].slice(1)] = decodeURIComponent(b[i]); } catch { return null; }
    } else if (a[i] !== b[i]) {
      return null;
    }
  }
  return params;
}

export async function handle(request, env) {
  try {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    let route = null;
    let params = null;
    let pathMatched = false;
    for (const r of ROUTES) {
      const p = match(r[1], path);
      if (!p) continue;
      pathMatched = true;
      if (r[0] === request.method) { route = r; params = p; break; }
    }
    if (!route) {
      throw pathMatched
        ? new ApiError(405, 'method_not_allowed', '許可されていない操作です')
        : new ApiError(404, 'not_found', '見つかりません');
    }
    auth.assertConfigured(env);
    const ctx = { request, env, url, params, session: null };
    if (!(route[3] && route[3].public)) {
      // 1) ログイン確認 → 2) GET 以外は CSRF 確認（Origin 完全一致・JSON・X-CSRF-Token）
      ctx.session = await auth.requireSession(request, env);
      if (request.method !== 'GET') auth.verifyCsrf(request, env, ctx.session);
    }
    return await route[2](ctx);
  } catch (err) {
    return errorResponse(err);
  }
}

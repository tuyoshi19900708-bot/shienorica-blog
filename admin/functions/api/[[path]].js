// Cloudflare Pages Functions の入口。/api/* をすべて管理 API のルーターへ渡す。
import { handle } from '../../lib/app.js';

export const onRequest = (context) => handle(context.request, context.env);

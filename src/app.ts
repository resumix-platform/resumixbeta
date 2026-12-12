// The platform-neutral fetch handler: Request in, Response out. Node runs it via src/server.ts;
// the same function can be exported from a Cloudflare Worker later.
import { Router } from './lib/router.ts';
import type { Services } from './services.ts';
import { HttpError, errorResponse, json } from './lib/http.ts';
import { apiRoutes } from './routes/api.ts';
import { adminRoutes } from './routes/admin.ts';
import { webhookRoutes } from './routes/webhooks.ts';
import { payRoutes } from './routes/pay.ts';

export type StaticServer = (pathname: string) => Promise<Response | null>;

/** Pages: clean URLs mapped to files in public/. */
export const PAGES: [RegExp, string][] = [
  [/^\/$/, '/index.html'],
  [/^\/app\/?$/, '/app.html'],
  [/^\/admin\/?$/, '/admin.html'],
  [/^\/c\/[A-Za-z0-9_-]+\/?$/, '/card.html'],
];

export const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src 'self' https://fonts.gstatic.com; script-src 'self' https://checkout.razorpay.com; frame-src https://api.razorpay.com https://checkout.razorpay.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

export function createApp(svc: Services, serveStatic?: StaticServer) {
  const router = new Router<Services>();
  apiRoutes(router);
  adminRoutes(router);
  webhookRoutes(router);
  payRoutes(router);

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    try {
      // CSRF: browsers sign in with a cookie, so every state-changing API call must carry a custom
      // header that a cross-site form cannot set. Webhooks are signed instead.
      if (url.pathname.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        const bearer = req.headers.get('authorization')?.startsWith('Bearer ');
        if (!bearer && req.headers.get('x-resumix') !== '1') throw new HttpError(403, 'csrf', 'Missing x-resumix header');
      }
      const hit = router.match(method === 'HEAD' ? 'GET' : method, url.pathname);
      if (hit) return await hit.handler({ req, url, params: hit.params, env: svc, state: {} });
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/webhooks/')) return json({ error: 'not_found', message: 'No such endpoint' }, 404);
      if (serveStatic && (method === 'GET' || method === 'HEAD')) {
        const page = PAGES.find(([re]) => re.test(url.pathname));
        const res = await serveStatic(page ? page[1] : url.pathname);
        if (res) return res;
      }
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
    } catch (e) {
      return errorResponse(e);
    }
  }

  return async function fetch(req: Request): Promise<Response> {
    const res = await handle(req);
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!headers.has(k)) headers.set(k, v);
    if (new URL(req.url).pathname.startsWith('/api/')) headers.set('cache-control', 'no-store');
    return new Response(req.method === 'HEAD' ? null : res.body, { status: res.status, headers });
  };
}

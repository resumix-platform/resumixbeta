// Cloudflare front door, kept free of Workers-only imports so it can be tested in Node.
// It checks the beta password, sends /api and /webhooks to the single Durable Object that owns
// the database, and serves the pages and files in public/ from Workers static assets.
import { PAGES, SECURITY_HEADERS } from './app.ts';
import { betaGate } from './lib/beta.ts';

const truthy = (v?: string) => v === '1' || v?.toLowerCase() === 'true';

export type EdgeDeps = {
  /** Fetches a file from public/ by path, e.g. "/app.html". */
  assets: (path: string) => Promise<Response>;
  /** Hands a request to the Durable Object that runs the app. */
  core: (req: Request) => Promise<Response>;
  vars: Record<string, string | undefined>;
};

function withHeaders(res: Response, extra: Record<string, string> = {}) {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...extra })) headers.set(k, v);
  return new Response(res.body, { status: res.status, headers });
}

export function edgeHandler({ assets, core, vars }: EdgeDeps) {
  return async function fetch(req: Request): Promise<Response> {
    if (truthy(vars.PRIVATE_BETA)) {
      if (!vars.BETA_PASSWORD) return withHeaders(new Response('Set the BETA_PASSWORD secret first.', { status: 503 }));
      const deny = await betaGate(req, vars.BETA_PASSWORD);
      if (deny) return withHeaders(deny);
    }
    const url = new URL(req.url);
    if (/^\/(api|webhooks)\//.test(url.pathname)) return core(req);
    if (req.method === 'GET' || req.method === 'HEAD') {
      const page = PAGES.find(([re]) => re.test(url.pathname));
      const path = page ? page[1] : url.pathname;
      if (!path.endsWith('/')) {
        const res = await assets(path);
        if (res.ok) return withHeaders(res, { 'cache-control': path.endsWith('.html') ? 'no-cache' : 'public, max-age=300' });
      }
    }
    return withHeaders(new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } }));
  };
}

/** Worker bindings (vars and secrets) as plain strings for loadConfig. */
export function stringVars(env: Record<string, unknown>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') out[k] = v;
  return out;
}

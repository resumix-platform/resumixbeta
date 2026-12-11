// Node entry point: loads .env, opens SQLite, serves public/ and runs the agent tick every minute.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.ts';
import { openSqlite } from './db/sqlite.ts';
import { createServices } from './services.ts';
import { createApp } from './app.ts';
import { AGENTS } from './agents/team.ts';
import { syncAgents, tick, TICK_MS } from './agents/runtime.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = join(root, 'public');

/** Minimal .env reader: KEY=value lines, # comments. Real environment variables win. */
function loadDotEnv(path: string) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    const v = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};

async function serveStatic(pathname: string): Promise<Response | null> {
  const safe = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  const file = join(publicDir, safe);
  if (!file.startsWith(publicDir)) return null;
  try {
    const s = await stat(file);
    if (!s.isFile()) return null;
    const body = await readFile(file);
    const type = TYPES[extname(file)] ?? 'application/octet-stream';
    return new Response(body, { headers: { 'content-type': type, 'cache-control': type.startsWith('text/html') ? 'no-cache' : 'public, max-age=300' } });
  } catch {
    return null;
  }
}

export function start() {
  loadDotEnv(join(root, '.env'));
  const cfg = loadConfig(process.env);
  const dataPath = process.env.DATABASE_PATH || join(root, 'data', 'resumix.db');
  if (dataPath !== ':memory:') mkdirSync(dirname(dataPath), { recursive: true });
  const db = openSqlite(dataPath);
  const svc = createServices(db, cfg);
  syncAgents(svc, AGENTS);
  const app = createApp(svc, serveStatic);

  let ticking = false;
  const loop = async () => {
    if (ticking) return; // one runner at a time
    ticking = true;
    try { await tick(svc, AGENTS); } catch (e) { console.error('[tick]', e); } finally { ticking = false; }
  };
  const timer = setInterval(loop, TICK_MS);
  setTimeout(loop, 2_000);

  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const proto = (req.headers['x-forwarded-proto'] as string) || 'http';
      const url = `${proto}://${req.headers.host ?? 'localhost'}${req.url}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
      if (!headers.has('x-real-ip') && req.socket.remoteAddress) headers.set('x-real-ip', req.socket.remoteAddress);
      const hasBody = !['GET', 'HEAD'].includes(req.method ?? 'GET');
      const request = new Request(url, { method: req.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined });
      const response = await app(request);
      const out: Record<string, string | string[]> = {};
      response.headers.forEach((v, k) => { out[k] = v; });
      const cookies = response.headers.getSetCookie?.() ?? [];
      if (cookies.length) out['set-cookie'] = cookies;
      res.writeHead(response.status, out);
      res.end(response.body ? Buffer.from(await response.arrayBuffer()) : undefined);
    } catch (e) {
      console.error('[server]', e);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"internal"}');
    }
  });
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || '0.0.0.0';
  server.listen(port, host, () => {
    console.log(`Resumix running at ${cfg.baseUrl} (port ${port})`);
    console.log(`  WhatsApp: ${svc.wa.dryRun ? 'dry run, nothing is sent' : 'LIVE sending'} | Payments: ${svc.payments.enabled ? 'Razorpay' : 'test mode'} | AI: ${svc.ai.name}`);
    if (!cfg.adminPhones.length) console.log('  No ADMIN_PHONES set, so nobody can open /admin yet.');
  });
  const stop = () => { clearInterval(timer); server.close(); db.close(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) start();

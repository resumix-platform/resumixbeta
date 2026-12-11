import { test } from 'node:test';
import assert from 'node:assert/strict';
import { edgeHandler } from '../src/edge.ts';

const basic = (u: string, p: string) => 'Basic ' + btoa(`${u}:${p}`);

function setup(vars: Record<string, string>) {
  const seen: string[] = [];
  const handler = edgeHandler({
    vars,
    assets: async (path) => (['/index.html', '/app.html', '/card.html', '/css/app.css'].includes(path) ? new Response(`file ${path}`) : new Response('nope', { status: 404 })),
    core: async (req) => { seen.push(new URL(req.url).pathname); return new Response('core'); },
  });
  return { handler, seen };
}

test('routes pages, files and the API', async () => {
  const { handler, seen } = setup({});
  assert.equal(await (await handler(new Request('https://x/'))).text(), 'file /index.html');
  assert.equal(await (await handler(new Request('https://x/c/abc123'))).text(), 'file /card.html');
  const css = await handler(new Request('https://x/css/app.css'));
  assert.equal(css.headers.get('x-frame-options'), 'DENY');
  assert.equal((await handler(new Request('https://x/nothing.html'))).status, 404);
  await handler(new Request('https://x/api/me'));
  await handler(new Request('https://x/webhooks/whatsapp', { method: 'POST' }));
  assert.deepEqual(seen, ['/api/me', '/webhooks/whatsapp']);
});

test('private beta needs the password everywhere except webhooks', async () => {
  const { handler, seen } = setup({ PRIVATE_BETA: 'true', BETA_PASSWORD: 's3cret' });
  const r = await handler(new Request('https://x/'));
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate') ?? '', /Basic/);
  assert.equal((await handler(new Request('https://x/', { headers: { authorization: basic('beta', 'wrong') } }))).status, 401);
  assert.equal((await handler(new Request('https://x/', { headers: { authorization: basic('beta', 's3cret') } }))).status, 200);
  assert.equal((await handler(new Request('https://x/api/me'))).status, 401);
  assert.equal((await handler(new Request('https://x/webhooks/whatsapp', { method: 'POST' }))).status, 200);
  assert.deepEqual(seen, ['/webhooks/whatsapp']);
});

test('private beta without a password set stays closed', async () => {
  const { handler } = setup({ PRIVATE_BETA: 'true' });
  assert.equal((await handler(new Request('https://x/'))).status, 503);
});

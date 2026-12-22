import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderAssets } from '../scripts/embed-assets.ts';
import { embeddedAsset } from '../src/embedded-assets.ts';

test('src/assets.gen.ts matches public/ (run npm run embed)', () => {
  const current = readFileSync(join(import.meta.dirname, '..', 'src', 'assets.gen.ts'), 'utf8');
  assert.equal(current, renderAssets());
});

test('embedded assets serve with content types and 404 for unknown paths', async () => {
  const html = embeddedAsset('/index.html');
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-type')!, /text\/html/);
  assert.match(embeddedAsset('/js/app.js').headers.get('content-type')!, /javascript/);
  assert.equal(embeddedAsset('/nope.js').status, 404);
  assert.equal(embeddedAsset('/constructor').status, 404);
});

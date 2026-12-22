// Serves the files embedded in assets.gen.ts with the right content type.
import { ASSET_FILES } from './assets.gen.ts';

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  json: 'application/json',
  svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8',
};

export function embeddedAsset(path: string): Response {
  const body = Object.hasOwn(ASSET_FILES, path) ? ASSET_FILES[path] : undefined;
  if (body === undefined) return new Response('Not found', { status: 404 });
  const ext = path.slice(path.lastIndexOf('.') + 1);
  return new Response(body, { headers: { 'content-type': TYPES[ext] ?? 'application/octet-stream' } });
}

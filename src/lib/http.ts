// HTTP helpers built on web-standard Request/Response so the app runs on Node and Cloudflare.

export class HttpError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message?: string, details?: unknown) {
    super(message ?? code);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (code: string, message?: string, details?: unknown) =>
  new HttpError(400, code, message, details);
export const unauthorized = (message = 'Sign in first') => new HttpError(401, 'unauthorized', message);
export const forbidden = (message = 'Not allowed') => new HttpError(403, 'forbidden', message);
export const notFound = (message = 'Not found') => new HttpError(404, 'not_found', message);
export const conflict = (code: string, message?: string, details?: unknown) =>
  new HttpError(409, code, message, details);
export const paymentRequired = (message: string, details?: unknown) =>
  new HttpError(402, 'insufficient_credits', message, details);
export const tooMany = (message = 'Too many requests, try again shortly') =>
  new HttpError(429, 'rate_limited', message);

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

export function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    return json({ error: err.code, message: err.message, details: err.details }, err.status);
  }
  console.error('[unhandled]', err);
  return json({ error: 'internal', message: 'Something went wrong' }, 500);
}

export async function readJson<T = any>(req: Request): Promise<T> {
  const text = await req.text();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw badRequest('invalid_json', 'Body must be JSON');
  }
}

/** Simple field validation. Throws 400 listing every missing or wrong field. */
export function requireFields<T extends Record<string, any>>(
  body: T,
  spec: Record<string, 'string' | 'number' | 'boolean' | 'array' | 'string?' | 'number?' | 'boolean?' | 'array?'>,
): T {
  const problems: string[] = [];
  for (const [key, kind] of Object.entries(spec)) {
    const optional = kind.endsWith('?');
    const base = kind.replace('?', '');
    const v = body?.[key];
    if (v === undefined || v === null || v === '') {
      if (!optional) problems.push(`${key} is required`);
      continue;
    }
    if (base === 'array' ? !Array.isArray(v) : typeof v !== base) problems.push(`${key} must be ${base}`);
  }
  if (problems.length) throw badRequest('invalid_input', problems.join('; '), problems);
  return body;
}

export function clientIp(req: Request): string {
  return (
    req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-forwarded-for')?.split(',')[0].trim() ||
    req.headers.get('x-real-ip') ||
    'local'
  );
}

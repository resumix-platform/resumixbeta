// Web Crypto helpers (work on Node 22 and Cloudflare Workers).

const enc = new TextEncoder();

export function randomId(prefix = ''): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return prefix + base32(bytes);
}

/** Short, URL-safe, unambiguous id for public card links. */
export function slugId(len = 10): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let s = '';
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return s;
}

export function otpCode(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return n.toString().padStart(6, '0');
}

function base32(bytes: Uint8Array): string {
  const a = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += a[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += a[(value << (5 - bits)) & 31];
  return out;
}

export function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

async function hmacKey(secret: string) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

export async function hmacHex(secret: string, data: string | Uint8Array): Promise<string> {
  const key = await hmacKey(secret);
  const bytes = typeof data === 'string' ? enc.encode(data) : data;
  return toHex(await crypto.subtle.sign('HMAC', key, bytes));
}

/** Constant-time string compare. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function b64url(s: string): string {
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(s: string): string {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return atob(s);
}

/** Signed session token: base64url(payload).hmac. Payload carries exp (epoch seconds). */
export async function signToken(secret: string, payload: Record<string, unknown>): Promise<string> {
  const body = b64url(unescape(encodeURIComponent(JSON.stringify(payload))));
  const sig = await hmacHex(secret, body);
  return `${body}.${sig}`;
}

export async function verifyToken<T = any>(secret: string, token: string): Promise<T | null> {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = await hmacHex(secret, body);
  if (!safeEqual(expected, sig)) return null;
  try {
    const payload = JSON.parse(decodeURIComponent(escape(unb64url(body))));
    if (typeof payload.exp === 'number' && payload.exp < Date.now() / 1000) return null;
    return payload as T;
  } catch {
    return null;
  }
}

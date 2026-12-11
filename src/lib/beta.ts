// Private beta gate: HTTP Basic auth with user "beta" and one shared password.
// WhatsApp and Razorpay webhooks stay open because they carry their own signatures.

async function sha(s: string) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}

/** Constant-time comparison of two strings (hashes first, so length doesn't leak). */
export async function safeEqual(a: string, b: string) {
  const [x, y] = await Promise.all([sha(a), sha(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Returns a 401 response when the request lacks the beta password, or null to let it through. */
export async function betaGate(req: Request, password: string): Promise<Response | null> {
  const path = new URL(req.url).pathname;
  if (path.startsWith('/webhooks/')) return null;
  const h = req.headers.get('authorization') ?? '';
  if (h.startsWith('Basic ')) {
    let decoded = '';
    try { decoded = atob(h.slice(6)); } catch { /* bad header */ }
    const i = decoded.indexOf(':');
    if (i > 0 && decoded.slice(0, i) === 'beta' && (await safeEqual(decoded.slice(i + 1), password))) return null;
  }
  return new Response('Resumix is in private beta.', {
    status: 401,
    headers: { 'www-authenticate': 'Basic realm="Resumix beta", charset="UTF-8"', 'content-type': 'text/plain', 'cache-control': 'no-store' },
  });
}

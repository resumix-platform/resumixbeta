// Small API client shared by every page. Cookies carry the session; the x-resumix header
// is the CSRF guard the server requires on every change.
export async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: { 'x-resumix': '1' }, credentials: 'same-origin' };
  if (opts.body instanceof Blob || opts.body instanceof ArrayBuffer) { init.body = opts.body; Object.assign(init.headers, opts.headers || {}); }
  else if (opts.body !== undefined) { init.body = JSON.stringify(opts.body); init.headers['content-type'] = 'application/json'; }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.message || 'Something went wrong'); e.status = res.status; e.data = data; throw e; }
  return data;
}
export const $ = (sel, el = document) => el.querySelector(sel);
export const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
export function esc(v) { return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
export function toast(msg, err = false) {
  const t = document.createElement('div'); t.className = 'toast' + (err ? ' err' : ''); t.textContent = msg; document.body.append(t);
  setTimeout(() => t.remove(), err ? 6000 : 3500);
}
export const rupees = (n) => '₹' + Number(n || 0).toLocaleString('en-IN');
export const paise = (p) => '₹' + (Number(p || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
export function when(ms) { return ms ? new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : ''; }
export function salary(j) { return j.salary_min ? `${rupees(j.salary_min)}–${rupees(j.salary_max)} a month` : 'Salary not given'; }
export function scoreClass(s) { return s >= 70 ? 'hi' : s >= 45 ? 'mid' : 'lo'; }
/** Ask before anything that costs credits. Resolves true when the person confirms. */
export function confirmBox(title, html, okLabel = 'Confirm') {
  return new Promise((resolve) => {
    const bg = document.createElement('div'); bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal" role="dialog" aria-modal="true"><h3>${esc(title)}</h3><div>${html}</div><div class="row" style="margin-top:16px;justify-content:flex-end"><button class="btn ghost" data-x>Cancel</button><button class="btn" data-ok>${esc(okLabel)}</button></div></div>`;
    document.body.append(bg);
    const done = (v) => { bg.remove(); resolve(v); };
    bg.querySelector('[data-x]').onclick = () => done(false);
    bg.querySelector('[data-ok]').onclick = () => done(true);
    bg.onclick = (e) => { if (e.target === bg) done(false); };
  });
}
export function quoteHtml(q) {
  return q.credits === 0
    ? `<p>This comes from your free monthly allowance. Nothing is charged.</p>`
    : `<p>This costs <b>${q.credits} credits</b>. Your balance goes from ${q.balance_before} to <b>${q.balance_after}</b>.</p>${q.enough ? '' : '<p class="badge bad">Not enough credits. Top up in Wallet first.</p>'}`;
}

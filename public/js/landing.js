import { api, esc, rupees } from './api.js';
const el = document.getElementById('packs');
api('/api/config').then((c) => {
  el.innerHTML = c.packs.map((p) => `<div class="panel pack"><div class="muted small">${esc(p.name)}</div><div class="stat">${rupees(p.pricePaise / 100)}</div><div>${p.credits.toLocaleString('en-IN')} credits</div></div>`).join('');
}).catch(() => { el.innerHTML = ''; });

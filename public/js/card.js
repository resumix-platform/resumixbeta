import { api, esc } from './api.js';
const id = location.pathname.split('/').filter(Boolean)[1];
const view = document.getElementById('view');
api('/api/cards/' + encodeURIComponent(id)).then(({ card: c }) => {
  document.title = `${c.name} · Resumix card`;
  view.innerHTML = `<div class="panel"><div class="row between"><h1>${esc(c.name)}</h1>${c.verification === 'verified' ? '<span class="badge ok">Verified</span>' : ''}</div>
  ${c.headline ? `<p><b>${esc(c.headline)}</b></p>` : ''}<p class="muted">${esc([c.area, c.city].filter(Boolean).join(', '))} · ${c.years_exp ?? 0} years experience${c.last_role ? ' · ' + esc(c.last_role) : ''}</p>
  <div>${c.skills.map((s) => `<span class="chip">${esc(s)}</span>`).join('')}</div>
  ${c.languages.length ? `<p class="small">Languages: ${c.languages.map(esc).join(', ')}</p>` : ''}
  ${c.response_badge ? `<p><span class="badge ok">${esc(c.response_badge)}</span></p>` : ''}
  <p class="muted small" style="margin-top:16px">Hiring? <a href="/app#/signin/employer">Sign in as an employer</a> to contact this candidate.</p></div>`;
}).catch((e) => { view.innerHTML = `<div class="panel empty">${esc(e.message)}</div>`; });

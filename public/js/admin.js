// Admin command centre: today's numbers, the AI agent team, approvals, people, money, WhatsApp and support.
import { api, $, $$, esc, toast, paise, when, confirmBox } from './api.js';

const view = $('#view');
const TABS = [['today', 'Today'], ['agents', 'Agents'], ['approvals', 'Approvals'], ['users', 'People'], ['orgs', 'Businesses'], ['jobs', 'Jobs'], ['money', 'Money'], ['whatsapp', 'WhatsApp'], ['support', 'Support'], ['alerts', 'Alerts']];
const bind = (sel, fn) => $$(sel, view).forEach((el) => el.addEventListener('click', (e) => { e.preventDefault(); busy(el, () => fn(el)); }));
const busy = async (btn, fn) => { btn.disabled = true; try { await fn(); } catch (e) { toast(e.message, true); } finally { btn.disabled = false; } };
const table = (head, rows) => `<div class="panel" style="overflow:auto"><table><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr>${rows.join('') || `<tr><td colspan="${head.length}" class="muted">Nothing here</td></tr>`}</table></div>`;
const lvl = (l) => `<span class="badge ${l === 'critical' ? 'bad' : l === 'warn' ? 'warn' : ''}">${esc(l)}</span>`;

async function route() {
  const tab = location.hash.slice(2) || 'today';
  $('#tabs').innerHTML = TABS.map(([k, t]) => `<a href="#/${k}" class="${k === tab ? 'on' : ''}">${t}</a>`).join('');
  try { await (PAGES[tab] || PAGES.today)(); } catch (e) {
    view.innerHTML = e.status === 401 || e.status === 403 ? `<div class="panel empty">This is for Resumix admins. <a href="/app#/signin">Sign in</a> with an admin number.</div>` : `<div class="panel empty">${esc(e.message)}</div>`;
  }
}

const PAGES = {
  async today() {
    const d = await api('/api/admin/overview');
    const k = d.kpis;
    const tiles = [[k.signups_today, 'Sign-ups today'], [k.applications_today, 'Applications today'], [k.interviews_today, 'Interviews today'], [k.live_jobs, 'Live jobs'], [k.hires_30d, 'Hires, 30 days'], [paise(k.revenue_today_paise), 'Revenue today'], [paise(k.wa_spend_today_paise), 'WhatsApp spend today'], [paise(k.ai_spend_today_paise), 'AI spend today'], [k.approvals_pending, 'Approvals waiting'], [k.tickets_open, 'Escalated tickets'], [k.candidates, 'Job seekers'], [k.employers, 'Employers']];
    const f = d.funnel;
    view.innerHTML = `<div class="notice">WhatsApp: <b>${d.modes.whatsapp_dry_run ? 'dry run, nothing is sent' : 'LIVE'}</b> · Payments: <b>${d.modes.payments_test_mode ? 'test mode' : 'Razorpay live'}</b> · AI: <b>${esc(d.modes.ai_provider)}</b> <button class="btn small ghost" id="tick" style="margin-left:8px">Run agents now</button></div>
    <div class="grid g4">${tiles.map(([v, l]) => `<div class="panel"><div class="stat">${esc(v)}</div><div>${l}</div></div>`).join('')}</div>
    <div class="grid g2"><div class="panel"><h3>Funnel, last 30 days</h3>${[['Applied', f.applied], ['Shortlisted', f.shortlisted], ['Booked', f.booked], ['Interviewed', f.interviewed], ['Hired', f.hired]].map(([l, v]) => `<div class="row between"><span>${l}</span><b>${v}</b></div><div style="background:#eef2f8;border-radius:6px;height:8px;margin:4px 0 10px"><div style="background:var(--green);height:8px;border-radius:6px;width:${f.applied ? Math.round((v / f.applied) * 100) : 0}%"></div></div>`).join('')}</div>
    <div class="panel"><h3>Interviews today</h3>${d.interviews.length ? d.interviews.map((i) => `<div class="row between small" style="padding:4px 0"><span>${when(i.starts_at)} · ${esc(i.title)}</span><span class="muted">${esc(i.org)}</span></div>`).join('') : '<p class="muted">None today.</p>'}</div></div>
    <div class="panel"><h3>Morning brief ${d.brief ? `<span class="muted small">${esc(d.brief.day)}</span>` : ''}</h3><pre style="white-space:pre-wrap;font-family:inherit">${esc(d.brief?.body || 'The Chief of Staff agent writes this every morning at 8 AM.')}</pre></div>
    ${d.alerts.length ? `<div class="panel"><h3>Open alerts</h3>${d.alerts.map((a) => `<div class="small" style="padding:4px 0">${lvl(a.level)} ${esc(a.source)}: ${esc(a.message)}</div>`).join('')}</div>` : ''}`;
    $('#tick').onclick = (e) => busy(e.target, async () => { const r = await api('/api/admin/tick', { method: 'POST' }); toast(`Ran ${r.ran} agent tasks, sent ${r.sent} messages`); PAGES.today(); });
  },

  async agents() {
    const { agents, runs } = await api('/api/admin/agents');
    view.innerHTML = `<p class="muted">Each agent has a daily limit on actions and AI spend. At the limit it stops and alerts you. Agents cannot create agents or change these settings; only admins can.</p>
    ${table(['Agent', 'Team', 'Status', 'Today', 'Queue', 'Daily limits', ''], agents.map((a) => `<tr><td><b>${esc(a.title)}</b><div class="small muted">${esc(a.description)}</div></td><td class="small">${esc(a.department)}<div class="muted">${esc(a.director)}</div></td>
      <td><span class="badge ${!a.enabled ? 'warn' : a.status === 'budget_stopped' ? 'bad' : 'ok'}">${a.enabled ? esc(a.status) : 'paused'}</span></td><td class="small">${a.actions_today} actions<br>${paise(a.cost_today)}</td>
      <td class="small">${a.queued} waiting${a.stuck ? `<br><span style="color:var(--bad)">${a.stuck} need a person</span>` : ''}</td>
      <td><input type="number" min="0" value="${a.daily_action_budget}" data-act="${a.name}" style="width:90px"> actions<br><input type="number" min="0" value="${a.daily_paise_budget / 100}" data-inr="${a.name}" style="width:90px;margin-top:4px"> ₹</td>
      <td><div class="row"><button class="btn small ghost" data-save="${a.name}">Save</button><button class="btn small ${a.enabled ? 'ghost' : ''}" data-toggle="${a.name}" data-on="${a.enabled ? 0 : 1}">${a.enabled ? 'Pause' : 'Resume'}</button><button class="btn small ghost" data-run="${a.name}">Run</button></div></td></tr>`))}
    <h3>Recent runs</h3>${table(['When', 'Agent', 'Result', 'Note'], runs.map((r) => `<tr><td class="small">${when(r.started_at)}</td><td>${esc(r.agent)}</td><td>${esc(r.status)}</td><td class="small">${esc(r.summary || r.error || '')}</td></tr>`))}`;
    bind('[data-save]', async (el) => { const n = el.dataset.save; await api('/api/admin/agents/' + n, { method: 'POST', body: { daily_action_budget: Number($(`[data-act="${n}"]`).value), daily_paise_budget: Math.round(Number($(`[data-inr="${n}"]`).value) * 100) } }); toast('Saved'); });
    bind('[data-toggle]', async (el) => { await api('/api/admin/agents/' + el.dataset.toggle, { method: 'POST', body: { enabled: el.dataset.on === '1' } }); PAGES.agents(); });
    bind('[data-run]', async (el) => { const r = await api(`/api/admin/agents/${el.dataset.run}/run`, { method: 'POST' }); toast(`Ran ${r.ran} tasks`); PAGES.agents(); });
  },

  async approvals() {
    const status = new URLSearchParams(location.search).get('s') || 'pending';
    const { approvals } = await api('/api/admin/approvals?status=' + status);
    view.innerHTML = `<p class="muted">Agents never do these on their own: business verification, held jobs, outreach to many people, large refunds and tasks that failed twice.</p>` +
      (approvals.length ? approvals.map((a) => `<div class="panel"><div class="row between"><h3>${esc(a.title)}</h3><span class="badge">${esc(a.kind.replace(/_/g, ' '))}</span></div><p>${esc(a.reason)}</p>
      <details class="small"><summary>Details</summary><pre style="white-space:pre-wrap">${esc(JSON.stringify(a.payload, null, 2))}</pre></details>
      <p class="small muted">From ${esc(a.requested_by)} · ${when(a.created_at)}</p><input placeholder="Note (optional, shown to the employer for rejections)" data-note="${a.id}"><div class="row" style="margin-top:8px"><button class="btn small" data-yes="${a.id}">Approve</button><button class="btn small danger" data-no="${a.id}">Reject</button></div></div>`).join('') : '<div class="panel empty">Nothing waiting for you.</div>');
    const decide = async (id, approve) => {
      const a = approvals.find((x) => x.id === id);
      if (approve && a.kind === 'outreach_send' && !(await confirmBox('Send these WhatsApp messages?', `<p>${esc(a.reason)}</p><p>This sends real messages when WhatsApp sending is on, and they cost money.</p>`, 'Send'))) return;
      await api('/api/admin/approvals/' + id, { method: 'POST', body: { approve, note: $(`[data-note="${id}"]`).value || undefined } }); toast(approve ? 'Approved' : 'Rejected'); PAGES.approvals();
    };
    bind('[data-yes]', (el) => decide(el.dataset.yes, true));
    bind('[data-no]', (el) => decide(el.dataset.no, false));
  },

  async users() {
    view.innerHTML = `<form id="s" class="row" style="margin-bottom:12px"><input id="q" placeholder="Phone or name" style="max-width:260px"><button class="btn small">Search</button></form><div id="list"></div>`;
    const load = async () => {
      const { users } = await api('/api/admin/users?q=' + encodeURIComponent($('#q').value));
      $('#list').innerHTML = table(['Name', 'Phone', 'Type', 'Status', 'Joined', ''], users.map((u) => `<tr><td>${esc(u.name || '')}${u.is_admin ? ' <span class="badge">admin</span>' : ''}</td><td>${esc(u.phone || '')}</td><td>${esc(u.type)}</td><td>${esc(u.status)}</td><td class="small">${when(u.created_at)}</td><td>${u.status === 'active' ? `<button class="btn small ghost" data-ban="${u.id}">Ban</button>` : u.status === 'banned' ? `<button class="btn small ghost" data-unban="${u.id}">Unban</button>` : ''}</td></tr>`));
      $$('[data-ban],[data-unban]', view).forEach((el) => el.addEventListener('click', () => busy(el, async () => {
        const ban = !!el.dataset.ban;
        if (ban && !(await confirmBox('Ban this account?', '<p>They are signed out and cannot sign in again until unbanned.</p>', 'Ban'))) return;
        await api(`/api/admin/users/${el.dataset.ban || el.dataset.unban}/status`, { method: 'POST', body: { status: ban ? 'banned' : 'active' } }); load();
      })));
    };
    $('#s').onsubmit = (e) => { e.preventDefault(); load(); };
    await load();
  },

  async orgs() {
    const { orgs } = await api('/api/admin/orgs');
    view.innerHTML = table(['Business', 'Owner phone', 'GSTIN', 'Verification', 'Jobs', 'Credits', ''], orgs.map((o) => `<tr><td><b>${esc(o.name)}</b><div class="small muted">${esc(o.city || '')}</div></td><td>${esc(o.phone)}</td><td class="small">${esc(o.gstin || o.registration_note || '')}</td><td><span class="badge ${o.verification === 'verified' ? 'ok' : 'warn'}">${esc(o.verification)}</span></td><td>${o.jobs}</td><td>${o.balance}</td><td><button class="btn small ghost" data-bonus="${o.id}">Give bonus</button> <a class="btn small ghost" href="#/money?w=${o.id}">Wallet</a></td></tr>`));
    bind('[data-bonus]', async (el) => {
      const credits = Number(prompt('Bonus credits (1 to 500)?', '100'));
      if (!credits) return;
      const reason = prompt('Reason?', 'Launch offer') || 'bonus';
      await api(`/api/admin/wallets/${el.dataset.bonus}/bonus`, { method: 'POST', body: { credits, reason } }); toast('Bonus added'); PAGES.orgs();
    });
  },

  async jobs() {
    const { jobs } = await api('/api/admin/jobs');
    view.innerHTML = table(['Job', 'Business', 'Salary', 'Status', 'Applicants', ''], jobs.map((j) => `<tr><td><b>${esc(j.title)}</b><div class="small muted">${esc(j.city)}${j.review_note ? ' · ' + esc(j.review_note) : ''}</div></td><td>${esc(j.org)}</td><td class="small">₹${j.salary_min}–${j.salary_max}</td><td><span class="badge">${esc(j.status)}</span></td><td>${j.applicants}</td><td>${j.status === 'live' ? `<button class="btn small ghost" data-st="paused" data-j="${j.id}">Pause</button> <button class="btn small danger" data-st="closed" data-j="${j.id}">Take down</button>` : ''}</td></tr>`));
    bind('[data-st]', async (el) => { if (el.dataset.st === 'closed' && !(await confirmBox('Take this job down?', '<p>Candidates can no longer see or apply to it.</p>', 'Take down'))) return; await api(`/api/admin/jobs/${el.dataset.j}/status`, { method: 'POST', body: { status: el.dataset.st } }); PAGES.jobs(); });
  },

  async money() {
    const walletId = new URLSearchParams(location.hash.split('?')[1] || '').get('w');
    const [{ payments }, { mismatches }] = await Promise.all([api('/api/admin/payments'), api('/api/admin/reconcile')]);
    let walletHtml = '';
    if (walletId) {
      const w = await api('/api/admin/wallets/' + walletId);
      walletHtml = `<h3>Wallet: ${w.balance.total} credits</h3>${table(['When', 'Action', 'Credits', 'Status', ''], w.reservations.map((r) => `<tr><td class="small">${when(r.created_at)}</td><td>${esc(r.action)}</td><td>${r.credits}</td><td>${esc(r.status)}</td><td>${r.status !== 'released' && r.credits > 0 ? `<button class="btn small ghost" data-refund="${r.id}">Refund</button>` : ''}</td></tr>`))}
      ${table(['When', 'Change', 'Reason'], w.history.map((h) => `<tr><td class="small">${when(h.created_at)}</td><td>${h.amount > 0 ? '+' : ''}${h.amount} ${esc(h.bucket || '')}</td><td class="small">${esc(h.reason)}</td></tr>`))}`;
    }
    view.innerHTML = `<div class="panel"><h3>Ledger check</h3>${mismatches.length ? `<p style="color:var(--bad)"><b>${mismatches.length} wallets do not add up.</b> The reconciler agent has raised an alert.</p>` : '<p><span class="badge ok">OK</span> Every wallet\'s ledger matches its credits.</p>'}</div>
    ${walletHtml}<h3>Payments</h3>${table(['When', 'Business', 'Pack', 'Amount', 'Status', ''], payments.map((p) => `<tr><td class="small">${when(p.created_at)}</td><td>${esc(p.org || '')}</td><td>${esc(p.pack)}</td><td>${paise(p.amount_paise)}</td><td>${esc(p.status)}</td><td>${p.status === 'created' && String(p.gateway_order_id).startsWith('test_order_') ? `<button class="btn small ghost" data-paid="${esc(p.gateway_order_id)}">Mark test order paid</button>` : ''}</td></tr>`))}`;
    bind('[data-paid]', async (el) => { await api(`/api/admin/payments/${el.dataset.paid}/mark-paid`, { method: 'POST' }); toast('Credits added'); PAGES.money(); });
    bind('[data-refund]', async (el) => { if (!(await confirmBox('Refund these credits?', '<p>Refunds over 500 credits go to Approvals first.</p>', 'Refund'))) return; const r = await api(`/api/admin/reservations/${el.dataset.refund}/refund`, { method: 'POST', body: {} }); toast(r.queued_for_approval ? 'Sent to Approvals' : 'Refunded'); PAGES.money(); });
  },

  async whatsapp() {
    const { messages } = await api('/api/admin/messages');
    view.innerHTML = `<div class="grid g2"><div class="panel"><h3>Try the WhatsApp bot</h3><p class="muted small">Runs the real bot as if this number messaged Resumix. Works only while sending is off, so nothing reaches a real phone.</p>
    <div class="row"><input id="ph" value="919000000001" style="max-width:180px" aria-label="Phone"><button class="btn small ghost" id="reset">New number</button></div>
    <div class="chat" id="chat" style="margin-top:10px"></div><form id="f" class="row" style="margin-top:8px"><input id="t" placeholder="Type a message (try Hi)" style="flex:1"><button class="btn small">Send</button></form>
    <details style="margin-top:8px"><summary class="small">Send a resume as text</summary><textarea id="rt" placeholder="Paste resume text"></textarea><button class="btn small ghost" id="rs">Send as file</button></details></div>
    <div class="panel"><div class="row between"><h3>Outbox and inbox</h3><button class="btn small ghost" id="disp">Dispatch due</button></div><div style="max-height:520px;overflow:auto">${messages.map((m) => `<div style="border-bottom:1px solid var(--line);padding:6px 0" class="small"><span class="badge ${m.direction === 'in' ? '' : m.status === 'failed' ? 'bad' : 'ok'}">${m.direction === 'in' ? 'in' : esc(m.status)}</span> <b>+${esc(m.phone)}</b> ${m.template ? `<span class="chip">${esc(m.template)}</span>` : ''} <span class="muted">${when(m.created_at)}${m.cost_paise ? ' · ' + paise(m.cost_paise) : ''}</span><div style="white-space:pre-wrap">${esc(m.body || '')}</div>${m.error ? `<div style="color:var(--bad)">${esc(m.error)}</div>` : ''}</div>`).join('') || '<p class="muted">No messages yet.</p>'}</div></div></div>`;
    const chat = $('#chat');
    const add = (text, dir) => { const b = document.createElement('div'); b.className = 'bubble ' + dir; b.textContent = text; chat.append(b); chat.scrollTop = chat.scrollHeight; };
    const send = async (body) => { const r = await api('/api/admin/simulate', { method: 'POST', body: { phone: $('#ph').value, ...body } }); r.replies.forEach((x) => add(x, 'in')); };
    $('#f').onsubmit = (e) => { e.preventDefault(); const t = $('#t').value.trim(); if (!t) return; add(t, 'out'); $('#t').value = ''; busy(e.submitter, () => send({ text: t })); };
    $('#rs').onclick = (e) => { e.preventDefault(); add('📄 resume', 'out'); busy(e.target, () => send({ text: '', file_text: $('#rt').value })); };
    $('#reset').onclick = (e) => { e.preventDefault(); $('#ph').value = '9190000' + String(Math.floor(Math.random() * 1e5)).padStart(5, '0'); chat.innerHTML = ''; };
    $('#disp').onclick = (e) => busy(e.target, async () => { const r = await api('/api/admin/messages/dispatch', { method: 'POST' }); toast(`Dispatched ${r.sent}`); PAGES.whatsapp(); });
  },

  async support() {
    const { tickets } = await api('/api/admin/support');
    view.innerHTML = tickets.length ? tickets.map((t) => `<div class="panel"><div class="row between"><span><span class="badge ${t.status === 'escalated' ? 'bad' : ''}">${esc(t.status)}</span> ${esc(t.intent || '')} · ${esc(t.channel)} · ${when(t.created_at)}</span><span class="muted small">${esc(t.phone || '')}</span></div><p>${esc(t.body)}</p>${t.answer ? `<p class="small"><b>Answer:</b> ${esc(t.answer)}</p>` : ''}
      ${t.status !== 'closed' ? `<textarea data-ans="${t.id}" placeholder="Your reply"></textarea><div class="row" style="margin-top:6px"><button class="btn small" data-reply="${t.id}">Reply</button><button class="btn small ghost" data-close="${t.id}">Reply and close</button></div>` : ''}</div>`).join('') : '<div class="panel empty">No support tickets.</div>';
    const answer = async (id, close) => { const a = $(`[data-ans="${id}"]`).value.trim(); if (!a) throw new Error('Write a reply first'); await api('/api/admin/support/' + id, { method: 'POST', body: { answer: a, close } }); toast('Sent'); PAGES.support(); };
    bind('[data-reply]', (el) => answer(el.dataset.reply, false));
    bind('[data-close]', (el) => answer(el.dataset.close, true));
  },

  async alerts() {
    const { alerts } = await api('/api/admin/alerts');
    view.innerHTML = table(['When', 'Level', 'From', 'Message', ''], alerts.map((a) => `<tr><td class="small">${when(a.created_at)}</td><td>${lvl(a.level)}</td><td>${esc(a.source)}</td><td>${esc(a.message)}</td><td>${a.ack_at ? '<span class="muted small">seen</span>' : `<button class="btn small ghost" data-ack="${a.id}">Mark seen</button>`}</td></tr>`));
    bind('[data-ack]', async (el) => { await api(`/api/admin/alerts/${el.dataset.ack}/ack`, { method: 'POST' }); PAGES.alerts(); });
  },
};

window.addEventListener('hashchange', route);
route();

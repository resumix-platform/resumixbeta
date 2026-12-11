// Resumix web app: job seeker and employer screens in one page, routed by the URL hash.
import { api, $, $$, esc, toast, rupees, paise, when, salary, scoreClass, confirmBox, quoteHtml } from './api.js';

const view = $('#view');
const nav = $('#nav');
let me = null;
let cfg = null;

const STATUS = { applied: 'Applied', shortlisted: 'Shortlisted', invited: 'Invited to book', booked: 'Interview booked', interviewed: 'Interviewed', hired: 'Hired', not_selected: 'Not selected', rejected: 'Not taken forward', withdrawn: 'Withdrawn' };
const statusBadge = (s) => `<span class="badge ${s === 'hired' ? 'ok' : ['rejected', 'not_selected', 'withdrawn'].includes(s) ? 'bad' : ''}">${esc(STATUS[s] || s)}</span>`;

async function boot() {
  [cfg, { account: me }] = await Promise.all([api('/api/config'), api('/api/me')]);
  window.addEventListener('hashchange', route);
  route();
}

function setNav() {
  const links = !me ? [['#/signin', 'Sign in']]
    : me.type === 'candidate'
      ? [['#/jobs', 'Jobs'], ['#/applications', 'My applications'], ['#/card', 'My card'], ['#/practice', 'Practice'], ['#/help', 'Help']]
      : [['#/dashboard', 'Jobs'], ['#/post', 'Post a job'], ['#/interviews', 'Interviews'], ['#/wallet', 'Wallet'], ['#/business', 'Business'], ['#/help', 'Help']];
  if (me?.is_admin) links.push(['/admin', 'Admin']);
  const here = location.hash.split('/').slice(0, 2).join('/');
  nav.innerHTML = links.map(([h, t]) => `<a href="${h}" class="${h === here ? 'on' : ''}">${t}</a>`).join('') + (me ? '<button id="out">Sign out</button>' : '');
  const out = $('#out');
  if (out) out.onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); me = null; location.hash = '#/signin'; };
}

async function route() {
  const [, page = '', a, b] = location.hash.split('/');
  if (!me && page !== 'signin') { location.hash = '#/signin'; return; }
  setNav();
  window.scrollTo(0, 0);
  try {
    if (page === 'signin') return signin(a);
    if (page === 'help') return help();
    if (me.type === 'candidate') {
      const pages = { jobs: jobs, job: () => job(a), card: card, applications: applications, book: () => book(a), ai: () => aiInterview(a), practice: practice, account: account };
      return (pages[page] || jobs)();
    }
    const pages = { dashboard: dashboard, post: postJob, applicants: () => applicantsView(a), slots: () => slotsView(a), interviews: interviews, wallet: wallet, business: business, account: account };
    return (pages[page] || dashboard)();
  } catch (e) {
    view.innerHTML = `<div class="panel empty">${esc(e.message)}</div>`;
  }
}

function bind(sel, fn, ev = 'click') { $$(sel, view).forEach((el) => el.addEventListener(ev, (e) => { e.preventDefault(); fn(el, e); })); }
const busy = async (btn, fn) => { btn.disabled = true; try { await fn(); } catch (e) { toast(e.message, true); } finally { btn.disabled = false; } };

// ---------- Sign in ----------
function signin(kind) {
  if (me) { location.hash = me.type === 'candidate' ? '#/jobs' : '#/dashboard'; return; }
  const type = kind === 'employer' ? 'employer' : 'candidate';
  view.innerHTML = `<div class="panel" style="max-width:440px;margin:30px auto">
    <h2>Sign in to Resumix</h2>
    <div class="tabs"><a href="#/signin" class="${type === 'candidate' ? 'on' : ''}">I'm looking for a job</a><a href="#/signin/employer" class="${type === 'employer' ? 'on' : ''}">I'm hiring</a></div>
    <form id="f1"><label for="phone">WhatsApp number</label><input id="phone" inputmode="tel" autocomplete="tel" placeholder="98765 43210" required>
    ${type === 'employer' ? '<label for="nm">Your name</label><input id="nm" autocomplete="name">' : ''}
    <p class="muted small">We send a 6-digit code to this number on WhatsApp.</p><button class="btn">Send code</button></form>
    <form id="f2" hidden><label for="code">Code from WhatsApp</label><input id="code" inputmode="numeric" maxlength="6" autocomplete="one-time-code" required><p id="dev" class="notice" hidden></p><button class="btn">Sign in</button></form></div>`;
  let phone = '';
  $('#f1').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => {
    phone = $('#phone').value;
    const r = await api('/api/auth/otp', { method: 'POST', body: { phone } });
    $('#f1').hidden = true; $('#f2').hidden = false;
    if (r.dev_code) { $('#dev').hidden = false; $('#dev').textContent = `WhatsApp sending is off on this server, so here is the code: ${r.dev_code}`; }
    else toast(`Code sent to ${r.sent_to}`);
    $('#code').focus();
  }); };
  $('#f2').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => {
    const r = await api('/api/auth/verify', { method: 'POST', body: { phone, code: $('#code').value.trim(), type, name: $('#nm')?.value || undefined } });
    me = r.account;
    location.hash = me.type === 'candidate' ? '#/card' : (me.org ? '#/dashboard' : '#/business');
  }); };
}

// ---------- Job seeker ----------
async function jobs() {
  const city = sessionStorage.city || me.city || '';
  view.innerHTML = `<div class="row between"><h2>Jobs near you</h2><form id="s" class="row"><input id="city" placeholder="City" value="${esc(city)}" style="width:160px"><input id="q" placeholder="Job or skill" style="width:180px"><button class="btn small">Search</button></form></div><div id="list"></div>`;
  const load = async () => {
    const qs = new URLSearchParams({ city: $('#city').value, q: $('#q').value });
    sessionStorage.city = $('#city').value;
    const { jobs } = await api('/api/jobs?' + qs);
    $('#list').innerHTML = jobs.length ? jobs.map((j) => `<div class="panel"><div class="row between"><div><h3><a href="#/job/${j.id}">${esc(j.title)}</a></h3><div class="muted">${esc(j.org_name || '')} · ${esc(j.area ? j.area + ', ' : '')}${esc(j.city)}</div></div><div style="text-align:right"><b>${salary(j)}</b>${j.org_verified ? '<div><span class="badge ok">Verified employer</span></div>' : ''}</div></div><div>${j.skills.map((s) => `<span class="chip">${esc(s)}</span>`).join('')}</div></div>`).join('') : '<div class="panel empty">No jobs found here yet. Try another city, or turn on job alerts in My card.</div>';
  };
  $('#s').onsubmit = (e) => { e.preventDefault(); load(); };
  await load();
}

async function job(id) {
  const { job: j } = await api('/api/jobs/' + id);
  view.innerHTML = `<div class="panel"><a href="#/jobs" class="small">← All jobs</a><h2 style="margin-top:8px">${esc(j.title)}</h2>
  <div class="muted">${esc(j.org_name)} ${j.org_verified ? '<span class="badge ok">Verified</span>' : ''} · ${esc(j.city)}</div>
  <p><b>${salary(j)}</b> · ${j.min_years ? j.min_years + '+ years' : 'Freshers welcome'}</p>
  <div>${j.skills.map((s) => `<span class="chip">${esc(s)}</span>`).join('')}</div>
  <p style="white-space:pre-wrap">${esc(j.description)}</p>
  <button class="btn" id="apply">Apply with my Resumix card</button>
  <p class="muted small">Resumix never asks you to pay to apply. If an employer asks for money, tell us in Help.</p></div>`;
  $('#apply').onclick = (e) => busy(e.target, async () => {
    const r = await api(`/api/jobs/${id}/apply`, { method: 'POST' });
    toast(r.already ? 'You already applied to this job' : 'Applied. The employer can see your card now.');
    location.hash = '#/applications';
  });
}

async function card() {
  const { card: c } = await api('/api/candidate/card');
  view.innerHTML = `<div class="grid g2"><div class="panel"><h2>My Resumix card</h2>
  <form id="f"><label>Full name</label><input name="name" value="${esc(c.name)}">
  <label>Headline</label><input name="headline" value="${esc(c.headline)}" placeholder="Accountant with GST experience">
  <div class="grid g2"><div><label>City</label><input name="city" value="${esc(c.city)}"></div><div><label>Area</label><input name="area" value="${esc(c.area)}"></div></div>
  <label>Skills (comma separated)</label><input name="skills" value="${esc(c.skills.join(', '))}">
  <div class="grid g2"><div><label>Years of experience</label><input name="years_exp" type="number" min="0" value="${c.years_exp ?? ''}"></div><div><label>Expected salary a month (₹)</label><input name="expected_salary" type="number" min="0" value="${c.expected_salary ?? ''}"></div></div>
  <label>Last job</label><input name="last_role" value="${esc(c.last_role)}"><label>Education</label><input name="education" value="${esc(c.education)}">
  <label>Languages (comma separated)</label><input name="languages" value="${esc(c.languages.join(', '))}">
  <label>About you</label><textarea name="about">${esc(c.about)}</textarea>
  <label class="row"><input type="checkbox" name="show_card" style="width:auto" ${c.consents.show_card ? 'checked' : ''}> Let employers find my card (your number stays hidden until they unlock it)</label>
  <label class="row"><input type="checkbox" name="job_alerts" style="width:auto" ${c.consents.marketing ? 'checked' : ''}> Send me new jobs on WhatsApp</label>
  <button class="btn" style="margin-top:12px">Save card</button></form></div>
  <div><div class="panel"><h3>Resume</h3><p class="muted">${c.resume_uploaded ? 'Resume uploaded. Upload again to replace it.' : 'Upload a PDF or Word file. We fill your card from it.'}</p><input type="file" id="file" accept=".pdf,.docx,.txt"><button class="btn ghost" id="up" style="margin-top:10px">Upload</button></div>
  <div class="panel"><h3>Share your card</h3><p class="muted small">Your public card shows your first name, skills and experience. Never your number or salary.</p><input readonly value="${esc(c.public_url)}"><a class="btn ghost small" style="margin-top:8px" href="/c/${c.id}" target="_blank" rel="noopener">Open card</a></div>
  <div class="panel"><a href="#/account">Download or delete my data</a></div></div></div>`;
  $('#f').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => {
    const fd = Object.fromEntries(new FormData(e.target));
    const body = { ...fd, skills: fd.skills.split(',').map((s) => s.trim()).filter(Boolean), languages: fd.languages.split(',').map((s) => s.trim()).filter(Boolean), show_card: !!fd.show_card, job_alerts: !!fd.job_alerts };
    await api('/api/candidate/card', { method: 'PUT', body });
    toast('Card saved');
  }); };
  $('#up').onclick = (e) => busy(e.target, async () => {
    const f = $('#file').files[0];
    if (!f) throw new Error('Choose a file first');
    if (f.size > 5 * 1024 * 1024) throw new Error('Files up to 5 MB, please');
    await api('/api/candidate/resume', { method: 'POST', body: f, headers: { 'x-filename': f.name, 'content-type': f.type || 'application/octet-stream' } });
    toast('Resume read. Check your card details.');
    card();
  });
}

async function applications() {
  const { applications: list } = await api('/api/candidate/applications');
  view.innerHTML = `<h2>My applications</h2>` + (list.length ? list.map((a) => `<div class="panel"><div class="row between"><div><h3>${esc(a.title)}</h3><div class="muted">${esc(a.org_name)} · ${esc(a.city)}</div></div>${statusBadge(a.status)}</div>
    ${a.interview_at ? `<p>Interview: <b>${when(a.interview_at)}</b> (${esc(a.interview_status)})</p>` : ''}
    <div class="row">${['shortlisted', 'invited'].includes(a.status) && !a.interview_id ? `<a class="btn small" href="#/book/${a.id}">Book interview</a>` : ''}
    ${a.ai_interview_id && a.ai_interview_status === 'invited' ? `<a class="btn small" href="#/ai/${a.ai_interview_id}">Answer AI interview</a>` : ''}
    ${['applied', 'shortlisted', 'invited'].includes(a.status) ? `<button class="btn ghost small" data-w="${a.id}">Withdraw</button>` : ''}</div></div>`).join('') : '<div class="panel empty">No applications yet. <a href="#/jobs">Find a job</a>.</div>');
  bind('[data-w]', (el) => busy(el, async () => { if (!(await confirmBox('Withdraw application?', '<p>The employer will no longer see it.</p>', 'Withdraw'))) return; await api(`/api/candidate/applications/${el.dataset.w}/withdraw`, { method: 'POST' }); applications(); }));
}

async function book(appId) {
  const { slots } = await api(`/api/candidate/applications/${appId}/slots`);
  view.innerHTML = `<div class="panel"><h2>Book your interview</h2>${slots.length ? '<p>Pick a time that suits you. We remind you before it starts.</p>' + slots.map((s) => `<div class="row between" style="padding:8px 0;border-bottom:1px solid var(--line)"><b>${esc(s.label)}</b><button class="btn small" data-s="${s.id}">Book</button></div>`).join('') : '<p class="empty">The employer has not opened slots yet. We will message you on WhatsApp when they do.</p>'}</div>`;
  bind('[data-s]', (el) => busy(el, async () => { await api(`/api/candidate/applications/${appId}/book`, { method: 'POST', body: { slot_id: el.dataset.s } }); toast('Booked. See you there.'); location.hash = '#/applications'; }));
}

async function aiInterview(id) {
  const iv = await api('/api/ai-interviews/' + id);
  if (iv.status !== 'invited' && iv.status !== 'started') {
    view.innerHTML = `<div class="panel"><h2>Interview submitted</h2>${iv.score != null ? `<p>Practice score: <b>${iv.score}/100</b></p><p>${esc(iv.summary)}</p>` : '<p>The employer will see your answers. We will tell you what happens next.</p>'}</div>`;
    return;
  }
  view.innerHTML = `<div class="panel"><h2>${iv.practice ? 'Practice' : 'AI'} interview: ${esc(iv.role)}</h2><p class="notice">These questions are asked by an AI, not a person. Answer in your own words. There is no time limit.</p>
  <form id="f">${iv.questions.map((q, i) => `<label>${i + 1}. ${esc(q)}</label><textarea name="a${i}" required></textarea>`).join('')}<button class="btn" style="margin-top:12px">Submit answers</button></form></div>`;
  $('#f').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => {
    const answers = iv.questions.map((_, i) => e.target['a' + i].value);
    const r = await api(`/api/ai-interviews/${id}/submit`, { method: 'POST', body: { answers } });
    view.innerHTML = `<div class="panel"><h2>Thank you</h2>${r.score != null ? `<p>Practice score: <b>${r.score}/100</b></p><p>${esc(r.summary)}</p><a class="btn" href="#/practice">Practice again</a>` : '<p>Your answers are with the employer.</p>'}</div>`;
  }); };
}

async function practice() {
  view.innerHTML = `<div class="panel" style="max-width:560px"><h2>Practice an interview</h2><p>Free. Get five questions for the job you want and a score with tips. Up to 5 a day.</p><form id="f"><label>Job you are preparing for</label><input name="role" placeholder="Billing executive" required><button class="btn" style="margin-top:12px">Start</button></form></div>`;
  $('#f').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { const r = await api('/api/candidate/practice', { method: 'POST', body: { role: e.target.role.value } }); location.hash = '#/ai/' + r.id; }); };
}

// ---------- Employer ----------
async function needOrg() {
  const { org } = await api('/api/employer/org');
  if (!org) { location.hash = '#/business'; throw new Error('Add your business first'); }
  return org;
}

async function dashboard() {
  const org = await needOrg();
  const [{ jobs }, w] = await Promise.all([api('/api/employer/jobs'), api('/api/employer/wallet')]);
  const verify = org.verification !== 'verified' ? `<div class="notice">Your business is <b>${esc(org.verification)}</b>. Jobs go live once we verify it, usually within a working day. <a href="#/business">Business details</a></div>` : '';
  view.innerHTML = `${verify}<div class="grid g4"><div class="panel"><div class="stat">${jobs.filter((j) => j.status === 'live').length}</div><div>Live jobs</div></div><div class="panel"><div class="stat">${jobs.reduce((n, j) => n + (j.applicants || 0), 0)}</div><div>Applicants</div></div><div class="panel"><div class="stat">${w.balance.total}</div><div>Credits</div></div><div class="panel"><div class="stat">${w.balance.quotas.card_unlock?.left ?? 0}</div><div>Free unlocks left this month</div></div></div>
  <div class="row between"><h2>Your jobs</h2><a class="btn" href="#/post">Post a job</a></div>
  ${jobs.length ? `<div class="panel"><table><tr><th>Job</th><th>Status</th><th class="hide-sm">Applicants</th><th></th></tr>${jobs.map((j) => `<tr><td><b>${esc(j.title)}</b><div class="muted small">${esc(j.city)} · ${salary(j)}</div>${j.review_note && j.status !== 'live' ? `<div class="small" style="color:var(--warn)">${esc(j.review_note)}</div>` : ''}</td><td><span class="badge ${j.status === 'live' ? 'ok' : j.status === 'rejected' ? 'bad' : 'warn'}">${esc(j.status)}</span></td><td class="hide-sm">${j.applicants ?? 0}</td><td class="row"><a class="btn small" href="#/applicants/${j.id}">Applicants</a><a class="btn ghost small" href="#/slots/${j.id}">Slots</a>${j.status === 'live' ? `<button class="btn ghost small" data-p="${j.id}">Pause</button>` : j.status === 'paused' ? `<button class="btn ghost small" data-l="${j.id}">Resume</button>` : ''}</td></tr>`).join('')}</table></div>` : '<div class="panel empty">No jobs yet. Your first 3 posts each month are free.</div>'}`;
  bind('[data-p]', (el) => busy(el, async () => { await api('/api/employer/jobs/' + el.dataset.p, { method: 'PATCH', body: { status: 'paused' } }); dashboard(); }));
  bind('[data-l]', (el) => busy(el, async () => { await api('/api/employer/jobs/' + el.dataset.l, { method: 'PATCH', body: { status: 'live' } }); dashboard(); }));
}

async function postJob() {
  const org = await needOrg();
  const q = await api('/api/employer/quote?action=job_post');
  view.innerHTML = `<div class="panel" style="max-width:720px"><h2>Post a job</h2><p class="muted">${q.credits === 0 ? 'This post is free from your monthly allowance.' : `This post costs ${q.credits} credits (balance after: ${q.balance_after}). Credits are only taken once the job goes live.`}</p>
  <form id="f"><label>Job title</label><input name="title" required placeholder="Billing executive">
  <div class="grid g2"><div><label>City</label><input name="city" value="${esc(org.city)}" required></div><div><label>Area</label><input name="area" value="${esc(org.area)}"></div></div>
  <div class="grid g2"><div><label>Salary from (₹ a month)</label><input name="salary_min" type="number" min="1000" required></div><div><label>Salary to (₹ a month)</label><input name="salary_max" type="number" min="1000" required></div></div>
  <div class="grid g2"><div><label>Skills (comma separated)</label><input name="skills" placeholder="billing, tally, excel"></div><div><label>Minimum years</label><input name="min_years" type="number" min="0" value="0"></div></div>
  <label>Description</label><textarea name="description" placeholder="Leave empty and AI writes it, or press Write with AI to see it first"></textarea>
  <div class="row" style="margin-top:12px"><button type="button" class="btn ghost" id="ai">Write with AI (free)</button><button class="btn">Submit for review</button></div></form>
  <p class="muted small">Every job is checked before it goes live. Jobs that ask candidates for money are not allowed.</p></div>`;
  const read = () => { const fd = Object.fromEntries(new FormData($('#f'))); return { ...fd, skills: fd.skills.split(',').map((s) => s.trim()).filter(Boolean), salary_min: Number(fd.salary_min), salary_max: Number(fd.salary_max), min_years: Number(fd.min_years) || 0 }; };
  $('#ai').onclick = (e) => busy(e.target, async () => { const r = await api('/api/employer/jobs/draft', { method: 'POST', body: read() }); $('[name=description]').value = r.description; });
  $('#f').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { await api('/api/employer/jobs', { method: 'POST', body: read() }); toast('Job submitted. It goes live once checked.'); location.hash = '#/dashboard'; }); };
}

async function applicantsView(jobId) {
  const d = await api(`/api/employer/jobs/${jobId}/applicants`);
  const skipped = d.applicants.filter((a) => ['skipped', 'failed'].includes(a.screen_status)).length;
  view.innerHTML = `<a href="#/dashboard" class="small">← Jobs</a><div class="row between"><h2>${esc(d.job.title)}: ${d.applicants.length} applicants</h2>${skipped ? `<button class="btn ghost" id="screen">AI-screen ${skipped} more</button>` : ''}</div>
  <p class="muted small">AI scores are only a guide and only you see them. They use skills, experience, city and salary, never gender, age, religion, caste or photos.</p>
  ${d.applicants.length ? d.applicants.map((a) => `<div class="panel"><div class="row between"><div><h3>${esc(a.card.name)}</h3><div class="muted">${esc(a.card.city || '')} · ${a.card.years_exp ?? 0} years · wants ${a.card.expected_salary ? rupees(a.card.expected_salary) : 'not said'}</div><div>${a.card.skills.map((s) => `<span class="chip">${esc(s)}</span>`).join('')}</div></div>
    <div style="text-align:right">${a.ai_score != null ? `<div class="score ${scoreClass(a.ai_score)}">${a.ai_score}</div><div class="muted small">AI match</div>` : `<span class="badge">${a.screen_status === 'pending' ? 'Screening…' : 'Not screened'}</span>`}<div style="margin-top:6px">${statusBadge(a.status)}</div></div></div>
    ${a.ai_reasons.length ? `<ul class="small">${a.ai_reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
    ${a.card.unlocked ? `<p>Phone: <b><a href="tel:${esc(a.card.phone)}">${esc(a.card.phone)}</a></b></p>${a.card.resume_text ? `<details><summary>Resume text</summary><pre style="white-space:pre-wrap;font-size:.85rem">${esc(a.card.resume_text)}</pre></details>` : ''}` : ''}
    ${a.interview ? `<p>Interview: <b>${when(a.interview.starts_at)}</b> ${a.interview.outcome ? '· ' + esc(a.interview.outcome) : ''}</p>` : ''}
    ${a.ai_interview ? `<p>AI interview: ${esc(a.ai_interview.status)}${a.ai_interview.score != null ? ` · <b>${a.ai_interview.score}/100</b> · ${esc(a.ai_interview.summary)}` : ''}</p>` : ''}
    <div class="row">${!a.card.unlocked ? `<button class="btn small" data-u="${a.card.id}">Unlock contact</button>` : ''}
    ${['applied'].includes(a.status) ? `<button class="btn small dark" data-s="${a.id}">Shortlist</button><button class="btn ghost small" data-r="${a.id}">Not a fit</button>` : ''}
    ${!a.ai_interview && ['applied', 'shortlisted', 'invited'].includes(a.status) ? `<button class="btn ghost small" data-ai="${a.id}">AI text interview</button>` : ''}</div></div>`).join('') : '<div class="panel empty">No applicants yet. We tell you on WhatsApp when someone applies.</div>'}`;
  const again = () => applicantsView(jobId);
  bind('[data-u]', (el) => busy(el, async () => { const q = await api(`/api/employer/cards/${el.dataset.u}/unlock`, { method: 'POST', body: {} }); if (!(await confirmBox('Unlock contact details?', quoteHtml(q.quote), 'Unlock'))) return; await api(`/api/employer/cards/${el.dataset.u}/unlock`, { method: 'POST', body: { confirm: true } }); again(); }));
  bind('[data-s]', (el) => busy(el, async () => { await api(`/api/employer/applications/${el.dataset.s}/shortlist`, { method: 'POST' }); toast('Shortlisted. We asked them to book a slot.'); again(); }));
  bind('[data-r]', (el) => busy(el, async () => { if (!(await confirmBox('Mark as not a fit?', '<p>We tell the candidate politely that the employer chose others.</p>', 'Confirm'))) return; await api(`/api/employer/applications/${el.dataset.r}/reject`, { method: 'POST' }); again(); }));
  bind('[data-ai]', (el) => busy(el, async () => { const q = await api(`/api/employer/applications/${el.dataset.ai}/ai-interview`, { method: 'POST', body: {} }); if (!(await confirmBox('Send an AI text interview?', quoteHtml(q.quote) + '<p class="muted small">Five questions for this role. Charged only when the candidate submits; returned if they do not answer in 3 days.</p>', 'Send'))) return; await api(`/api/employer/applications/${el.dataset.ai}/ai-interview`, { method: 'POST', body: { confirm: true } }); toast('Invitation sent'); again(); }));
  const sc = $('#screen');
  if (sc) sc.onclick = () => busy(sc, async () => { const q = await api(`/api/employer/jobs/${jobId}/screen`, { method: 'POST', body: {} }); if (!(await confirmBox(`AI-screen ${q.count} applicants?`, quoteHtml(q.quote), 'Screen'))) return; await api(`/api/employer/jobs/${jobId}/screen`, { method: 'POST', body: { confirm: true } }); toast('Screening started'); setTimeout(again, 1500); });
}

async function slotsView(jobId) {
  const { slots } = await api(`/api/employer/jobs/${jobId}/slots`);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  view.innerHTML = `<a href="#/dashboard" class="small">← Jobs</a><div class="grid g2"><div class="panel"><h2>Interview slots</h2>${slots.length ? `<table><tr><th>Time</th><th>Booked</th></tr>${slots.map((s) => `<tr><td>${esc(s.label)}</td><td>${s.booked}/${s.capacity}</td></tr>`).join('')}</table>` : '<p class="empty">No upcoming slots.</p>'}</div>
  <div class="panel"><h3>Add slots</h3><form id="f"><label>Date</label><input type="date" name="date" value="${tomorrow}" required><label>Times (comma separated, 24-hour)</label><input name="times" value="11:00, 15:00" required><div class="grid g2"><div><label>Minutes each</label><input name="dur" type="number" value="30" min="10"></div><div><label>People per slot</label><input name="cap" type="number" value="2" min="1" max="20"></div></div><button class="btn" style="margin-top:12px">Add slots</button></form><p class="muted small">Each booking uses one slot from your allowance (20 free a month), then 10 credits. It is returned if the candidate does not come.</p></div></div>`;
  $('#f').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => {
    const f = e.target;
    const list = f.times.value.split(',').map((t) => t.trim()).filter(Boolean).map((t) => ({ starts_at: new Date(`${f.date.value}T${t.padStart(5, '0')}:00+05:30`).getTime(), duration_min: Number(f.dur.value), capacity: Number(f.cap.value) }));
    await api(`/api/employer/jobs/${jobId}/slots`, { method: 'POST', body: { slots: list } }); toast('Slots added'); slotsView(jobId);
  }); };
}

async function interviews() {
  const { interviews: list } = await api('/api/employer/interviews');
  view.innerHTML = `<h2>Interviews</h2>${list.length ? `<div class="panel"><table><tr><th>When</th><th>Candidate</th><th>Job</th><th>Result</th></tr>${list.map((i) => `<tr><td>${when(i.starts_at)}</td><td>${esc(i.name)}</td><td>${esc(i.title)}</td><td>${i.outcome ? `<span class="badge">${esc(i.outcome)}</span>` : i.starts_at < Date.now() ? `<div class="row"><button class="btn small" data-o="hired" data-i="${i.id}">Hired</button><button class="btn ghost small" data-o="not_selected" data-i="${i.id}">Not selected</button><button class="btn ghost small" data-o="no_show" data-i="${i.id}">Did not come</button></div>` : '<span class="muted">Upcoming</span>'}</td></tr>`).join('')}</table></div>` : '<div class="panel empty">No interviews yet.</div>'}`;
  bind('[data-o]', (el) => busy(el, async () => { await api(`/api/employer/interviews/${el.dataset.i}/outcome`, { method: 'POST', body: { outcome: el.dataset.o } }); interviews(); }));
}

async function wallet() {
  await needOrg();
  const w = await api('/api/employer/wallet');
  const b = w.balance;
  view.innerHTML = `<h2>Wallet</h2><div class="grid g4"><div class="panel"><div class="stat">${b.total}</div><div>Credits</div></div>${Object.entries(b.quotas).map(([k, q]) => `<div class="panel"><div class="stat">${q.left}/${q.free}</div><div>Free ${esc(k.replace(/_/g, ' '))} left</div></div>`).join('')}</div>
  ${b.next_expiry ? `<p class="muted">${b.next_expiry.credits} credits expire on ${new Date(b.next_expiry.at).toLocaleDateString('en-IN')}.</p>` : ''}
  <h3>Buy credits</h3>${cfg.payments_test_mode ? '<div class="notice">Payments are in test mode on this server. No money moves; an admin can mark a test order as paid.</div>' : ''}
  <div class="grid g4">${cfg.packs.map((p) => `<div class="panel"><div class="muted">${esc(p.name)}</div><div class="stat">${rupees(p.pricePaise / 100)}</div><div>${p.credits.toLocaleString('en-IN')} credits</div><div class="muted small">+ ${paise(p.gst_paise)} GST</div><button class="btn small" style="margin-top:8px" data-pack="${p.id}">Buy</button></div>`).join('')}</div>
  <h3>History</h3><div class="panel"><table><tr><th>When</th><th>What</th><th>Credits</th></tr>${w.history.map((h) => `<tr><td>${when(h.created_at)}</td><td>${esc(h.reason || h.kind)}</td><td>${h.amount > 0 ? '+' : ''}${h.amount}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">Nothing yet</td></tr>'}</table></div>`;
  bind('[data-pack]', (el) => busy(el, async () => {
    const p = cfg.packs.find((x) => x.id === el.dataset.pack);
    if (!(await confirmBox(`Buy ${p.name}?`, `<p>${p.credits} credits for <b>${paise(p.pricePaise + p.gst_paise)}</b> including GST.</p>`, 'Continue to payment'))) return;
    const o = await api('/api/employer/wallet/topup', { method: 'POST', body: { pack: p.id } });
    if (o.test_mode) { toast('Test order created. An admin can mark it paid in the admin panel.'); return wallet(); }
    await payWithRazorpay(o);
  }));
}

function payWithRazorpay(o) {
  return new Promise((resolve, reject) => {
    const go = () => {
      const rzp = new window.Razorpay({ key: o.key_id, order_id: o.order_id, amount: o.amount_paise, currency: 'INR', name: 'Resumix', description: `${o.credits} credits`,
        handler: async (r) => { try { await api('/api/employer/wallet/verify', { method: 'POST', body: { order_id: r.razorpay_order_id, payment_id: r.razorpay_payment_id, signature: r.razorpay_signature } }); toast('Payment received. Credits added.'); wallet(); resolve(); } catch (e) { reject(e); } },
        modal: { ondismiss: () => resolve() } });
      rzp.open();
    };
    if (window.Razorpay) return go();
    const s = document.createElement('script'); s.src = 'https://checkout.razorpay.com/v1/checkout.js'; s.onload = go; s.onerror = () => reject(new Error('Could not open the payment window')); document.head.append(s);
  });
}

async function business() {
  const { org } = await api('/api/employer/org');
  const o = org || {};
  view.innerHTML = `<div class="panel" style="max-width:640px"><h2>Your business</h2>${org ? `<p>Verification: <span class="badge ${o.verification === 'verified' ? 'ok' : o.verification === 'rejected' ? 'bad' : 'warn'}">${esc(o.verification)}</span> ${o.verify_note ? esc(o.verify_note) : ''}</p>` : '<p class="muted">Tell us about your business. Jobs go live after we verify it.</p>'}
  <form id="f"><label>Business name</label><input name="name" value="${esc(o.name)}" required><div class="grid g2"><div><label>City</label><input name="city" value="${esc(o.city)}" required></div><div><label>Area</label><input name="area" value="${esc(o.area)}"></div></div>
  <div class="grid g2"><div><label>Industry</label><input name="industry" value="${esc(o.industry)}" placeholder="Retail"></div><div><label>Team size</label><select name="size">${['1-10', '11-50', '51-200', '200+'].map((s) => `<option ${o.size === s ? 'selected' : ''}>${s}</option>`).join('')}</select></div></div>
  <label>GSTIN</label><input name="gstin" value="${esc(o.gstin)}" maxlength="15" placeholder="33ABCDE1234F1Z5"><label>No GST? Tell us your registration (Udyam, shop licence number)</label><input name="registration_note" value="${esc(o.registration_note)}">
  <button class="btn" style="margin-top:12px">Save</button></form></div>`;
  $('#f').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { const r = await api('/api/employer/org', { method: 'PUT', body: Object.fromEntries(new FormData(e.target)) }); me.org = r.org; toast('Saved'); location.hash = '#/dashboard'; }); };
}

// ---------- Shared ----------
async function help() {
  const { tickets } = await api('/api/support');
  view.innerHTML = `<div class="grid g2"><div class="panel"><h2>Help</h2><form id="f"><label>What do you need help with?</label><textarea name="body" required></textarea><button class="btn" style="margin-top:10px">Send</button></form><div id="ans"></div><p class="muted small">You can also message us on <a href="https://wa.me/${esc(cfg.whatsapp_number)}" rel="noopener">WhatsApp</a>.</p></div>
  <div class="panel"><h3>Your questions</h3>${tickets.length ? tickets.map((t) => `<div style="border-bottom:1px solid var(--line);padding:8px 0"><div class="small muted">${when(t.created_at)} · ${esc(t.status)}</div><div>${esc(t.body)}</div>${t.answer ? `<div class="small" style="margin-top:4px"><b>Answer:</b> ${esc(t.answer)}</div>` : ''}</div>`).join('') : '<p class="muted">None yet.</p>'}</div></div>`;
  $('#f').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { const r = await api('/api/support', { method: 'POST', body: { body: e.target.body.value } }); $('#ans').innerHTML = `<div class="notice" style="margin-top:12px">${esc(r.answer)}</div>`; e.target.reset(); }); };
}

async function account() {
  view.innerHTML = `<div class="panel" style="max-width:560px"><h2>Your data</h2><p>Download everything Resumix holds about you, or delete your account.</p><div class="row"><a class="btn ghost" href="/api/me/export" download="resumix-data.json">Download my data</a><button class="btn danger" id="del">Delete my account</button></div></div>`;
  $('#del').onclick = (e) => busy(e.target, async () => {
    if (!(await confirmBox('Delete your account?', '<p>This removes your card, resume and applications, and closes your jobs. It cannot be undone.</p>', 'Delete forever'))) return;
    await api('/api/me', { method: 'DELETE', body: { confirm: 'DELETE' } });
    me = null; location.href = '/';
  });
}

boot().catch((e) => { view.innerHTML = `<div class="panel empty">${esc(e.message)}</div>`; });

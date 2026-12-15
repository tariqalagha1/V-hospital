/* VH ED workspace — vanilla ES modules, no build step. */

const $ = (sel, root = document) => root.querySelector(sel);

/* ---------------------------------------------------------------- show-password toggle */
// Lives here, not inline in index.html: the page is served with script-src 'self', so an inline
// handler is blocked by the CSP and the checkbox would silently do nothing.
(() => {
  const box = document.getElementById('toggle-password');
  const field = document.getElementById('password');
  if (!box || !field) return;
  const apply = () => { field.type = box.checked ? 'text' : 'password'; };
  box.addEventListener('change', () => { apply(); field.focus(); });
  document.getElementById('login-form')?.addEventListener('reset', () => { box.checked = false; apply(); });
})();

const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== null && v !== undefined) node.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return node;
};

const state = { user: null, permissions: [], patients: [], patient: null, encounter: null, busy: false, mfaChallenge: null, mfaRecovery: false, shiftId: null };
const can = (permission) => state.permissions.includes(permission);
const cookie = (name) => document.cookie.split('; ').find((c) => c.startsWith(name + '='))?.slice(name.length + 1);

/* ---------------------------------------------------------------- second factor */

function showMfaStep(challenge) {
  state.mfaChallenge = challenge;
  state.mfaRecovery = false;
  $('#mfa-step').hidden = false;
  $('#login-btn').disabled = true;
  $('#mfa-label').textContent = 'Verification code';
  $('#mfa-hint').textContent = 'Enter the 6-digit code from your authenticator app.';
  $('#mfa-code').value = '';
  $('#mfa-msg').textContent = '';
  $('#mfa-code').type = 'text';
  setTimeout(() => $('#mfa-code').focus(), 30);
}

function resetMfaStep() {
  state.mfaChallenge = null;
  state.mfaRecovery = false;
  $('#mfa-step').hidden = true;
  $('#login-btn').disabled = false;
}


/* ---------------------------------------------------------------- development sign-in */
// One-click sign-in for the seeded accounts. The server exposes /api/auth/dev-login only in
// development mode and audits every use; no password ever reaches the browser.
async function wireDevLogins() {
  try {
    const res = await fetch('/api/auth/dev-accounts', { credentials: 'same-origin' });
    if (!res.ok) return;
    const accounts = await res.json();
    if (!Array.isArray(accounts) || accounts.length === 0) return;
    const host = document.querySelector('#login-form') || document.getElementById('auth-hint');
    if (!host) return;
    if (document.getElementById('dev-logins')) return;
    const wrap = document.createElement('div');
    wrap.className = 'dev-logins';
    wrap.id = 'dev-logins';
    const label = document.createElement('div');
    label.className = 'hint';
    label.textContent = 'One-click sign-in (development only)';
    wrap.append(label);
    const roles = [['physician', 'Doctor'], ['nurse', 'Nurse'], ['registrar', 'Registrar'],
      ['lab', 'Laboratory'], ['pharmacist', 'Pharmacist'], ['billing', 'Billing / cashier'],
      ['admin', 'Manager / admin']];
    for (const pair of roles) {
      const role = pair[0];
      if (!accounts.some((a) => a.role === role)) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn ghost sm dev-login';
      b.textContent = pair[1];
      b.addEventListener('click', async () => {
        const acc = accounts.find((a) => a.role === role);
        const form = document.getElementById('login-form');
        // development builds may not ship the credential file, so submit the form when a password is
        // known and otherwise ask the server for a development session directly
        if (acc && acc.password && form) {
          document.getElementById('username').value = acc.username;
          document.getElementById('password').value = acc.password;
          form.requestSubmit();
          return;
        }
        b.disabled = true;
        try {
          const out = await api('/api/auth/dev-login', { method: 'POST', body: { role } });
          state.user = out.user;
          state.permissions = out.permissions ?? [];
          await startApp();
        } catch (err) {
          const msg = document.getElementById('auth-msg');
          if (msg) msg.textContent = err.message;
        } finally { b.disabled = false; }
      });
      wrap.append(b);
    }
    host.append(wrap);
  } catch { /* development helper only */ }
}


/* ---------------------------------------------------------------- hospital dashboard */
// Live counts from the running services — nothing is mocked, and a failed call degrades to a dash
// rather than breaking the whole screen.
async function renderDashboard() {
  const chart = $('#chart');
  chart.replaceChildren(el('div', { class: 'muted', text: 'Loading hospital status…' }));
  const today = new Date().toISOString().slice(0, 10);
  const calls = [
    ['patients', api('/api/patients?q=')],
    ['encounters', api('/api/encounters?status=open').catch(() => [])],
    ['appointments', api('/api/appointments?day=' + today).catch(() => [])],
    ['wards', api('/api/wards').catch(() => [])],
    ['claims', api('/api/claims?status=submitted').catch(() => [])],
    ['finance', api('/api/reports/finance').catch(() => null)],
    ['stock', api('/api/stock?low=1').catch(() => [])],
  ];
  const results = await Promise.allSettled(calls.map((c) => c[1]));
  const data = {};
  results.forEach((r, i) => { data[calls[i][0]] = r.status === 'fulfilled' ? r.value : null; });

  const patients = Array.isArray(data.patients) ? data.patients : (data.patients?.patients ?? []);
  const beds = (data.wards ?? []).reduce((s2, w) => s2 + (w.free ?? 0), 0);
  const occupied = (data.wards ?? []).reduce((s2, w) => s2 + (w.beds?.filter((b) => b.admission_id).length ?? 0), 0);
  const money = (c) => '$' + ((c ?? 0) / 100).toFixed(2);

  const tile = (label, value, hint) => el('div', { class: 'kpi' },
    el('div', { class: 'kpi-value', text: String(value) }),
    el('div', { class: 'kpi-label', text: label }),
    hint ? el('div', { class: 'kpi-hint', text: hint }) : null);

  chart.replaceChildren(
    el('div', { class: 'chart-head' }, el('h1', { text: 'Hospital status' }),
      el('span', { class: 'chip', text: new Date().toLocaleDateString() })),
    el('div', { class: 'kpi-grid' },
      tile('Patients registered', patients.length, 'in the register'),
      tile('Open encounters', (data.encounters ?? []).length, 'currently active'),
      tile('Appointments today', (data.appointments ?? []).length, today),
      tile('Beds free', beds, occupied + ' occupied'),
      tile('Claims awaiting payer', (data.claims ?? []).length, 'submitted, undecided'),
      tile('Net takings', money(data.finance?.netCents), 'gross ' + money(data.finance?.grossCents)),
      tile('Stock at reorder level', (data.stock ?? []).length, 'needs replenishment')),
    el('p', { class: 'hint', text: 'Select a patient on the left to open their chart, or use a workspace tab inside a chart.' }));
}

async function submitMfa() {
  if (!state.mfaChallenge) return;
  const value = $('#mfa-code').value.trim();
  if (!value) return;
  $('#mfa-msg').textContent = '';
  const btn = $('#mfa-submit');
  btn.disabled = true;
  try {
    const body = state.mfaRecovery ? { challenge: state.mfaChallenge, recoveryCode: value } : { challenge: state.mfaChallenge, code: value };
    const out = await api('/api/auth/mfa/verify', { method: 'POST', body });
    state.user = out.user;
    state.permissions = out.permissions ?? [];
    resetMfaStep();
    $('#login-form').reset();
    await startApp();
  } catch (err) {
    $('#mfa-msg').textContent = err.message;
    $('#mfa-code').select();
  } finally {
    btn.disabled = false;
  }
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (method !== 'GET') headers['x-csrf-token'] = decodeURIComponent(cookie('vh_csrf') ?? '');
  // Every posting carries a key so a double click or a retried fetch cannot post money or stock twice.
  if (method !== 'GET' && body && typeof body === 'object' && !Array.isArray(body)
      && !path.startsWith('/api/auth/') && !('idempotencyKey' in body)) {
    body = { ...body, idempotencyKey: (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`) };
  }
  const res = await fetch(path, {
    method, headers,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: 'bad_json', message: text.slice(0, 200) }; }
  if (!res.ok) {
    if (res.status === 401) showAuth(data?.error === 'session_expired' ? 'Your session expired. Sign in again.' : '');
    if (data?.error === 'password_change_required') openPasswordModal(true);
    const err = new Error(data?.message || data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.body = data;
    throw err;
  }
  return data;
}

const debounce = (fn, ms = 200) => {
  let timer = null;
  return (value) => {
    clearTimeout(timer);
    timer = setTimeout(() => { fn(value).catch(() => {}); }, ms);
  };
};

const fmtDate = (iso) => iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

/* ---------------------------------------------------------------- modals */

function openModal(title, nodes) {
  $('#modal-title').textContent = title;
  $('#modal-body').replaceChildren(...nodes);
  $('#modal').hidden = false;
}
function closeModal() { $('#modal').hidden = true; }

/* ---------------------------------------------------------------- auth */

function showAuth(message = '') {
  state.user = null; state.permissions = [];
  closeModal();
  $('#app').hidden = true;
  $('#auth').hidden = false;
  $('#auth-msg').textContent = message;
  setTimeout(() => $('#username')?.focus(), 30);
}

async function loadDevHint() {
  try {
    const accounts = await api('/api/auth/dev-accounts');
    if (!accounts?.length) return;
    $('#auth-hint').replaceChildren(
      el('div', { class: 'hint-title', text: 'Demo accounts' }),
      el('div', { class: 'hint-list', text: accounts.map((a) => `${a.username} (${a.role})`).join(' · ') }),
      el('div', { class: 'hint-sub', text: 'Passwords are in data/dev-credentials.txt' }),
    );
  } catch { /* not a dev server */ }
}

async function signIn(ev) {
  ev.preventDefault();
  const btn = $('#login-btn');
  btn.disabled = true;
  $('#auth-msg').textContent = '';
  try {
    const out = await api('/api/auth/login', {
      method: 'POST',
      body: { username: $('#username').value.trim(), password: $('#password').value },
    });
    if (out.mfaRequired) { showMfaStep(out.challenge); return; }
    state.user = out.user;
    state.permissions = out.permissions ?? [];
    $('#login-form').reset();
    await startApp();
  } catch (err) {
    $('#auth-msg').textContent = err.message;
    $('#password').select();
  } finally {
    btn.disabled = false;
  }
}

async function signOut() {
  try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch { /* already gone */ }
  state.patients = []; state.patient = null; state.encounter = null;
  $('#patients').replaceChildren();
  $('#chart').replaceChildren(el('div', { class: 'empty' }, el('h1', { text: 'Select a patient' })));
  showAuth('');
}

function mfaPanel() {
  const box = el('div', { class: 'mfa-panel stack' });
  const msg = el('div', { class: 'error', hidden: 'hidden' });

  const render = async () => {
    box.replaceChildren(el('p', { class: 'muted', text: 'Loading two-factor status…' }));
    const status = await api('/api/auth/mfa/status');
    const children = [el('h3', { class: 'modal-sub', text: 'Two-factor authentication' })];

    if (!status.enabled) {
      children.push(
        el('p', { class: 'hint', text: 'Not enabled. A 6-digit code from an authenticator app will be required at sign-in.' }),
        el('div', { class: 'row' }, el('button', {
          class: 'btn sm', text: 'Turn on two-factor',
          onclick: async () => {
            try {
              const started = await api('/api/auth/mfa/enroll', { method: 'POST', body: {} });
              const codeInput = el('input', { placeholder: '6-digit code', inputmode: 'numeric', autocomplete: 'one-time-code' });
              const recoveryBox = el('div', { hidden: 'hidden' });
              box.replaceChildren(
                el('h3', { class: 'modal-sub', text: 'Two-factor authentication' }),
                el('p', { class: 'hint', text: 'Add this secret to your authenticator app, then confirm with a generated code.' }),
                el('div', { class: 'secret' }, el('code', { text: started.secret })),
                el('p', { class: 'hint mono', text: started.otpauthUri }),
                el('div', { class: 'row' }, codeInput, el('button', {
                  class: 'btn sm primary', text: 'Confirm',
                  onclick: async () => {
                    try {
                      const out = await api('/api/auth/mfa/confirm', { method: 'POST', body: { code: codeInput.value.trim() } });
                      msg.hidden = true;
                      recoveryBox.hidden = false;
                      recoveryBox.replaceChildren(
                        el('p', { class: 'okbox', text: 'Two-factor is on. Store these recovery codes somewhere safe — each works once, and this is the only time they are shown.' }),
                        el('div', { class: 'recovery-codes' }, ...out.recoveryCodes.map((c) => el('code', { text: c }))),
                        el('div', { class: 'row' }, el('button', { class: 'btn sm', text: 'Done', onclick: render })),
                      );
                      box.append(recoveryBox);
                    } catch (err) { msg.textContent = err.message; msg.hidden = false; }
                  },
                })),
                msg,
              );
            } catch (err) { msg.textContent = err.message; msg.hidden = false; }
          },
        })),
      );
    } else {
      const pw = el('input', { type: 'password', placeholder: 'password to turn off' });
      children.push(
        el('p', { class: 'okbox', text: `Enabled · ${status.recoveryCodesRemaining} recovery code(s) remaining.` }),
        el('div', { class: 'row' }, pw, el('button', {
          class: 'btn sm', text: 'Turn off two-factor',
          onclick: async () => {
            try {
              await api('/api/auth/mfa/disable', { method: 'POST', body: { password: pw.value } });
              await render();
            } catch (err) { msg.textContent = err.message; msg.hidden = false; }
          },
        })),
      );
    }
    children.push(msg);
    box.replaceChildren(...children);
  };

  render().catch((err) => { box.replaceChildren(el('div', { class: 'error', text: err.message })); });
  return box;
}

function openPasswordModal(forced = false) {
  const msg = el('div', { class: 'error', hidden: 'hidden' });
  const form = el('form', {
    class: 'stack',
    onsubmit: async (ev) => {
      ev.preventDefault();
      msg.hidden = true;
      try {
        await api('/api/auth/password', {
          method: 'POST',
          body: { currentPassword: $('#pw-current').value, newPassword: $('#pw-new').value },
        });
        closeModal();
        showAuth('Password changed. Sign in with the new one.');
      } catch (err) {
        msg.textContent = err.message;
        msg.hidden = false;
      }
    },
  },
    forced ? el('p', { class: 'hint', text: 'An administrator reset your password. Choose a new one to continue.' }) : null,
    el('label', { class: 'field' }, el('span', { text: 'Current password' }), el('input', { id: 'pw-current', type: 'password', required: 'required' })),
    el('label', { class: 'field' }, el('span', { text: 'New password (12+ characters)' }), el('input', { id: 'pw-new', type: 'password', required: 'required' })),
    msg,
    el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'submit', text: 'Change password' })),
  );
  openModal('Account security', [form, mfaPanel()]);
}

/* ---------------------------------------------------------------- audit */

async function openAuditModal(entity = '') {
  const body = $('#modal-body');
  const render = async (filter) => {
    const rows = await api(`/api/audit?limit=200${filter ? `&entity=${encodeURIComponent(filter)}` : ''}`);
    body.replaceChildren(
      el('div', { class: 'row' },
        el('input', { id: 'audit-filter', placeholder: 'filter by entity (patient, note, ai_suggestion, result…)', value: filter }),
        el('button', { class: 'btn sm', text: 'Filter', onclick: () => render($('#audit-filter').value.trim()) }),
      ),
      el('table', { class: 'audit-table' },
        el('thead', {}, el('tr', {},
          el('th', { text: 'when' }), el('th', { text: 'actor' }), el('th', { text: 'action' }),
          el('th', { text: 'entity' }), el('th', { text: 'detail' }))),
        el('tbody', {}, ...rows.map((r) => el('tr', {},
          el('td', { text: fmtDate(r.at) }),
          el('td', { text: r.actor_label ?? '—' }),
          el('td', {}, el('code', { text: r.action })),
          el('td', { text: `${r.entity}${r.entity_id ? '#' + r.entity_id : ''}` }),
          el('td', { class: 'detail', text: r.detail ?? '' }),
        )))),
      el('p', { class: 'hint', text: `${rows.length} newest rows (max 200). Append-only; there is no edit or delete path.` }),
    );
  };
  openModal('Audit trail', [el('p', { class: 'muted', text: 'Loading…' })]);
  await render(entity);
}

/* ---------------------------------------------------------------- rail */

function renderPatients() {
  const list = $('#patients');
  list.replaceChildren();
  $('#qhint').textContent = state.patients.length
    ? `${state.patients.length} result${state.patients.length === 1 ? '' : 's'}`
    : 'no matches';
  for (const p of state.patients) {
    list.append(el('li', {
      'aria-selected': state.patient?.id === p.id ? 'true' : 'false',
      onclick: () => openPatient(p.id),
    },
      el('div', { class: 'p-name', text: `${p.given_name} ${p.family_name}` }),
      el('div', { class: 'p-meta' },
        el('span', { class: 'p-mrn', text: p.mrn }),
        el('span', { text: p.sex ?? '' }),
        el('span', { text: p.encounter_count ? `${p.encounter_count} visit${p.encounter_count === 1 ? '' : 's'}` : 'no visits' }),
      )));
  }
}

async function search(q = '') {
  state.patients = await api(`/api/patients?q=${encodeURIComponent(q)}`);
  renderPatients();
}

/* ---------------------------------------------------------------- chart */

function vitalCard(v) {
  const num = v.value_num ?? v.value_text;
  const alert = (v.code === 'spo2' && v.value_num < 92)
    || (v.code === 'sbp' && (v.value_num >= 140 || v.value_num < 100))
    || (v.code === 'hr' && (v.value_num > 100 || v.value_num < 60))
    || (v.code === 'rr' && v.value_num > 22)
    || (v.code === 'temp_c' && v.value_num >= 38);
  return el('div', { class: `vital${alert ? ' alert' : ''}` },
    el('div', { class: 'v-label', text: v.label }),
    el('div', { class: 'v-val' }, String(num), v.unit ? el('span', { class: 'v-unit', text: v.unit }) : null));
}

const statusChip = (status) => el('span', { class: `chip st-${status}`, text: status.replace('_', ' ') });

function orderCard(o) {
  const actions = el('div', { class: 'order-actions' });

  if (can('specimen.collect') && o.status === 'ordered' && o.kind === 'lab') {
    actions.append(el('button', {
      class: 'btn sm', text: 'Collect specimen',
      onclick: async (ev) => {
        ev.target.disabled = true;
        try { await api(`/api/orders/${o.id}/collect`, { method: 'POST', body: { container: 'serum' } }); await openEncounter(state.encounter.id); }
        catch (err) { ev.target.after(el('div', { class: 'error', text: err.message })); }
      },
    }));
  }

  if (can('result.enter') && ['collected', 'in_progress', 'resulted'].includes(o.status)) {
    actions.append(el('button', {
      class: 'btn sm', text: o.results.length ? 'Add revision' : 'Enter result',
      onclick: (ev) => {
        const form = resultForm(o);
        ev.target.closest('.order').append(form);
        ev.target.disabled = true;
      },
    }));
  }

  if (can('order.cancel') && ['ordered', 'collected', 'in_progress'].includes(o.status)) {
    actions.append(el('button', {
      class: 'btn ghost sm reject', text: 'Cancel order',
      onclick: async () => {
        const reason = prompt('Reason for cancelling this order (required):');
        if (!reason) return;
        try { await api(`/api/orders/${o.id}/cancel`, { method: 'POST', body: { reason } }); await openEncounter(state.encounter.id); }
        catch (err) { alert(err.message); }
      },
    }));
  }

  return el('div', { class: 'order' },
    el('div', { class: 'order-head' },
      el('div', {},
        el('span', { class: 'order-label', text: o.label }),
        el('span', { class: 'order-code', text: o.code })),
      el('div', { class: 'order-chips' },
        el('span', { class: `chip pri-${o.priority}`, text: o.priority }),
        statusChip(o.status)),
    ),
    el('div', { class: 'order-meta', text: `${o.ordered_by_name ?? 'unknown'} · ${fmtDate(o.ordered_at)}${o.clinical_note ? ' · ' + o.clinical_note : ''}` }),
    o.status === 'cancelled'
      ? el('div', { class: 'order-cancel', text: `Cancelled by ${o.cancelled_by ?? '?'}: ${o.cancel_reason ?? ''}` })
      : null,
    ...o.specimens.map((s) => el('div', { class: 'order-spec' },
      el('span', { class: 'mono', text: s.accession }),
      el('span', { class: 'muted', text: `${s.container ?? 'specimen'} · ${s.collected_by_name ?? ''} · ${fmtDate(s.collected_at)}` }))),
    ...o.results.map((r) => el('div', { class: `order-result flag-${r.flag ?? 'none'} st-${r.status}` },
      el('span', { class: 'res-value', text: `${r.value_num ?? r.value_text}${r.unit ? ' ' + r.unit : ''}` }),
      r.ref_range ? el('span', { class: 'muted', text: `ref ${r.ref_range}` }) : null,
      r.flag ? el('span', { class: `chip flag-${r.flag}`, text: r.flag }) : null,
      el('span', { class: 'chip', text: r.status }),
      el('span', { class: 'muted', text: `${r.reported_by_name ?? ''} · ${fmtDate(r.reported_at)}` }),
      r.comment ? el('div', { class: 'hint', text: r.comment }) : null)),
    actions,
  );
}

function resultForm(order) {
  const msg = el('div', { class: 'error', hidden: 'hidden' });
  return el('form', {
    class: 'result-form',
    onsubmit: async (ev) => {
      ev.preventDefault();
      msg.hidden = true;
      const finalize = ev.target.finalize.checked;
      try {
        await api(`/api/orders/${order.id}/results`, {
          method: 'POST',
          body: {
            valueNum: ev.target.valueNum.value ? Number(ev.target.valueNum.value) : null,
            valueText: ev.target.valueText.value || null,
            unit: ev.target.unit.value || null,
            refRange: ev.target.refRange.value || null,
            flag: ev.target.flag.value || null,
            comment: ev.target.comment.value || null,
            finalize,
          },
        });
        await openEncounter(state.encounter.id);
      } catch (err) {
        msg.textContent = err.message;
        msg.hidden = false;
      }
    },
  },
    el('div', { class: 'result-row' },
      el('input', { name: 'valueNum', type: 'number', step: 'any', placeholder: 'value' }),
      el('input', { name: 'unit', placeholder: 'unit' }),
      el('input', { name: 'refRange', placeholder: 'ref range' }),
      el('select', { name: 'flag' },
        el('option', { value: '', text: 'flag…' }),
        ...['normal', 'low', 'high', 'critical'].map((f) => el('option', { value: f, text: f })))),
    el('input', { name: 'valueText', placeholder: 'or text value' }),
    el('input', { name: 'comment', placeholder: 'comment' }),
    el('div', { class: 'row' },
      el('label', { class: 'check' }, el('input', { name: 'finalize', type: 'checkbox' }), ' finalise (visible on the chart)'),
      el('button', { class: 'btn sm primary', type: 'submit', text: 'Save result' })),
    msg,
  );
}

function ordersCard(e) {
  const nodes = [el('h2', { text: `Orders · ${e.orders.length}` })];

  if (e.critical_results.length) {
    nodes.push(el('div', { class: 'critical' },
      el('strong', { text: 'Critical result · ' }),
      e.critical_results.map((c) => `${c.label} ${c.value_num ?? c.value_text} ${c.unit ?? ''}`).join('; ')));
  }

  if (can('order.create')) {
    nodes.push(el('form', {
      class: 'new-order',
      onsubmit: async (ev) => {
        ev.preventDefault();
        try {
          await api(`/api/encounters/${e.id}/orders`, {
            method: 'POST',
            body: {
              kind: ev.target.kind.value,
              code: ev.target.code.value,
              label: ev.target.label.value,
              priority: ev.target.priority.value,
            },
          });
          await openEncounter(e.id);
        } catch (err) { alert(err.message); }
      },
    },
      el('select', { name: 'kind' }, ...['lab', 'imaging', 'medication', 'procedure'].map((k) => el('option', { value: k, text: k }))),
      el('input', { name: 'label', placeholder: 'order name', required: 'required' }),
      el('input', { name: 'code', placeholder: 'code', required: 'required' }),
      el('select', { name: 'priority' }, ...['routine', 'urgent', 'stat'].map((p) => el('option', { value: p, text: p }))),
      el('button', { class: 'btn sm primary', type: 'submit', text: 'Order' })));
  }

  nodes.push(...(e.orders.length ? e.orders.map(orderCard) : [el('div', { class: 'muted', text: 'No orders on this encounter.' })]));
  return el('section', { class: 'card' }, ...nodes);
}

const lookupDiagnoses = debounce(async (value) => {
  if (!value || value.trim().length < 2) return;
  const rows = await api(`/api/diagnoses?q=${encodeURIComponent(value)}&limit=20`);
  const dl = $('#dx-options');
  if (!dl) return;
  dl.replaceChildren(...rows.map((d) => el('option', { value: d.code, label: `${d.code} — ${d.label}` })));
}, 200);

function diagnosesCard(e) {
  const list = e.diagnoses.length
    ? el('div', {}, ...e.diagnoses.map((d) =>
      el('div', { class: 'dx' },
        el('code', { text: d.code }),
        el('span', { text: d.label }),
        d.is_primary ? el('span', { class: 'chip', text: 'primary' }) : null,
        d.certainty ? el('span', { class: 'muted', text: d.certainty }) : null)))
    : el('div', { class: 'muted', text: 'No diagnosis recorded yet.' });

  const form = can('diagnosis.create') ? el('form', {
    class: 'dx-form',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const raw = ev.target.code.value.trim();
      const code = raw.split(' — ')[0].split(' ')[0] === raw ? raw : raw.split(' — ')[0];
      try {
        await api(`/api/encounters/${e.id}/diagnoses`, {
          method: 'POST',
          body: { code: code.trim(), certainty: ev.target.certainty.value || null, isPrimary: ev.target.isPrimary.checked },
        });
        await openEncounter(e.id);
      } catch (err) { alert(err.message); }
    },
  },
    el('input', {
      name: 'code', list: 'dx-options', placeholder: 'ICD-10 code or name', required: 'required', autocomplete: 'off',
      // NB: 'oninput' is bound as an event listener, so take the value off the event
      oninput: (ev) => lookupDiagnoses(ev.target.value),
    }),
    el('datalist', { id: 'dx-options' }),
    el('select', { name: 'certainty' },
      el('option', { value: '', text: 'certainty…' }),
      ...['suspected', 'probable', 'confirmed', 'ruled_out'].map((c) => el('option', { value: c, text: c.replace('_', ' ') }))),
    el('label', { class: 'check' }, el('input', { name: 'isPrimary', type: 'checkbox' }), ' primary'),
    el('button', { class: 'btn sm', type: 'submit', text: 'Add diagnosis' }),
  ) : null;

  return el('section', { class: 'card' },
    el('h2', { text: `Diagnoses · ${e.diagnoses.length}` }),
    list, form);
}

function documentsCard(e) {
  const docs = e.documents ?? [];
  const list = docs.length
    ? el('div', { class: 'doc-list' }, ...docs.map((d) => el('div', { class: 'doc' },
      el('a', { href: `/api/documents/${d.id}`, text: d.title }),
      el('span', { class: 'muted', text: `${d.kind.replace('_', ' ')} · ${(d.bytes / 1024).toFixed(1)} KB · ${d.uploaded_by_name ?? 'unknown'}` }),
    )))
    : el('div', { class: 'muted', text: 'No documents attached.' });

  const upload = can('document.upload') ? el('form', {
    class: 'doc-form',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const file = ev.target.file.files?.[0];
      if (!file) return;
      const b64 = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result).split(',')[1] ?? '');
        fr.onerror = () => reject(new Error('could not read the file'));
        fr.readAsDataURL(file);
      });
      try {
        await api(`/api/patients/${e.patient_id}/documents`, {
          method: 'POST',
          body: {
            title: ev.target.title.value.trim() || file.name,
            kind: ev.target.kind.value,
            mime: file.type || 'application/octet-stream',
            contentBase64: b64,
            encounterId: e.id,
          },
        });
        await openEncounter(e.id);
      } catch (err) { alert(err.message); }
    },
  },
    el('input', { name: 'file', type: 'file', required: 'required', accept: 'application/pdf,image/jpeg,image/png,text/plain' }),
    el('input', { name: 'title', placeholder: 'title (optional)' }),
    el('select', { name: 'kind' },
      ...['referral', 'consent', 'imaging', 'lab_report', 'discharge', 'other'].map((k) => el('option', { value: k, text: k.replace('_', ' ') }))),
    el('button', { class: 'btn sm', type: 'submit', text: 'Attach' }),
    el('span', { class: 'hint', text: 'PDF, JPEG, PNG or text · 2 MB max' }),
  ) : el('p', { class: 'hint', text: `Your role (${state.user?.role}) cannot upload documents.` });

  return el('section', { class: 'card' },
    el('h2', { text: `Documents · ${docs.length}` }),
    list, upload);
}

const lookupDrugs = debounce(async (value) => {
  if (!value || value.trim().length < 2) return;
  const rows = await api(`/api/drugs?q=${encodeURIComponent(value)}&limit=20`);
  const dl = $('#drug-options');
  if (!dl) return;
  dl.replaceChildren(...rows.map((d) => el('option', {
    value: d.code, label: `${d.name} ${d.strength ?? ''} · ${d.form ?? ''}`.trim(),
  })));
}, 200);

function prescriptionsCard(e) {
  const rows = e.prescriptions ?? [];
  const list = rows.length
    ? el('div', { class: 'rx-list' }, ...rows.map((p) => el('div', { class: 'rx' },
      el('div', { class: 'rx-head' },
        el('strong', { text: p.drug_name + (p.is_controlled ? ' · controlled' : '') }),
        el('span', {
          class: 'chip ' + (p.status === 'dispensed' ? 'ok' : p.status === 'cancelled' ? 'warn' : ''),
          text: p.status,
        })),
      el('div', { class: 'muted', text: `${p.dose} · ${p.route} · ${p.frequency}${p.duration_days ? ` · ${p.duration_days} days` : ''}` })),
      el('div', { class: 'muted', text: `${p.prescribed_by_name ?? 'unknown'} · ${fmtDate(p.created_at)}${p.dispenses ? ` · dispensed ×${p.dispenses}` : ''}` }),
      p.cancel_reason ? el('div', { class: 'muted', text: `cancelled: ${p.cancel_reason}` }) : null,
      el('div', { class: 'row' },
        p.status === 'active' && can('dispense') ? el('button', {
          class: 'btn sm', text: 'Dispense',
          onclick: async () => {
            try {
              await api(`/api/prescriptions/${p.id}/dispense`, { method: 'POST', body: { quantity: p.dose } });
              await openEncounter(e.id);
            } catch (err) { alert(err.message); }
          },
        }) : null,
        p.status === 'active' && can('prescribe') ? el('button', {
          class: 'btn sm ghost', text: 'Cancel',
          onclick: async () => {
            const reason = prompt('Reason for cancelling this prescription?');
            if (!reason) return;
            try {
              await api(`/api/prescriptions/${p.id}/cancel`, { method: 'POST', body: { reason } });
              await openEncounter(e.id);
            } catch (err) { alert(err.message); }
          },
        }) : null)))
    : el('div', { class: 'muted', text: 'No prescriptions.' });

  const form = can('prescribe') ? el('form', {
    class: 'rx-form',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const drugCode = ev.target.drug.value.trim().split(' ')[0];
      try {
        const out = await api(`/api/encounters/${e.id}/prescriptions`, {
          method: 'POST',
          body: {
            drugCode,
            dose: ev.target.dose.value.trim() || undefined,
            frequency: ev.target.freq.value.trim() || undefined,
            durationDays: ev.target.days.value ? Number(ev.target.days.value) : null,
          },
        });
        if (out.warnings?.length) {
          const lines = out.warnings.map((w) => `${w.severity}: ${w.other_name} — ${w.effect}`);
          alert('Interaction warnings recorded — ' + lines.join('; '));
        }
        await openEncounter(e.id);
      } catch (err) { alert(err.message); }
    },
  },
    el('input', { name: 'drug', list: 'drug-options', placeholder: 'drug name or code', required: 'required', autocomplete: 'off', oninput: (ev) => lookupDrugs(ev.target.value) }),
    el('datalist', { id: 'drug-options' }),
    el('input', { name: 'dose', placeholder: 'dose' }),
    el('input', { name: 'freq', placeholder: 'frequency' }),
    el('input', { name: 'days', placeholder: 'days', type: 'number', min: '1' }),
    el('button', { class: 'btn sm', type: 'submit', text: 'Prescribe' })) : null;

  return el('section', { class: 'card' },
    el('h2', { text: `Prescriptions · ${rows.length}` }),
    list, form);
}

/* ---------------------------------------------------------------- billing */

const money = (cents) => ((cents ?? 0) / 100).toFixed(2);

function labCard(e) {
  if (!can('patient.read')) return el('span', {});
  const box = el('section', { class: 'card lab-card' },
    el('h2', {}, 'Laboratory & imaging ', el('span', { class: 'chip', text: 'worklist' })));
  box.append(el('div', { class: 'muted', text: 'Loading the worklist...' }));
  loadLab(box, e).catch((err) => {
    box.replaceChildren(el('h2', { text: 'Laboratory' }), el('div', { class: 'muted', text: err.message }));
  });
  return box;
}

async function loadLab(box, e) {
  const all = await api('/api/lab/worklist');
  const mine = all.filter((o) => o.encounter_id === e.id);
  const note = el('p', { class: 'hint', text: '' });
  const body = [el('h2', {}, 'Laboratory & imaging ', el('span', { class: 'chip', text: 'worklist' }))];

  if (mine.length === 0) body.push(el('p', { class: 'hint', text: 'No orders on this encounter.' }));

  for (const o of mine) {
    const row = el('div', { class: 'lab-row' },
      el('div', {},
        el('b', { text: o.label }),
        el('div', { class: 'hint', text: o.kind + ' - ' + o.status + ' - ' + (o.priority || 'routine') + (o.accession ? ' - ' + o.accession : '') })),
      el('div', { class: 'lab-actions' }));

    if (o.kind === 'lab') {
      if (o.status === 'ordered' && can('specimen.collect')) {
        const b = el('button', { class: 'btn tiny', type: 'button', text: 'Collect specimen' });
        b.addEventListener('click', async () => {
          try { await api('/api/orders/' + o.id + '/collect', { method: 'POST', body: { container: 'EDTA' } }); await loadLab(box, e); }
          catch (err) { note.textContent = err.message; }
        });
        row.lastChild.append(b);
      }
      if (can('result.enter') && (o.status === 'collected' || o.status === 'in_progress')) {
        const v = el('input', { class: 'vital-in', placeholder: 'value' });
        const go = el('button', { class: 'btn tiny', type: 'button', text: 'Result' });
        go.addEventListener('click', async () => {
          try {
            const r = await api('/api/orders/' + o.id + '/result', { method: 'POST', body: { value: Number(v.value) } });
            note.textContent = r.critical ? r.alert : 'Resulted: flag ' + r.flag;
            await loadLab(box, e);
          } catch (err) { note.textContent = err.message; }
        });
        row.lastChild.append(v, go);
      }
      if (o.results > 0) row.lastChild.append(el('span', { class: 'chip ' + (o.last_flag === 'critical' ? 'void' : 'paid'), text: 'resulted' }));
    }

    if (o.kind === 'imaging') {
      const existing = await api('/api/orders/' + o.id + '/radiology-reports');
      if (existing.length === 0 && can('result.enter')) {
        const imp = el('input', { class: 'vital-in wide', placeholder: 'impression' });
        const go = el('button', { class: 'btn tiny', type: 'button', text: 'Save report' });
        go.addEventListener('click', async () => {
          try {
            await api('/api/orders/' + o.id + '/radiology-reports', { method: 'POST', body: { impression: imp.value, findings: null } });
            note.textContent = 'Draft report saved.';
            await loadLab(box, e);
          } catch (err) { note.textContent = err.message; }
        });
        row.lastChild.append(imp, go);
      }
      for (const rep of existing) {
        const chip = el('span', { class: 'chip ' + (rep.status === 'final' ? 'paid' : 'open'), text: rep.status });
        row.lastChild.append(chip);
        if (rep.status === 'draft' && can('result.finalize')) {
          const f = el('button', { class: 'btn tiny', type: 'button', text: 'Finalize' });
          f.addEventListener('click', async () => {
            try { await api('/api/radiology-reports/' + rep.id + '/finalize', { method: 'POST', body: {} }); await loadLab(box, e); }
            catch (err) { note.textContent = err.message; }
          });
          row.lastChild.append(f);
        }
      }
    }
    body.push(row);
  }
  body.push(note);
  box.replaceChildren(...body);
}

function nursingCard(e) {
  if (!can('patient.read')) return el('span', {});
  const box = el('section', { class: 'card nursing-card' },
    el('h2', {}, 'Nursing ', el('span', { class: 'chip', text: 'obs' })));
  box.append(el('div', { class: 'muted', text: 'Loading observations...' }));
  loadNursing(box, e).catch((err) => {
    box.replaceChildren(el('h2', { text: 'Nursing' }), el('div', { class: 'muted', text: err.message }));
  });
  return box;
}

async function loadNursing(box, e) {
  const encId = e.id;
  const canRecord = can('nursing.record');
  const [vitals, fluids, tasks] = await Promise.all([
    api('/api/encounters/' + encId + '/vitals'),
    api('/api/encounters/' + encId + '/fluids'),
    api('/api/encounters/' + encId + '/tasks?status=pending'),
  ]);
  const note = el('p', { class: 'hint', text: '' });
  const head = el('h2', {}, 'Nursing ', el('span', { class: 'chip', text: 'obs' }));

  const scoreChip = vitals.score
    ? el('span', { class: 'chip ' + (vitals.score.level === 'high' ? 'void' : vitals.score.level === 'medium' ? 'open' : 'paid'),
                   text: 'NEWS2 ' + vitals.score.total + ' - ' + vitals.score.level })
    : el('span', { class: 'chip', text: 'no observations' });
  const body = [head, el('p', {}, el('b', { text: 'Early warning: ' }), scoreChip,
    vitals.score ? el('span', { class: 'hint', text: ' ' + vitals.score.escalation }) : null)];

  if (vitals.latest.length) {
    body.push(el('table', { class: 'bill-table' },
      el('thead', {}, el('tr', {}, ...['Sign', 'Value', 'Unit', 'Taken'].map((h) => el('th', { text: h })))),
      el('tbody', {}, vitals.latest.map((v) => el('tr', {},
        el('td', { text: v.code.toUpperCase() }),
        el('td', { class: 'n', text: String(v.value) }),
        el('td', { text: v.unit || '' }),
        el('td', { class: 'n', text: String(v.at).slice(11, 16) }))))));
  }

  body.push(el('p', { text: 'Fluid balance: ' + fluids.balance_ml + ' mL (in ' + fluids.intake_ml + ', out ' + fluids.output_ml + ')' }));

  if (canRecord) {
    const mk = (code, ph) => el('input', { name: code, placeholder: ph, class: 'vital-in' });
    const fields = [mk('rr', 'RR'), mk('spo2', 'SpO2'), mk('sbp', 'SBP'), mk('hr', 'HR'), mk('temp', 'Temp')];
    const o2 = el('input', { type: 'checkbox' });
    const cons = el('select', {}, ['alert', 'voice', 'pain', 'unresponsive'].map((c) => el('option', { value: c, text: c })));
    const form = el('form', { class: 'bill-form stack' }, el('div', { class: 'vital-row' }, ...fields),
      el('label', { class: 'hint' }, o2, ' on oxygen'), cons,
      el('button', { class: 'btn', type: 'submit', text: 'Record observations' }));
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const v = {};
      for (const f of fields) if (f.value !== '') v[f.name] = Number(f.value);
      note.textContent = 'Recording...';
      try {
        const r = await api('/api/encounters/' + encId + '/vitals', { method: 'POST', body: {
          vitals: v, onOxygen: o2.checked, consciousness: cons.value } });
        note.textContent = 'Recorded. NEWS2 ' + r.total + ' (' + r.level + ') - ' + r.escalation;
        await loadNursing(box, e);
      } catch (err) { note.textContent = err.message; }
    });
    body.push(form);

    const addFluid = (kind, amount) => api('/api/encounters/' + encId + '/fluids', { method: 'POST',
      body: { kind, amountMl: amount, route: kind === 'intake' ? 'iv' : 'urine' } })
      .then(() => loadNursing(box, e)).catch((err) => { note.textContent = err.message; });
    body.push(el('div', { class: 'sched-controls' },
      el('button', { class: 'btn tiny', type: 'button', text: '+250 mL in', onclick: () => addFluid('intake', 250) }),
      el('button', { class: 'btn tiny', type: 'button', text: '+250 mL out', onclick: () => addFluid('output', 250) })));
  }

  if (tasks.length) {
    body.push(el('h3', { class: 'ward-name', text: 'Open tasks (' + tasks.length + ')' }));
    for (const t of tasks) {
      body.push(el('div', { class: 'slot taken' },
        el('span', { class: 'slot-name', text: t.description }),
        el('span', { class: 'slot-time', text: (t.due_at || '').slice(11, 16) }),
        can('nursing.task') ? el('button', { class: 'btn tiny', type: 'button', text: 'Done',
          onclick: async () => {
            try { await api('/api/nursing-tasks/' + t.id + '/done', { method: 'POST', body: {} }); await loadNursing(box, e); }
            catch (err) { note.textContent = err.message; }
          } }) : null));
    }
  }
  body.push(note);
  box.replaceChildren(...body);
}

function wardBoardCard(e) {
  if (!can('admit.read')) return el('span', {});
  const box = el('section', { class: 'card ward-card' },
    el('h2', {}, 'Wards ', el('span', { class: 'chip', text: 'beds' })));
  box.append(el('div', { class: 'muted', text: 'Loading the bed board...' }));
  loadWardBoard(box, e).catch((err) => {
    box.replaceChildren(el('h2', { text: 'Wards' }), el('div', { class: 'muted', text: err.message }));
  });
  return box;
}

async function loadWardBoard(box, e) {
  const canManage = can('admit.manage');
  const wards = await api('/api/wards');
  const mine = await api('/api/admissions?status=admitted&patientId=' + state.patient.id);
  const myAdmission = mine[0] ?? null;
  const note = el('p', { class: 'hint', text: '' });
  const body = [el('h2', {}, 'Wards ', el('span', { class: 'chip', text: 'beds' }))];

  if (myAdmission) {
    body.push(el('p', { class: 'hint', text: 'Admitted in ' + myAdmission.ward_name + ' bed ' + myAdmission.bed_label + '.' }));
    if (canManage) {
      const out = el('button', { class: 'btn', type: 'button', text: 'Discharge ' + state.patient.given_name });
      out.addEventListener('click', async () => {
        note.textContent = 'Discharging...';
        try {
          await api('/api/admissions/' + myAdmission.id + '/discharge', { method: 'POST', body: { note: 'discharged from the chart' } });
          note.textContent = 'Discharged.';
          await loadWardBoard(box, e);
        } catch (err) { note.textContent = err.message; }
      });
      body.push(out);
    }
  }

  if (wards.length === 0) {
    body.push(el('p', { class: 'hint', text: 'No wards configured yet.' }));
  }

  for (const w of wards) {
    const grid = el('div', { class: 'slot-grid' });
    for (const bed of w.beds) {
      const taken = bed.admission_id != null;
      if (taken) {
        grid.append(el('div', { class: 'slot taken' },
          el('span', { class: 'slot-time', text: bed.label }),
          el('span', { class: 'slot-name', text: bed.patient_name + ' - ' + bed.mrn })));
      } else if (canManage && !myAdmission) {
        const b = el('button', { class: 'slot free', type: 'button' },
          el('span', { class: 'slot-time', text: bed.label }),
          el('span', { class: 'slot-name', text: 'free - admit here' }));
        b.addEventListener('click', async () => {
          note.textContent = 'Admitting...';
          try {
            await api('/api/admissions', { method: 'POST', body: {
              patientId: state.patient.id, bedId: bed.id, reason: 'admitted from the chart' } });
            note.textContent = 'Admitted to ' + w.ward.name + ' bed ' + bed.label + '.';
            await loadWardBoard(box, e);
          } catch (err) { note.textContent = err.message; }
        });
        grid.append(b);
      } else {
        grid.append(el('div', { class: 'slot free readonly' },
          el('span', { class: 'slot-time', text: bed.label }),
          el('span', { class: 'slot-name', text: 'free' })));
      }
    }
    body.push(el('h3', { class: 'ward-name', text: w.ward.name + ' (' + w.free + ' free)' }), grid);
  }
  body.push(note);
  box.replaceChildren(...body);
}

function claimsCard(e) {
  if (!can('claim.read')) return el('span', {});
  const box = el('section', { class: 'card claims-card' },
    el('h2', {}, 'Insurance ', el('span', { class: 'chip', text: 'claims' })));
  box.append(el('div', { class: 'muted', text: 'Loading claims…' }));
  loadClaims(box, e).catch((err) => {
    box.replaceChildren(el('h2', { text: 'Insurance' }), el('div', { class: 'muted', text: err.message }));
  });
  return box;
}

async function loadClaims(box, e) {
  const canManage = can('claim.manage');
  const claims = await api(`/api/claims?patientId=${state.patient.id}`);
  const plans = canManage ? await api('/api/insurance/plans') : [];

  const rows = claims.length === 0
    ? el('p', { class: 'hint', text: 'No claims for this patient.' })
    : el('table', { class: 'bill-table' },
      el('thead', {}, el('tr', {},
        ...['Claim', 'Status', 'Claimed', 'Approved', 'Patient share'].map((h) => el('th', { text: h })))),
      el('tbody', {}, claims.map((c) => el('tr', {},
        el('td', { text: `#${c.id}${c.plan_name ? ' · ' + c.plan_name : ''}` }),
        el('td', {}, el('span', { class: `chip ${c.status}`, text: c.status })),
        el('td', { class: 'n', text: money(c.total_claimed_cents) }),
        el('td', { class: 'n', text: money(c.total_approved_cents) }),
        el('td', { class: 'n', text: money(c.patient_share_cents) })))));

  const body = [el('h2', {}, 'Insurance ', el('span', { class: 'chip', text: 'claims' })), rows];

  if (canManage && plans.length) {
    const planSel = el('select', {}, plans.map((p2) => el('option', { value: p2.id,
      text: `${p2.payer_name} · ${p2.plan_name} (${p2.default_percent}%)` })));
    const note = el('p', { class: 'hint', text: '' });
    const create = el('button', { class: 'btn', type: 'submit', text: 'Create claim from invoice' });
    const invSel = el('select', {}, []);
    const invoices = state.patient.invoices ?? [];
    for (const inv of invoices) {
      invSel.append(el('option', { value: inv.id, text: `${inv.number} · ${money(inv.total_cents)}` }));
    }
    const form = el('form', { class: 'bill-form stack' }, planSel, invSel, create, note);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      note.textContent = 'Creating…';
      try {
        const claim = await api('/api/claims', { method: 'POST', body: {
          patientId: state.patient.id, invoiceId: Number(invSel.value), planId: Number(planSel.value) } });
        note.textContent = `Claim #${claim.id}: ${money(claim.total_approved_cents)} of ${money(claim.total_claimed_cents)} covered.`;
        await api(`/api/claims/${claim.id}/submit`, { method: 'POST', body: { payerRef: null } });
        await loadClaims(box, e);
      } catch (err) { note.textContent = err.message; }
    });
    body.push(form);
  } else if (canManage) {
    body.push(el('p', { class: 'hint', text: 'No insurance plan is configured, so nothing can be claimed.' }));
  }
  box.replaceChildren(...body);
}

function scheduleCard(e) {
  const box = el('section', { class: 'card schedule-card' },
    el('h2', {}, 'Schedule ', el('span', { class: 'chip', text: 'operations' })));
  box.append(el('div', { class: 'muted', text: 'Loading the schedule…' }));
  loadSchedule(box, e).catch((err) => {
    box.replaceChildren(el('h2', { text: 'Schedule' }), el('div', { class: 'muted', text: err.message }));
  });
  return box;
}

async function loadSchedule(box, e) {
  const canBook = can('appointment.book');
  const resources = await api('/api/resources');
  if (!resources.length) {
    box.replaceChildren(el('h2', {}, 'Schedule ',
      el('span', { class: 'chip', text: 'operations' })),
      el('p', { class: 'hint', text: 'No rooms are configured. An administrator sets them up under resources.' }));
    return;
  }

  const dayInput = el('input', { type: 'date', value: new Date().toISOString().slice(0, 10) });
  const resSel = el('select', { class: 'resource-pick' },
    resources.map((r) => el('option', { value: r.id, text: `${r.name} · ${r.kind}` })));
  const durSel = el('select', {}, [30, 45, 60].map((m) => el('option', { value: m, text: `${m} minutes` })));
  const grid = el('div', { class: 'slot-grid' });
  const note = el('p', { class: 'hint', text: '' });

  const daySheet = el('a', { href: '#', text: 'Print day sheet' });
  daySheet.addEventListener('click', (ev) => {
    ev.preventDefault();
    window.open(`/api/appointments/day-sheet?day=${dayInput.value}`, '_blank');
  });
  const csvLink = el('a', { href: '#', text: 'Export CSV' });
  csvLink.addEventListener('click', (ev) => {
    ev.preventDefault();
    window.location.href = `/api/appointments/export.csv?day=${dayInput.value}`;
  });

  box.replaceChildren(
    el('h2', {}, 'Schedule ', el('span', { class: 'chip', text: 'operations' })),
    el('form', { class: 'sched-controls' }, dayInput, resSel, durSel),
    grid, note,
    el('p', { class: 'hint' }, daySheet, ' · ', csvLink));

  async function refresh() {
    const day = dayInput.value;
    const resourceId = Number(resSel.value);
    grid.replaceChildren(el('div', { class: 'muted', text: 'Loading slots…' }));
    const [slotData, appts] = await Promise.all([
      api(`/api/resources/${resourceId}/slots?day=${day}`),
      api(`/api/appointments?day=${day}&resourceId=${resourceId}`),
    ]);
    if (slotData.closed) {
      grid.replaceChildren(el('div', { class: 'muted', text: `Closed: ${slotData.reason}.` }));
      note.textContent = '';
      return;
    }
    const bookedAt = new Map();
    for (const a of appts) if (a.status === 'booked') bookedAt.set(a.starts_at, a);

    const cells = [];
    for (const slot of slotData.slots) {
      const taken = bookedAt.get(slot.startsAt);
      if (taken) {
        cells.push(el('div', { class: 'slot taken' },
          el('span', { class: 'slot-time', text: slot.startsAt.slice(11, 16) }),
          el('span', { class: 'slot-name', text: `${taken.full_name} · ${taken.mrn}` }),
          canBook ? el('button', {
            class: 'btn tiny', type: 'button', text: 'Cancel',
            onclick: async () => {
              note.textContent = 'Cancelling…';
              try {
                await api(`/api/appointments/${taken.id}/cancel`, { method: 'POST', body: { note: 'cancelled in the schedule panel' } });
                note.textContent = 'Cancelled.';
                await refresh();
              } catch (err) { note.textContent = err.message; }
            },
          }) : null));
      } else {
        cells.push(canBook
          ? el('button', {
            class: 'slot free', type: 'button',
            onclick: async () => {
              note.textContent = 'Booking…';
              try {
                await api('/api/appointments', {
                  method: 'POST',
                  body: {
                    patientId: state.patient.id,
                    resourceId,
                    startsAt: slot.startsAt,
                    durationMinutes: Number(durSel.value),
                    reason: 'booked from the patient chart',
                  },
                });
                note.textContent = `Booked ${state.patient.given_name} at ${slot.startsAt.slice(11, 16)}.`;
                await refresh();
              } catch (err) { note.textContent = err.message; }
            },
          }, el('span', { class: 'slot-time', text: slot.startsAt.slice(11, 16) }), el('span', { class: 'slot-name', text: 'free' }))
          : el('div', { class: 'slot free readonly' },
            el('span', { class: 'slot-time', text: slot.startsAt.slice(11, 16) }),
            el('span', { class: 'slot-name', text: 'free' })));
      }
    }
    grid.replaceChildren(...cells);
    note.textContent = `${slotData.slots.length} slot(s) on ${day} for ${resSel.options[resSel.selectedIndex].text}.`;
  }

  dayInput.addEventListener('change', refresh);
  resSel.addEventListener('change', refresh);
  await refresh();
}

function billingCard(e) {
  const box = el('section', { class: 'card billing-card' },
    el('h2', {}, 'Billing ', el('span', { class: 'chip', text: 'finance' })));
  box.append(el('div', { class: 'muted', text: 'Loading invoices…' }));
  loadBilling(box, e).catch((err) => {
    box.replaceChildren(el('h2', { text: 'Billing' }), el('div', { class: 'muted', text: err.message }));
  });
  return box;
}

async function loadBilling(box, e) {
  const [invoices, prices] = await Promise.all([
    api(`/api/patients/${e.patient.id}/invoices`).catch(() => []),
    can('invoice.create') ? api('/api/prices').catch(() => []) : Promise.resolve([]),
  ]);

  const shiftBar = can('shift.open') ? await renderShiftBar() : null;

  const rows = invoices.map((inv) => el('div', { class: 'bill-row' },
    el('div', { class: 'bill-head' },
      el('strong', { text: inv.number }),
      el('span', { class: `chip ${inv.status === 'paid' ? 'open' : ''}`, text: inv.status }),
      el('span', { class: 'muted', text: `${inv.lines} line(s)` }),
      el('span', { class: 'bill-total', text: `${money(inv.total_cents)}` }),
      el('span', { class: 'muted', text: `bal ${money(inv.total_cents - inv.paid_cents)}` })),
    el('div', { class: 'row' },
      el('button', {
        class: 'btn sm ghost', text: 'Open',
        onclick: async () => {
          const inv2 = await api(`/api/invoices/${inv.id}`);
          const target = el('div', { class: 'bill-detail' });
          rows.replaceChildren(inv2.lines.length ? el('div', {}) : el('div', { class: 'muted', text: 'No lines' }));
          rows.append(invoiceDetail(inv2, e));
          void target;
        },
      }),
      el('button', {
        class: 'btn sm ghost', text: 'Print',
        onclick: () => window.open(`/api/invoices/${inv.id}/print`, '_blank', 'width=820,height=900'),
      }))));

  const createForm = can('invoice.create') ? el('form', {
    class: 'bill-form stack',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const qty = Number(ev.target.qty.value || 1);
      const priceCode = ev.target.tariff.value;
      if (!priceCode) return;
      try {
        await api('/api/invoices', {
          method: 'POST',
          body: {
            patientId: e.patient.id,
            encounterId: e.id,
            lines: [{ kind: 'service', priceCode, qty, discountCents: Number(ev.target.discount.value || 0) }],
          },
        });
        await openEncounter(e.id);
      } catch (err) { alert(err.message); }
    },
  },
    el('div', { class: 'row' },
      el('select', { name: 'tariff', required: 'required' },
        ...prices.map((p) => el('option', { value: p.code, text: `${p.code} · ${p.description} · ${money(p.unit_cents)}` }))),
      el('input', { name: 'qty', type: 'number', min: '1', value: '1', class: 'narrow' }),
      el('input', { name: 'discount', type: 'number', min: '0', placeholder: 'discount ¢', class: 'narrow' }),
      el('button', { class: 'btn sm', type: 'submit', text: 'New invoice' }))) : null;

  box.replaceChildren(
    el('h2', {}, 'Billing ', el('span', { class: 'chip', text: `${invoices.length}` })),
    shiftBar ?? el('span', {}),
    invoices.length ? el('div', { class: 'bill-list' }, ...rows.map((r) => (r.classList.contains('bill-detail-wrap') ? r : el('div', {}, r))))
      : el('div', { class: 'muted', text: 'No invoices for this patient.' }),
    createForm,
    el('div', { class: 'row' },
      can('report.read') ? el('a', { class: 'btn sm ghost', href: '#', text: 'Finance report', onclick: async (ev) => {
        ev.preventDefault();
        const rep = await api('/api/reports/finance');
        alert([`Gross taken: ${money(rep.totals.grossPaidCents)}`,
          `Refunded: ${money(rep.totals.refundedCents)}`,
          `Reversed: ${money(rep.totals.reversedCents)}`,
          `Credit notes: ${money(rep.totals.creditNotesCents)}`,
          `Net collected: ${money(rep.totals.netCollectedCents)}`,
          `Ledger reconciles with invoices: ${rep.reconciliation.matches ? 'yes' : `NO (${money(rep.reconciliation.differenceCents)})`}`].join('\n'));
      } }) : null));
}

function invoiceDetail(inv, e) {
  const lineRows = inv.lines.map((l) => el('tr', {},
    el('td', { text: l.description }),
    el('td', { class: 'n', text: String(l.qty) }),
    el('td', { class: 'n', text: money(l.unit_cents) }),
    el('td', { class: 'n', text: l.discount_cents ? `-${money(l.discount_cents)}` : '' }),
    el('td', { class: 'n', text: money(l.amount_cents) })));

  const paymentRows = (inv.payments ?? []).map((p) => el('tr', {},
    el('td', { text: fmtDate(p.received_at) }),
    el('td', { text: p.method }),
    el('td', { class: 'n', text: money(p.amount_cents) }),
    el('td', { text: p.taken_by_name ?? '' }),
    el('td', { class: 'row' },
      can('payment.reverse') ? el('button', {
        class: 'btn xs ghost', text: 'Reverse',
        onclick: async () => {
          const amount = prompt('Amount to reverse (cents)', String(p.amount_cents));
          if (!amount) return;
          const reason = prompt('Reason for the reversal?');
          if (!reason) return;
          try {
            await api(`/api/payments/${p.id}/reverse`, { method: 'POST', body: { amountCents: Number(amount), reason } });
            await openEncounter(e.id);
          } catch (err) { alert(err.message); }
        },
      }) : null,
      can('refund.issue') ? el('button', {
        class: 'btn xs ghost', text: 'Refund',
        onclick: async () => {
          const amount = prompt('Amount to refund (cents)', String(p.amount_cents));
          if (!amount) return;
          const method = prompt('Refund method (cash, card, transfer, insurance)', p.method);
          if (!method) return;
          const reason = prompt('Reason for the refund?');
          if (!reason) return;
          try {
            await api(`/api/payments/${p.id}/refund`, { method: 'POST', body: { amountCents: Number(amount), method, reason } });
            await openEncounter(e.id);
          } catch (err) { alert(err.message); }
        },
      }) : null)));

  const adjustRows = (inv.adjustments ?? []).map((a) => el('tr', { class: 'muted' },
    el('td', { text: fmtDate(a.at) }),
    el('td', { text: a.kind }),
    el('td', { class: 'n', text: `-${money(a.amount_cents)}` }),
    el('td', { text: a.reason })));

  const creditRows = (inv.creditNotes ?? []).map((c) => el('tr', {},
    el('td', { text: c.number }),
    el('td', { text: c.reason }),
    el('td', { class: 'n', text: money(c.amount_cents) })));

  const payForm = can('payment.take') && inv.status === 'open' ? el('form', {
    class: 'bill-form',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const key = `${inv.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        await api(`/api/invoices/${inv.id}/payments`, {
          method: 'POST',
          body: {
            amountCents: Number(ev.target.amount.value),
            method: ev.target.method.value,
            idempotencyKey: key,
            shiftId: state.shiftId ?? null,
          },
        });
        await openEncounter(e.id);
      } catch (err) { alert(err.message); }
    },
  },
    el('input', { name: 'amount', type: 'number', min: '1', placeholder: `balance ${money(inv.balance_cents)}`, value: String(inv.balance_cents || '') }),
    el('select', { name: 'method' }, ...['cash', 'card', 'transfer', 'insurance'].map((m) => el('option', { value: m, text: m }))),
    el('button', { class: 'btn sm', type: 'submit', text: 'Take payment' })) : null;

  const creditForm = can('creditnote.issue') && inv.status !== 'void' ? el('form', {
    class: 'bill-form',
    onsubmit: async (ev) => {
      ev.preventDefault();
      const reason = ev.target.reason.value.trim();
      if (!reason) return;
      try {
        const out = await api(`/api/invoices/${inv.id}/credit-notes`, {
          method: 'POST',
          body: { amountCents: Number(ev.target.amount.value), reason },
        });
        alert(`Credit note ${out.number} issued.`);
        await openEncounter(e.id);
      } catch (err) { alert(err.message); }
    },
  },
    el('input', { name: 'amount', type: 'number', min: '1', placeholder: 'credit cents' }),
    el('input', { name: 'reason', placeholder: 'reason' }),
    el('button', { class: 'btn sm ghost', type: 'submit', text: 'Credit note' })) : null;

  return el('div', { class: 'bill-detail' },
    el('table', { class: 'bill-table' },
      el('thead', {}, el('tr', {}, ...['Description', 'Qty', 'Unit', 'Discount', 'Amount'].map((h) => el('th', { text: h })))),
      el('tbody', {}, ...lineRows)),
    el('div', { class: 'row bill-summary' },
      el('span', { text: `Total ${money(inv.total_cents)}` }),
      el('span', { text: `Credited ${money(inv.credited_cents)}` }),
      el('span', { text: `Paid ${money(inv.paid_cents)}` }),
      el('span', { class: 'bill-total', text: `Balance ${money(inv.balance_cents)}` }),
      inv.payer_name ? el('span', { text: `Payer ${inv.payer_name} ${inv.payer_cover_pct}% = ${money(inv.payer_due_cents)} · patient ${money(inv.patient_due_cents)}` }) : null),
    paymentRows.length || adjustRows.length
      ? el('table', { class: 'bill-table' }, el('tbody', {}, ...paymentRows, ...adjustRows))
      : el('div', { class: 'muted', text: 'No payments yet.' }),
    creditRows.length ? el('table', { class: 'bill-table' }, el('tbody', {}, ...creditRows)) : null,
    payForm, creditForm);
}

async function renderShiftBar() {
  const bar = el('div', { class: 'shift-bar' });
  let mine = [];
  try { mine = await api('/api/shifts?mine=1'); } catch { mine = []; }
  const open = mine.find((s) => s.status === 'open');
  if (open) {
    state.shiftId = open.id;
    bar.append(
      el('span', { class: 'chip open', text: `shift #${open.id} open` }),
      el('span', { text: `float ${money(open.openingFloatCents)} · expected ${money(open.expectedCents)}` }),
      can('shift.close') ? el('button', {
        class: 'btn sm ghost', text: 'Close shift',
        onclick: async () => {
          const counted = prompt('Counted cash in the drawer (cents)', String(open.expectedCents));
          if (counted == null) return;
          try {
            const out = await api(`/api/shifts/${open.id}/close`, { method: 'POST', body: { countedCents: Number(counted) } });
            state.shiftId = null;
            alert(`Shift closed. Expected ${money(out.expectedCents)}, counted ${money(out.countedCents)}, variance ${money(out.varianceCents)}.`);
            renderChart();
          } catch (err) { alert(err.message); }
        },
      }) : null);
  } else {
    state.shiftId = null;
    bar.append(
      el('span', { class: 'muted', text: 'No shift open — payments will not be attributed to a drawer.' }),
      can('shift.open') ? el('button', {
        class: 'btn sm', text: 'Open shift',
        onclick: async () => {
          const float = prompt('Opening float (cents)', '0');
          if (float == null) return;
          try {
            await api('/api/shifts', { method: 'POST', body: { openingFloatCents: Number(float) } });
            renderChart();
          } catch (err) { alert(err.message); }
        },
      }) : null);
  }
  return bar;
}

function renderChart() {
  const chart = $('#chart');
  if (!state.encounter) {
    // A patient can be open with no encounter: the register allows selecting someone who has never
    // been seen. That is a patient view, not the empty state — the empty state is no patient at all.
    const p = state.patient;
    if (!p) {
      chart.replaceChildren(el('div', { class: 'empty' },
        el('h1', { text: 'Select a patient' }),
        el('p', { text: 'Search the register on the left, then open an encounter to review the chart.' })));
      return;
    }
    const canStart = can('encounter.create');
    const startBtn = el('button', { class: 'btn primary', type: 'button', text: 'Start an encounter' });
    startBtn.addEventListener('click', async () => {
      startBtn.disabled = true;
      try {
        const enc = await api('/api/encounters', { method: 'POST',
          body: { patientId: p.id, chiefComplaint: 'New presentation' } });
        await openEncounter(enc.id);
      } catch (err) {
        startBtn.disabled = false;
        alert(err.message);
      }
    });
    chart.replaceChildren(
      el('div', { class: 'chart-head' },
        el('h1', { text: p.given_name + ' ' + p.family_name }),
        el('span', { class: 'chip', text: p.mrn }),
        el('span', { class: 'chip', text: p.sex || '' })),
      el('div', { class: 'empty' },
        el('h2', { text: 'No encounter on this patient' }),
        el('p', { text: 'The patient record is open. Start an encounter to record observations, orders and notes.' }),
        canStart ? startBtn : el('p', { class: 'hint', text: 'Your role cannot open an encounter.' })));
    return;
  }
  const e = state.encounter;
  const p = e.patient;

  const head = el('section', { class: 'enc-head' },
    el('div', { class: 'enc-title' },
      el('h1', { text: `${p.given_name} ${p.family_name}` }),
      el('span', { class: 'mrn', text: p.mrn })),
    el('div', { class: 'enc-sub' },
      el('span', { text: p.age != null ? `${p.age} y` : 'age unknown' }),
      el('span', { text: p.sex ?? '' }),
      p.blood_group ? el('span', { text: `blood ${p.blood_group}` }) : null,
      e.location_name ? el('span', { text: e.location_name }) : null,
      e.practitioner_name ? el('span', { text: `seen by ${e.practitioner_name}` }) : null,
      el('span', { text: `arrived ${fmtDate(e.arrived_at)}` })),
    el('div', { class: 'badges' },
      el('span', { class: e.status === 'open' ? 'chip open' : 'chip', text: e.status }),
      el('span', { class: `chip triage${e.triage_level ?? ''}`, text: e.triage_level ? `triage ${e.triage_level}` : 'untriaged' }),
      el('span', { class: 'chip', text: e.kind }),
      ...e.allergies.map((a) => el('span', { class: 'chip allergy', text: `allergy: ${a.substance}` }))),
    e.chief_complaint ? el('div', { class: 'enc-cc' }, el('strong', { text: 'Chief complaint · ' }), e.chief_complaint) : null);

  const vitals = el('section', { class: 'card' },
    el('h2', { text: 'Latest vitals' }),
    e.vitals.length ? el('div', { class: 'vitals' }, ...e.vitals.map(vitalCard))
      : el('div', { class: 'muted', text: 'No observations recorded.' }));

  const dx = diagnosesCard(e);
  const documents = documentsCard(e);

  const notes = el('section', { class: 'card' },
    el('h2', { text: `Notes · ${e.notes.length}` }),
    el('div', { class: 'timeline' }, ...e.notes.map((n) =>
      el('div', { class: 'note', 'data-source': n.source },
        el('div', { class: 'note-head' },
          el('span', { class: 'note-kind', text: n.kind.replace('_', ' ') }),
          el('span', { text: n.author ?? 'system' }),
          el('span', { text: fmtDate(n.created_at) }),
          n.source === 'ai' ? el('span', { class: 'chip ai', text: 'AI-drafted · accepted' }) : null),
        el('div', { class: `note-body${n.source === 'ai' ? ' ai-text' : ''}`, text: n.body })))),
    can('note.create') ? el('form', {
      class: 'note-form',
      onsubmit: async (ev) => {
        ev.preventDefault();
        const body = ev.target.body.value.trim();
        if (!body) return;
        await api(`/api/encounters/${e.id}/notes`, { method: 'POST', body: { body, kind: 'progress' } });
        ev.target.reset();
        await openEncounter(e.id);
      },
    },
      el('textarea', { name: 'body', placeholder: 'Add a progress note…' }),
      el('div', { class: 'row' },
        el('button', { class: 'btn', type: 'submit', text: 'Save note' }),
        el('span', { class: 'hint', text: 'Notes are append-only; corrections are addenda.' })))
      : el('p', { class: 'hint', text: `Your role (${state.user?.role}) cannot add notes.` }));

  // One workspace at a time, chosen from the shell's navigation. The workspace is remembered on the
  // state object so moving between patients keeps the user where they were working.
  const groups = [
    { id: 'clinical', label: 'Clinical', cards: [vitals, ordersCard(e), prescriptionsCard(e), dx, notes, documents] },
    { id: 'nursing', label: 'Nursing & ward', cards: [nursingCard(e), wardBoardCard(e)] },
    { id: 'lab', label: 'Laboratory & imaging', cards: [labCard(e)] },
    { id: 'schedule', label: 'Scheduling', cards: [scheduleCard(e)] },
    { id: 'insurance', label: 'Insurance', cards: [claimsCard(e)] },
    { id: 'billing', label: 'Billing', cards: [billingCard(e)] },
  ];
  const active = groups.some((g) => g.id === state.workspace) ? state.workspace : 'clinical';
  const nav = el('nav', { class: 'ws-nav', role: 'tablist' }, groups.map((g) =>
    el('button', {
      class: 'ws-tab' + (g.id === active ? ' active' : ''),
      type: 'button',
      role: 'tab',
      'aria-selected': g.id === active ? 'true' : 'false',
      text: g.label,
      onclick: () => { state.workspace = g.id; renderChart(); },
    })));
  const panes = groups.map((g) => el('div', { class: 'ws-pane', 'data-ws': g.id },
    ...(g.id === active ? g.cards : [el('span', {})])));
  chart.replaceChildren(head, nav, ...panes);
}

async function openPatient(id) {
  state.patient = await api(`/api/patients/${id}`);
  renderPatients();
  const latest = state.patient.encounters?.[0];
  if (latest) await openEncounter(latest.id);
  else { state.encounter = null; renderChart(); renderAiPanel(); }
}

async function openEncounter(id) {
  state.encounter = await api(`/api/encounters/${id}`);
  state.patient = { ...(state.patient ?? {}), ...state.encounter.patient };
  renderChart();
  renderAiPanel();
  $('#draft').disabled = !can('ai.suggest');
}

/* ---------------------------------------------------------------- AI panel */

function renderAiPanel() {
  const body = $('#ai-body');
  const e = state.encounter;
  if (!e) {
    body.replaceChildren(el('p', { class: 'muted', text: 'Open an encounter to draft a summary. Suggestions are staged — nothing enters the chart until a physician accepts it.' }));
    return;
  }
  const pending = e.suggestions.filter((s) => s.status === 'proposed');
  const decided = e.suggestions.filter((s) => s.status !== 'proposed');
  const nodes = [];

  if (pending.length) for (const s of pending) nodes.push(suggestionCard(s));
  else nodes.push(el('p', { class: 'muted', text: 'No pending suggestion for this encounter. Draft one to review the model’s summary before it reaches the chart.' }));

  if (decided.length) {
    nodes.push(el('div', { class: 'card' },
      el('h2', { text: 'Decision history' }),
      ...decided.map((s) => el('div', { class: 'note', 'data-source': 'ai' },
        el('div', { class: 'note-head' },
          el('span', { class: 'note-kind', text: s.status }),
          el('span', { text: s.decided_by_name ?? '' }),
          el('span', { text: fmtDate(s.decided_at) })),
        el('div', { class: 'hint', text: `${s.provider}/${s.model}${s.note_id ? ` → note #${s.note_id}` : ''}` })))));
  }
  body.replaceChildren(...nodes);
}

function suggestionCard(s) {
  const actions = can('ai.decide')
    ? el('div', { class: 'sugg-actions' },
      el('button', { class: 'btn accept', text: 'Accept into chart', onclick: (ev) => decide(s.id, 'accepted', ev.target) }),
      el('button', { class: 'btn ghost reject', text: 'Reject', onclick: (ev) => decide(s.id, 'rejected', ev.target) }))
    : el('p', { class: 'hint', text: `Awaiting a physician: your role (${state.user?.role}) can draft but not sign clinical text.` });

  return el('article', { class: 'sugg' },
    el('div', { class: 'sugg-meta' },
      el('span', { class: 'chip ai', text: `${s.provider}/${s.model}` }),
      el('span', { class: 'chip', text: 'proposed' }),
      el('span', { class: 'muted', text: fmtDate(s.created_at) })),
    el('pre', { class: 'sugg-text', text: s.content }),
    actions,
    can('ai.decide') ? el('div', { class: 'sugg-note' },
      el('input', { type: 'text', placeholder: 'optional note for the audit trail', 'data-note': '1' })) : null);
}

async function refreshHealth() {
  const health = await api('/api/health');
  if (health.counts) {
    $('#ai-state').textContent = `${health.counts.patients}p · ${health.counts.encounters}e · ${health.counts.orders} orders · ${health.counts.suggestions} ai · ${health.counts.audit} audit`;
  }
  $('#ai-provider').textContent = `${health.ai.provider}${health.ai.model ? '/' + health.ai.model : ''}`;
}

async function decide(suggestionId, decision, button) {
  const card = button.closest('.sugg');
  const note = card?.querySelector('[data-note]')?.value?.trim() || null;
  const original = button.textContent;
  button.disabled = true;
  button.innerHTML = '<span class="spin"></span>';
  try {
    await api(`/api/suggestions/${suggestionId}/decision`, { method: 'POST', body: { decision, note } });
    const auditRows = await api(`/api/audit?entity=ai_suggestion&entityId=${suggestionId}&limit=20`);
    await openEncounter(state.encounter.id);
    await refreshHealth();
    const accept = auditRows.find((a) => a.action === 'ai.accept');
    $('#ai-body').prepend(el('div', { class: decision === 'accepted' ? 'okbox' : 'error' },
      decision === 'accepted'
        ? `Accepted into the chart as note #${accept ? JSON.parse(accept.detail).noteId : ''}. Audit trail:`
        : 'Rejected. Audit trail:',
      el('pre', { class: 'audit', text: auditRows.map((a) => `${a.at}  ${a.action}  ${a.actor_label ?? 'system'}`).join('\n') })));
  } catch (err) {
    card?.append(el('div', { class: 'error', text: `Could not record decision: ${err.message}` }));
    button.disabled = false;
    button.textContent = original;
  }
}

async function draft() {
  if (!state.encounter || state.busy) return;
  state.busy = true;
  const btn = $('#draft');
  btn.disabled = true;
  const original = btn.textContent;
  btn.innerHTML = '<span class="spin"></span> drafting…';
  try {
    await api(`/api/encounters/${state.encounter.id}/summary`, { method: 'POST', body: {} });
    await openEncounter(state.encounter.id);
    await refreshHealth();
  } catch (err) {
    const message = err.body?.error === 'missing_key'
      ? 'No API key is stored for this provider. Add one with: node ai/bin/vh.mjs key set <provider>'
      : err.message;
    $('#ai-body').prepend(el('div', { class: 'error', text: message }));
  } finally {
    btn.disabled = !can('ai.suggest');
    btn.textContent = original;
    state.busy = false;
  }
}

/* ---------------------------------------------------------------- boot */

async function startApp() {
  $('#auth').hidden = true;
  $('#app').hidden = false;
  $('#who-name').textContent = state.user.display_name;
  $('#who-role').textContent = `${state.user.role} · ${state.user.username}`;
  $('#draft').disabled = !can('ai.suggest');
  $('#audit-btn').hidden = !can('audit.read');
  await refreshHealth();
  if (state.user.must_change_password) { openPasswordModal(true); return; }
  await search('');
  const firstWithEncounter = state.patients.find((p) => p.encounter_count > 0);
  if (firstWithEncounter) await openPatient(firstWithEncounter.id);
}

async function boot() {
  $('#login-form').addEventListener('submit', signIn);
  $('#dashboard-btn')?.addEventListener('click', () => { state.workspace = null; renderDashboard(); });
  wireDevLogins();
  setTimeout(wireDevLogins, 1200);
  $('#mfa-submit').addEventListener('click', submitMfa);
  $('#mfa-code').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); submitMfa(); } });
  $('#mfa-recovery-toggle').addEventListener('click', () => {
    state.mfaRecovery = !state.mfaRecovery;
    $('#mfa-label').textContent = state.mfaRecovery ? 'Recovery code' : 'Verification code';
    $('#mfa-hint').textContent = state.mfaRecovery
      ? 'Enter one of the single-use recovery codes you saved.'
      : 'Enter the 6-digit code from your authenticator app.';
    $('#mfa-recovery-toggle').textContent = state.mfaRecovery ? 'Use authenticator code' : 'Use a recovery code';
    $('#mfa-code').value = '';
    $('#mfa-code').focus();
  });
  $('#logout').addEventListener('click', signOut);
  $('#password-btn').addEventListener('click', () => openPasswordModal(false));
  $('#audit-btn').addEventListener('click', () => openAuditModal(''));
  $('#modal-close').addEventListener('click', closeModal);
  $('#modal').addEventListener('click', (ev) => { if (ev.target.id === 'modal') closeModal(); });
  $('#draft').addEventListener('click', draft);

  let timer = null;
  $('#q').addEventListener('input', (ev) => {
    clearTimeout(timer);
    const value = ev.target.value;
    timer = setTimeout(() => search(value).catch((e) => { $('#qhint').textContent = e.message; }), 180);
  });

  try {
    const me = await api('/api/auth/me');
    state.user = me.user;
    state.permissions = me.permissions ?? [];
    // Verification hook: lets a test read the live permission set instead of inferring it from DOM.
    window.__vh = { state, can };
    // The chart may already have been rendered before permissions arrived; re-render so role-gated
    // controls (billing forms, shift bar) are not silently missing.
    if (state.encounter) renderChart();
    await startApp();
  } catch {
    showAuth('');
    loadDevHint();
  }
}

boot().catch((err) => {
  showAuth('Could not reach the server.');
  console.error(err);
});

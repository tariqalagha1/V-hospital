/**
 * Hospital-level departments.
 *
 * Each department reads the services directly and never requires a patient to be selected: a ward
 * sister needs the bed board, the laboratory needs its worklist, whoever runs purchasing needs orders.
 *
 * This module is deliberately standalone — plain DOM and fetch against the same origin, so it does not
 * depend on app.js internals. Read-only lists and hints are scaffolding; they are not operational
 * workspaces and are labelled as such in the interface.
 */

const $ = (sel) => document.querySelector(sel);
const chart = () => document.getElementById('chart');

const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    // a function under on* is a listener, not an attribute: setAttribute('onclick', fn) writes
    // "[object Function]" and CSP blocks inline handlers anyway, so the click would silently do nothing
    else if (typeof v === 'function' && k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== null && v !== undefined) node.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined) continue;
    node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return node;
};

async function getJSON(path) {
  const res = await fetch(path, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(path + ' → HTTP ' + res.status);
  return res.json();
}

/** Writes echo the CSRF token the server issued with the session cookie. */
async function postJSON(path, body) {
  const token = (document.cookie.split(';').map((c) => c.trim())
    .find((c) => c.startsWith('vh_csrf=')) ?? '').split('=')[1] ?? '';
  if (body && typeof body === 'object' && !Array.isArray(body) && !('idempotencyKey' in body)) {
    body = { ...body, idempotencyKey: (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`) };
  }
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', 'x-csrf-token': decodeURIComponent(token) },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || ('HTTP ' + res.status));
    err.body = data;
    throw err;
  }
  return data;
}

const money = (c) => '$' + ((c ?? 0) / 100).toFixed(2);
const head = (title, chip) => el('div', { class: 'chart-head' },
  el('h1', { text: title }),
  el('span', { class: 'chip', text: chip || new Date().toLocaleDateString() }));

const table = (headers, rows) => el('table', { class: 'bill-table' },
  el('thead', {}, el('tr', {}, ...headers.map((h) => el('th', { text: h })))),
  el('tbody', {}, ...rows.map((r) => el('tr', {}, ...r.map((c) => (c && c.nodeType
    // a cell may carry a control (input, button) rather than text — stringifying it would render
    // "[object HTMLSpanElement]" and silently lose the action
    ? el('td', {}, c)
    : el('td', { text: String(c ?? '') })))))));

const hint = (text, scaffold) => el('div', {},
  el('p', { class: 'hint', text }),
  scaffold ? el('p', { class: 'hint', text: 'Scaffolding — not yet an operational workspace.' }) : null);

/* ---------------------------------------------------------------- departments */

async function dashboard() {
  const [patients, wards, claims, finance, stock] = await Promise.all([
    getJSON('/api/patients?q=').catch(() => []),
    getJSON('/api/wards').catch(() => []),
    getJSON('/api/claims?status=submitted').catch(() => []),
    getJSON('/api/reports/finance').catch(() => null),
    getJSON('/api/stock?low=1').catch(() => []),
  ]);
  const list = Array.isArray(patients) ? patients : (patients.patients ?? []);
  const free = wards.reduce((s, w) => s + (w.free ?? 0), 0);
  const beds = wards.reduce((s, w) => s + (w.beds?.length ?? 0), 0);
  const tile = (label, value, sub) => el('div', { class: 'kpi' },
    el('div', { class: 'kpi-value', text: String(value) }),
    el('div', { class: 'kpi-label', text: label }),
    sub ? el('div', { class: 'kpi-hint', text: sub }) : null);
  chart().replaceChildren(head('Hospital status'),
    el('div', { class: 'kpi-grid' },
      tile('Patients registered', list.length, 'in the register'),
      tile('Beds free', free, beds + ' configured'),
      tile('Claims awaiting payer', claims.length, 'submitted, undecided'),
      tile('Net takings', money(finance?.netCents), 'gross ' + money(finance?.grossCents)),
      tile('Stock at reorder level', stock.length, 'needs replenishment')),
    el('p', { class: 'hint', text: 'Choose a department on the left, or select a patient for their chart.' }));
}

async function wards() {
  let selected = null;           // patient chosen for admission
  let transferring = null;       // admission being moved to another bed
  const status = el('p', { class: 'hint', id: 'ward-msg' });
  const boardWrap = el('div', { id: 'ward-board' });

  const search = el('input', { type: 'search', placeholder: 'Find patient by name or MRN', id: 'ward-q' });
  const hits = el('div', { class: 'row', id: 'ward-hits' });

  const load = async () => {
    const list = await getJSON('/api/wards').catch(() => []);
    if (!list.length) {
      boardWrap.replaceChildren(hint('No wards are configured yet.'));
      return;
    }
    boardWrap.replaceChildren(...list.map((w) => el('section', { class: 'card' },
      el('h2', {}, w.ward.name + ' '),
      el('span', { class: 'chip', text: (w.free ?? 0) + ' free of ' + w.beds.length }),
      el('div', { class: 'slot-grid' }, ...w.beds.map((b) => {
        const occupied = Boolean(b.admission_id);
        const action = occupied
          ? el('button', { class: 'btn ghost sm', type: 'button', text: 'Discharge',
            onclick: async (ev) => {
              ev.target.disabled = true;
              try {
                await postJSON('/api/admissions/' + b.admission_id + '/discharge', {});
                status.textContent = 'Discharged ' + (b.patient_name ?? '') + ' from ' + b.label;
                await load();
              } catch (err) { status.textContent = 'Discharge failed: ' + err.message; ev.target.disabled = false; }
            } })
          : el('button', { class: 'btn primary sm', type: 'button', text: transferring ? 'Move here' : 'Admit',
            onclick: async (ev) => {
              ev.target.disabled = true;
              try {
                if (transferring) {
                  await postJSON('/api/admissions/' + transferring + '/transfer', { bedId: b.id });
                  status.textContent = 'Transferred to ' + b.label;
                  transferring = null;
                } else if (selected) {
                  await postJSON('/api/admissions', { patientId: selected.id, bedId: b.id });
                  status.textContent = 'Admitted ' + selected.mrn + ' to ' + b.label;
                  selected = null;
                  hits.replaceChildren();
                  search.value = '';
                } else {
                  status.textContent = 'Choose a patient, or press Transfer on an occupied bed.';
                  ev.target.disabled = false;
                  return;
                }
                await load();
              } catch (err) {
                const code = err.body?.error;
                status.textContent = code === 'bed_occupied' ? 'That bed is already taken'
                  : code === 'already_admitted' ? 'That patient is already an inpatient'
                    : 'Failed: ' + (code || err.message);
                ev.target.disabled = false;
              }
            } });

        return el('div', { class: 'slot ' + (occupied ? 'taken' : 'free') },
          el('span', { class: 'slot-time', text: b.label }),
          el('span', { class: 'slot-name', text: occupied ? (b.patient_name + ' · ' + b.mrn) : 'free' }),
          action,
          occupied ? el('button', { class: 'btn ghost sm', type: 'button', text: 'Transfer',
            onclick: async () => { transferring = b.admission_id;
              status.textContent = 'Now choose the bed to move ' + (b.patient_name ?? '') + ' into.';
              // the board has to be redrawn, otherwise the free beds still offer Admit and the transfer
              // can never be completed
              await load(); } }) : null);
      })))));
  };

  search.addEventListener('input', async (ev) => {
    const q = ev.target.value.trim();
    if (q.length < 2) { hits.replaceChildren(); return; }
    const found = await getJSON('/api/patients?q=' + encodeURIComponent(q)).catch(() => []);
    hits.replaceChildren(...found.slice(0, 5).map((p) => el('button', {
      class: 'btn ghost sm', type: 'button', text: p.given_name + ' ' + p.family_name + ' · ' + p.mrn,
      onclick: () => { selected = p; transferring = null; status.textContent = 'Patient ' + p.mrn + ' selected — choose a free bed.'; },
    })));
  });

  chart().replaceChildren(head('Wards & beds'),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Admit a patient' }), search),
      el('label', { class: 'field' }, el('span', { text: 'Status' }), status)),
    hits, boardWrap, nursingCard(), materialsCard());
  await load();
}

async function worklist(kind, title) {
  const status = el('p', { class: 'hint', id: 'wl-msg' });
  const wrap = el('div', { id: 'wl-list' });

  const load = async () => {
    const rows = await getJSON('/api/lab/worklist?kind=' + kind).catch(() => []);
    if (!rows.length) { wrap.replaceChildren(hint('Nothing on the worklist.')); return; }
    wrap.replaceChildren(table(['Order', 'Patient', 'Priority', 'Status', 'Specimen', 'Specimen check', 'Result'], rows.map((o) => {
      const ready = o.status === 'collected';
      const value = el('input', { type: 'text', placeholder: 'value', style: 'width:74px' });
      // collection is the step the worklist was missing: without it nothing can reach 'collected'
      // an order with no specimen yet is collected by creating one: that is the step this worklist lacked
      const collect = (!ready)
        ? el('button', { class: 'btn ghost sm', type: 'button', text: 'Collect',
            onclick: async (ev) => {
              ev.target.disabled = true;
              try {
                if (o.specimen_id) await postJSON('/api/specimens/' + o.specimen_id + '/events', { kind: 'collected' });
                else await postJSON('/api/orders/' + o.id + '/collect', {});
                status.textContent = 'Collected ' + (o.accession ?? 'specimen') + ' for ' + o.label;
                await load();
              } catch (err) {
                const code = err.body?.error;
                status.textContent = code === 'forbidden' ? 'Your role cannot collect specimens'
                  : 'Collect failed: ' + (code || err.message);
                ev.target.disabled = false;
              }
            } })
        : null;
      const reject = o.specimen_id && o.specimen_status !== 'rejected'
        ? el('button', { class: 'btn ghost sm', type: 'button', text: 'Reject', id: 'sp-reject-' + o.specimen_id,
            onclick: async () => {
              const reason = window.prompt('Why is specimen ' + (o.accession ?? o.specimen_id) + ' rejected?');
              if (!reason) { status.textContent = 'A rejection needs a reason.'; return; }
              try {
                await postJSON('/api/specimens/' + o.specimen_id + '/events', { kind: 'rejected', note: reason });
                status.textContent = 'Rejected ' + (o.accession ?? o.specimen_id) + ' — ' + reason;
                await load();
              } catch (err) {
                status.textContent = 'Reject failed: ' + (err.body?.error || err.message);
              }
            } })
        : (o.specimen_status === 'rejected' ? el('span', { class: 'chip', text: 'rejected' }) : null);

      return [o.label, o.patient_name + ' · ' + o.mrn, o.priority, o.status, o.accession ?? '—', reject,
        ready
          ? el('span', { class: 'row' }, value,
            el('button', { class: 'btn primary sm', type: 'button', text: 'Save',
              onclick: async (ev) => {
                if (!value.value.trim()) { status.textContent = 'Enter a value first.'; return; }
                ev.target.disabled = true;
                try {
                  const numeric = Number(value.value);
                  await postJSON('/api/orders/' + o.id + '/results', Number.isFinite(numeric) && value.value.trim() !== ''
                    ? { valueNum: numeric, finalize: true }
                    : { valueText: value.value.trim(), finalize: true });
                  status.textContent = 'Result saved for ' + o.label;
                  await load();
                } catch (err) { status.textContent = 'Result refused: ' + (err.body?.error || err.message); ev.target.disabled = false; }
              } }))
          : el('span', { class: 'row' }, collect,
              el('span', { class: 'hint', text: o.results ? o.results + ' resulted' : 'awaiting specimen' }))];
    })));
  };

  chart().replaceChildren(head(title), wrap, status);
  await load();
}

async function pharmacy() {
  const status = el('p', { class: 'hint', id: 'pharm-msg' });
  const worklist = el('div', { id: 'pharm-worklist' });
  const wrap = el('div', { id: 'pharm-list' });
  const expiredWrap = el('div', { id: 'pharm-expired' });
  const takeWrap = el('div', { id: 'pharm-take' });
  const takeValue = el('span', { class: 'hint', id: 'pharm-valuation', text: '' });
  let take = null;

  const loadWorklist = async () => {
    const rows = await getJSON('/api/prescriptions/pending').catch(() => []);
    if (!rows.length) { worklist.replaceChildren(hint('No prescriptions awaiting dispensing.')); return; }
    worklist.replaceChildren(table(['Patient', 'Drug', 'Prescribed', 'Dispensed', 'Remaining', 'Check', 'Dispense'],
      rows.map((r) => {
        const units = el('input', { type: 'number', min: '1', max: String(r.remaining), value: String(r.remaining), style: 'width:70px' });
        const verify = r.verified_at
          ? el('span', { class: 'chip', id: 'rx-verified-' + r.id, text: 'verified' })
          : el('button', { class: 'btn ghost sm', type: 'button', text: r.is_controlled ? 'Verify' : 'Verify',
              id: 'rx-verify-' + r.id,
              onclick: async (ev) => {
                ev.target.disabled = true;
                try {
                  await postJSON('/api/prescriptions/' + r.id + '/verify', {});
                  status.textContent = 'Verified prescription ' + r.id + ' (' + r.drug_name + ')';
                  await loadWorklist();
                } catch (err) {
                  status.textContent = err.body?.error === 'already_verified'
                    ? 'Refused: already verified by someone else'
                    : 'Refused: ' + (err.body?.error || err.message);
                  ev.target.disabled = false;
                }
              } });
        return [r.patient_name + ' · ' + r.mrn, r.drug_name + ' ' + (r.strength ?? '') +
            (r.is_controlled ? ' · controlled' : ''),
          String(r.quantity_units ?? '—'), String(r.dispensed_units ?? 0), String(r.remaining), verify,
          el('span', { class: 'row' }, units,
            el('button', { class: 'btn primary sm', type: 'button', text: 'Dispense', id: 'rx-dispense-' + r.id,
              onclick: async (ev) => {
                ev.target.disabled = true;
                try {
                  const out = await postJSON('/api/prescriptions/' + r.id + '/dispense', { units: Number(units.value) });
                  status.textContent = 'Dispensed ' + units.value + ' × ' + r.drug_name + ' — ' + out.status;
                  await loadWorklist(); await loadStock();
                } catch (err) {
                  const code = err.body?.error;
                  status.textContent = code === 'verification_required' ? 'Refused: verify the prescription before dispensing'
                    : code === 'expired_batch' ? 'Refused: that stock is expired and must be written off'
                    : code === 'insufficient_stock' ? 'Refused: not enough stock on the shelf'
                      : code === 'exceeds_prescribed' ? 'Refused: more than the prescription allows'
                        : 'Refused: ' + (code || err.message);
                  ev.target.disabled = false;
                }
              } }))];
      })));
  };

  const loadExpired = async () => {
    const rows = await getJSON('/api/stock/expired').catch(() => []);
    if (!rows.length) { expiredWrap.replaceChildren(hint('No expired batches on hand.')); return; }
    expiredWrap.replaceChildren(table(['Drug', 'Lot', 'Expired', 'Units', 'Write off'],
      rows.map((b) => [b.drug_name, b.lot, b.expires_on, b.qty,
        el('button', { class: 'btn ghost sm', type: 'button', text: 'Write off',
          onclick: async () => {
            const reason = window.prompt('Reason for writing off ' + b.qty + ' × ' + b.drug_name + ' (' + b.lot + ')?');
            if (!reason) return;
            try {
              const out = await postJSON('/api/stock/expired/writeoff', { drugCode: b.drug_code, lot: b.lot, reason });
              status.textContent = 'Wrote off ' + out.units + ' unit(s) of ' + b.drug_name;
              await loadExpired(); await loadStock();
            } catch (err) { status.textContent = 'Write-off refused: ' + (err.body?.error || err.message); }
          } })])));
  };

  const loadStock = async () => {
    const rows = await getJSON('/api/stock').catch(() => []);
    if (!rows.length) { wrap.replaceChildren(hint('No stock items yet.')); return; }
    wrap.replaceChildren(table(['Drug', 'On hand', 'Reorder at', 'Batches', 'Adjust'],
      rows.map((r) => [r.name, r.on_hand, r.reorder_level, r.batch_qty,
        el('button', { class: 'btn ghost sm', type: 'button', text: 'Adjust',
          onclick: async () => {
            const units = window.prompt('Units to add (negative removes) for ' + r.name + ':');
            if (!units) return;
            const reason = window.prompt('Reason for the adjustment:');
            if (!reason) return;
            try {
              await postJSON('/api/stock/adjustment', { drugCode: r.code, units: Number(units), reason });
              status.textContent = 'Adjusted ' + r.name + ' by ' + units;
              await loadStock();
            } catch (err) { status.textContent = 'Adjustment refused: ' + (err.body?.error || err.message); }
          } })])));
  };

  const drawTake = () => {
    if (!take) {
      takeWrap.replaceChildren(hint('No count open. Start one to snapshot the expected balance of every item.'));
      return;
    }
    const inputs = new Map();
    const rows = take.lines.map((l) => {
      const input = el('input', { type: 'number', min: '0', step: '1', name: 'count' });
      input.value = l.countedUnits === null ? '' : String(l.countedUnits);
      inputs.set(l.drugCode, input);
      return [l.name || l.drugCode, String(l.expectedUnits), input,
        l.varianceUnits === null ? '—' : (l.varianceUnits > 0 ? '+' : '') + l.varianceUnits];
    });
    const resyncBtn = el('button', { class: 'btn ghost', type: 'button', id: 'take-resync', text: 'Resync to current stock',
    onclick: async () => {
      // stock can move while the sheet is open (a delivery, a dispense). Re-baselining keeps the count as
      // history and sends the drifted lines back to be recounted — it never replaces the count with the balance.
      const reason = window.prompt('Why is ' + take.reference + ' being re-baselined? (the counts are kept as history)');
      if (!reason) return;
      try {
        take = await postJSON('/api/stock-takes/' + take.id + '/resync', { reason });
        const need = take.needsRecount ?? [];
        status.textContent = need.length
          ? 'Resynced ' + take.reference + ' — recount ' + need.length + ' item(s) before posting'
          : 'Resynced ' + take.reference + ' — nothing had moved';
        drawTake();
      } catch (err) { status.textContent = 'Resync refused: ' + (err.body?.error || err.message); }
    } });
  const postBtn = el('button', { class: 'btn primary', type: 'button', id: 'take-post', text: 'Post variances',
      onclick: async () => {
        try {
          for (const [code, input] of inputs) {
            if (input.value !== '') {
              await postJSON('/api/stock-takes/' + take.id + '/lines', { drugCode: code, countedUnits: Number(input.value) });
            }
          }
          const posted = await postJSON('/api/stock-takes/' + take.id + '/post', {});
          status.textContent = 'Posted ' + posted.reference + ' — ' + posted.lines.length + ' items, net variance ' + posted.varianceUnits;
          take = posted;
          drawTake();
          await loadStock();
          loadValuation();
        } catch (err) {
          status.textContent = 'Post refused: ' + (err.body?.error || err.message);
        }
      } });
    takeWrap.replaceChildren(
      el('p', { class: 'hint', id: 'take-status', text: take.reference + ' · ' + take.status + ' · counted ' + take.counted + '/' + take.total }),
      table(['Item', 'Expected', 'Counted', 'Variance'], rows),
      el('div', { class: 'row' }, postBtn, resyncBtn));
  };

  const startTake = el('button', { class: 'btn ghost', type: 'button', id: 'take-open', text: 'Start a stock count',
    onclick: async () => {
      try {
        take = await postJSON('/api/stock-takes', { note: 'count from the pharmacy screen' });
        status.textContent = 'Opened ' + take.reference + ' with ' + take.lines.length + ' lines';
        drawTake();
      } catch (err) { status.textContent = 'Could not open a count: ' + (err.body?.error || err.message); }
    } });

  const loadValuation = () => {
    getJSON('/api/stock/valuation').then((v) => {
      takeValue.textContent = 'Stock value ' + (v.totalValueCents / 100).toFixed(2) + ' · ' + v.uncostedItems + ' item(s) with no cost';
    }).catch(() => {});
  };

    const openDrug = el('input', { type: 'text', id: 'open-drug', placeholder: 'drug code', style: 'width:120px' });
  const openLot = el('input', { type: 'text', id: 'open-lot', placeholder: 'lot', style: 'width:100px' });
  const openExp = el('input', { type: 'date', id: 'open-exp' });
  const openQty = el('input', { type: 'number', min: '1', id: 'open-qty', placeholder: 'qty', style: 'width:80px' });
  const openCost = el('input', { type: 'number', min: '0', id: 'open-cost', placeholder: 'cost c', style: 'width:100px' });
  const openMsg = el('p', { class: 'hint', id: 'open-msg' });
  const openGo = el('button', { class: 'btn primary sm', type: 'button', text: 'Record opening stock', id: 'open-go',
    onclick: async (ev) => {
      ev.target.disabled = true;
      try {
        const out = await postJSON('/api/stock/opening', { lines: [{
          drugCode: openDrug.value.trim(), lot: openLot.value.trim(), expiresOn: openExp.value || null,
          qty: Number(openQty.value), unitCostCents: Number(openCost.value),
        }] });
        openMsg.textContent = 'Opened ' + out.lines + ' lot(s) worth ' + money(out.totalCostCents);
        await loadStock();
      } catch (err) {
        const code = err.body?.error;
        openMsg.textContent = code === 'opening_not_empty' ? 'Refused: that drug already has stock — record a receipt'
          : code === 'unknown_drug' ? 'Refused: not in the catalogue'
            : 'Refused: ' + (code || err.message);
      }
      ev.target.disabled = false;
    } });
  const openingCard = el('section', { class: 'card', id: 'opening-card' },
    el('h2', { text: 'Opening stock' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Drug' }), openDrug),
      el('label', { class: 'field' }, el('span', { text: 'Lot' }), openLot),
      el('label', { class: 'field' }, el('span', { text: 'Expires' }), openExp),
      el('label', { class: 'field' }, el('span', { text: 'Qty' }), openQty),
      el('label', { class: 'field' }, el('span', { text: 'Unit cost' }), openCost)),
    openGo, openMsg);

chart().replaceChildren(head('Pharmacy'),
    el('h2', { text: 'Awaiting dispensing' }), worklist,
    el('h2', { text: 'Expired batches' }), expiredWrap,
    el('h2', { text: 'Stock' }), wrap,
    el('h2', { text: 'Stock take' }), el('div', { class: 'row' }, startTake, takeValue), takeWrap,
    status, openingCard);
  await Promise.all([loadWorklist(), loadExpired(), loadStock()]);
  drawTake();
  loadValuation();
}

async function billing() {
  const payStatus = el('p', { class: 'hint', id: 'pay-msg' });
  const invoiceWrap = el('div', { id: 'bill-invoices' });

  const loadInvoices = async () => {
    const all = await getJSON('/api/invoices').catch(() => []);
    const rows = (Array.isArray(all) ? all : all.invoices ?? []).filter((i) => i.status !== 'void');
    if (!rows.length) { invoiceWrap.replaceChildren(hint('No invoices yet.')); return; }

    const detail = async (id) => getJSON('/api/invoices/' + id).catch(() => null);

    const refund = (i) => el('button', { class: 'btn ghost sm', type: 'button', text: 'Refund',
      onclick: async (ev) => {
        // a refund gives money back against a payment that was actually taken; it is not a credit note
        const info = await detail(i.id);
        const payments = (info?.payments ?? []).filter((p) => p.kind !== 'refund' && p.kind !== 'reversal');
        const last = payments[payments.length - 1];
        if (!last) { payStatus.textContent = 'Nothing to refund on invoice ' + i.id; return; }
        const asked = window.prompt('Refund amount in cents (max ' + last.amount_cents + ')', String(last.amount_cents));
        if (asked === null) return;
        // the service refuses an unexplained reversal, and it is right to: money leaving needs a reason
        const reason = window.prompt('Reason for the refund');
        if (!reason) { payStatus.textContent = 'A refund needs a reason.'; return; }
        ev.target.disabled = true;
        try {
          await postJSON('/api/payments/' + last.id + '/refund', { amountCents: Number(asked), method: 'cash', reason });
          payStatus.textContent = 'Refunded ' + money(Number(asked)) + ' against payment ' + last.id;
          await loadInvoices();
        } catch (err) {
          payStatus.textContent = 'Refund refused: ' + (err.body?.error || err.message);
          ev.target.disabled = false;
        }
      } });

    const credit = (i) => el('button', { class: 'btn ghost sm', type: 'button', text: 'Credit note',
      onclick: async (ev) => {
        // a credit note reduces what is owed; no money moves
        const asked = window.prompt('Credit note amount in cents');
        if (asked === null || asked === '') return;
        const reason = window.prompt('Reason for the credit note');
        if (!reason) { payStatus.textContent = 'A credit note needs a reason.'; return; }
        ev.target.disabled = true;
        try {
          const out = await postJSON('/api/invoices/' + i.id + '/credit-notes', { amountCents: Number(asked), reason });
          payStatus.textContent = 'Credit note ' + (out.number ?? out.id ?? '') + ' for ' + money(Number(asked)) + ' — no money moved';
          await loadInvoices();
        } catch (err) {
          payStatus.textContent = 'Credit note refused: ' + (err.body?.error || err.message);
          ev.target.disabled = false;
        }
      } });

    invoiceWrap.replaceChildren(table(['Invoice', 'Patient', 'Total', 'Paid', 'Balance', 'Status', 'Actions'],
      rows.map((i) => {
        const balance = i.total_cents - (i.paid_cents ?? 0) - (i.credited_cents ?? 0);
        const pay = (i.status !== 'paid' && balance > 0)
          ? el('button', { class: 'btn primary sm', type: 'button', text: 'Take payment',
              onclick: async (ev) => {
                const asked = window.prompt('Amount in cents (blank = full balance)');
                const amountCents = asked === null || asked === '' ? balance : Number(asked);
                ev.target.disabled = true;
                try {
                  const out = await postJSON('/api/invoices/' + i.id + '/payments', {
                    amountCents, method: 'cash', idempotencyKey: 'ui-' + i.id + '-' + Date.now() + '-' + Math.random().toString(36).slice(2) });
                  payStatus.textContent = out.deposit
                    ? 'Paid ' + money(out.deposit.amount_cents) + ' — deposited to ' + out.deposit.account_id
                    : 'Paid ' + money(amountCents) + ' — ' + (out.unbanked_reason ?? 'not deposited');
                  await loadInvoices();
                } catch (err) {
                  payStatus.textContent = 'Refused: ' + (err.body?.error || err.message);
                  ev.target.disabled = false;
                }
              } })
          : el('span', { class: 'hint', text: 'settled' });
        return [String(i.id), i.patient_name ?? ('#' + i.patient_id), money(i.total_cents), money(i.paid_cents ?? 0),
          money(balance), i.status, el('span', { class: 'row' }, pay, refund(i), credit(i))];
      })));
  };

  const [reports, claims] = await Promise.all([
    getJSON('/api/reports/finance').catch(() => null),
    getJSON('/api/claims').catch(() => []),
  ]);
  const billEnc = el('input', { type: 'number', min: '1', id: 'bill-enc', placeholder: 'encounter #', style: 'width:120px' });
  const billPick = el('select', { id: 'bill-item', style: 'min-width:280px' });
  const billQty = el('input', { type: 'number', min: '1', value: '1', id: 'bill-qty', style: 'width:70px' });
  const billMsg = el('p', { class: 'hint', id: 'bill-msg' });
  const billGo = el('button', { class: 'btn primary sm', type: 'button', text: 'Bill encounter', id: 'bill-go',
    onclick: async (ev) => {
      ev.target.disabled = true;
      try {
        const out = await postJSON('/api/encounters/' + Number(billEnc.value) + '/invoice',
          { items: [{ code: billPick.value, qty: Number(billQty.value) || 1 }] });
        billMsg.textContent = 'Billed ' + out.number + ' — ' + money(out.total_cents);
        await loadInvoices();
      } catch (err) {
        const code = err.body?.error;
        billMsg.textContent = code === 'already_billed' ? 'Refused: that tariff is already on an invoice for this encounter'
          : code === 'unknown_tariff' ? 'Refused: not on the price list'
            : 'Refused: ' + (code || err.message);
      }
      ev.target.disabled = false;
    } });
  getJSON('/api/tariffs').then((rows) => {
    billPick.replaceChildren(...rows.map((t) => el('option', { value: t.code,
      text: t.description + ' — ' + money(t.unit_cents) })));
  }).catch(() => {});

  const tarCode = el('input', { type: 'text', id: 'tar-code', placeholder: 'code', style: 'width:130px' });
  const tarDesc = el('input', { type: 'text', id: 'tar-desc', placeholder: 'description', style: 'width:220px' });
  const tarKind = el('select', { id: 'tar-kind' },
    ...['service', 'order', 'drug'].map((k) => el('option', { value: k, text: k })));
  const tarPrice = el('input', { type: 'number', min: '0', id: 'tar-price', placeholder: 'price c', style: 'width:110px' });
  const tarMsg = el('p', { class: 'hint', id: 'tar-msg' });
  const tarGo = el('button', { class: 'btn ghost sm', type: 'button', text: 'Save tariff', id: 'tar-go',
    onclick: async (ev) => {
      ev.target.disabled = true;
      try {
        const out = await postJSON('/api/tariffs', { code: tarCode.value.trim(), description: tarDesc.value.trim() || null,
          kind: tarKind.value, unitCents: Number(tarPrice.value) });
        tarMsg.textContent = 'Saved ' + out.code + ' at ' + money(out.unit_cents);
        const rows = await getJSON('/api/tariffs');
        billPick.replaceChildren(...rows.map((t) => el('option', { value: t.code,
          text: t.description + ' — ' + money(t.unit_cents) })));
      } catch (err) {
        const code = err.body?.error;
        tarMsg.textContent = code === 'forbidden' ? 'Your role cannot manage tariffs'
          : 'Refused: ' + (code || err.message);
      }
      ev.target.disabled = false;
    } });

  chart().replaceChildren(head('Billing & insurance'),
    el('h2', { text: 'Bill an encounter from the price list' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Encounter' }), billEnc),
      el('label', { class: 'field' }, el('span', { text: 'Tariff' }), billPick),
      el('label', { class: 'field' }, el('span', { text: 'Quantity' }), billQty)),
    billGo, billMsg,
    el('h2', { text: 'Price list' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Code' }), tarCode),
      el('label', { class: 'field' }, el('span', { text: 'Description' }), tarDesc),
      el('label', { class: 'field' }, el('span', { text: 'Kind' }), tarKind),
      el('label', { class: 'field' }, el('span', { text: 'Price' }), tarPrice)),
    tarGo, tarMsg,
    el('h2', { text: 'Open invoices' }), invoiceWrap, payStatus,
    table(['Measure', 'Amount'], [
      ['Gross takings', money(reports?.grossCents)],
      ['Refunded', money(reports?.refundedCents)],
      ['Reversed', money(reports?.reversedCents)],
      ['Credited', money(reports?.creditedCents)],
      ['Net', money(reports?.netCents)],
    ]),
    el('h2', { text: 'Claims' }),
    claims.length
      ? table(['Claim', 'Status', 'Claimed', 'Approved', 'Patient share'],
        claims.map((c) => ['#' + c.id, c.status, money(c.total_claimed_cents), money(c.total_approved_cents), money(c.patient_share_cents)]))
      : hint('No claims recorded.'),
    el('p', { class: 'hint' }, el('a', { href: '/api/exports/finance.csv', text: 'Download finance CSV' })));
  await loadInvoices();
}

async function procurement() {
  const status = el('p', { class: 'hint', id: 'po-msg' });
  const supplierWrap = el('div', { id: 'po-suppliers' });
  const wrap = el('div', { id: 'po-list' });
  let suppliers = [];

  const supplierOption = (s) => el('option', { value: String(s.id), text: s.name + ' (' + s.code + ')' });

  const loadSuppliers = async () => {
    suppliers = await getJSON('/api/suppliers').catch(() => []);
    if (!suppliers.length) { supplierWrap.replaceChildren(hint('No suppliers yet — add one below.')); }
    else {
      supplierWrap.replaceChildren(table(['Code', 'Name', 'Terms (days)'],
        suppliers.map((s) => [s.code, s.name, String(s.terms_days ?? '')])));
    }
    for (const sel of document.querySelectorAll('.po-supplier-select')) {
      const previous = sel.value;
      sel.replaceChildren(...suppliers.map(supplierOption));
      if (previous && [...sel.options].some((o) => o.value === previous)) sel.value = previous;
    }
  };

  const loadOrders = async () => {
    const rows = await getJSON('/api/purchase-orders').catch(() => []);
    if (!rows.length) { wrap.replaceChildren(hint('No purchase orders yet.')); return; }
    wrap.replaceChildren(table(['Number', 'Supplier', 'Status', 'Total', 'Actions'],
      rows.map((r) => {
        const act = el('span', { class: 'row' });
        if (r.status === 'draft') act.append(el('button', { class: 'btn ghost sm', type: 'button', text: 'Order',
          onclick: async () => {
            try { await postJSON('/api/purchase-orders/' + r.id + '/order', {}); status.textContent = r.number + ' ordered'; await loadOrders(); }
            catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); }
          } }));
        if (r.status === 'ordered') act.append(el('button', { class: 'btn primary sm', type: 'button', text: 'Receive',
          onclick: async () => {
            try {
              const detail = await getJSON('/api/purchase-orders/' + r.id);
              // receiveGoods expects { poLineId, qty, lot, expiry }: stock.receive cannot book units
              // without a lot and an expiry, so a receipt must carry both
              const lot = window.prompt('Lot number for this delivery?');
              if (!lot) return;
              const expiry = window.prompt('Expiry date (YYYY-MM-DD)?');
              if (!expiry) return;
              const lines = (detail.lines ?? [])
                .map((l) => ({ poLineId: l.id, qty: l.qty_ordered - (l.qty_received ?? 0), lot, expiry }))
                .filter((l) => l.qty > 0);
              if (!lines.length) { status.textContent = 'Nothing outstanding on ' + r.number; return; }
              await postJSON('/api/purchase-orders/' + r.id + '/receive', { lines });
              status.textContent = 'Received ' + r.number;
              await loadOrders();
            } catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); }
          } }));
        if (r.status === 'ordered' || r.status === 'partially_received' || r.status === 'received') {
          act.append(el('button', { class: 'btn ghost sm', type: 'button', text: 'Return…',
            onclick: async () => {
              try {
                const ret = await getJSON('/api/purchase-orders/' + r.id + '/returnable');
                const open = (ret.returnableLines ?? []);
                if (!open.length) { status.textContent = 'Nothing left to return on ' + r.number; return; }
                const reason = window.prompt('Why is ' + r.number + ' going back?');
                if (!reason) return;
                const lines = [];
                for (const l of open) {
                  const qty = window.prompt('Return how many of ' + (l.name || l.drugCode) + ' (lot ' + l.lot + ', up to ' + l.eligible + ')?', String(l.eligible));
                  if (qty === null) return;
                  if (Number(qty) > 0) lines.push({ receiptLineId: l.receiptLineId, qty: Number(qty) });
                }
                if (!lines.length) { status.textContent = 'No quantities chosen'; return; }
                const made = await postJSON('/api/supplier-returns', { poId: r.id, reason, lines });
                status.textContent = 'Returned ' + made.reference + ' — credit ' + money(made.creditCents) + ' (' + made.creditState + ')';
                await loadOrders();
              } catch (err) { status.textContent = 'Return refused: ' + (err.body?.message || err.message); }
            } }));
        }
        return [r.number, r.supplier_name, r.status, money(r.total_cents), act];
      })));
  };

  const supplierForm = el('form', { class: 'card' },
    el('h2', { text: 'Add a supplier' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Code' }), el('input', { name: 'code', required: 'required' })),
      el('label', { class: 'field' }, el('span', { text: 'Name' }), el('input', { name: 'name', required: 'required' })),
      el('label', { class: 'field' }, el('span', { text: 'Terms (days)' }), el('input', { name: 'termsDays', type: 'number', value: '30' }))),
    el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'submit', text: 'Add supplier' })));

  supplierForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(supplierForm));
    try {
      await postJSON('/api/suppliers', { code: d.code, name: d.name, termsDays: Number(d.termsDays) || 30 });
      status.textContent = 'Supplier ' + d.name + ' added';
      supplierForm.reset();
      await loadSuppliers();
    } catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); }
  });

  const orderForm = el('form', { class: 'card' },
    el('h2', { text: 'Draft a purchase order' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Supplier' }),
        el('select', { name: 'supplierId', class: 'po-supplier-select' }, ...suppliers.map(supplierOption))),
      el('label', { class: 'field' }, el('span', { text: 'Drug / item code' }), el('input', { name: 'itemCode', required: 'required' })),
      el('label', { class: 'field' }, el('span', { text: 'Quantity' }), el('input', { name: 'qty', type: 'number', min: '1', required: 'required' })),
      el('label', { class: 'field' }, el('span', { text: 'Unit cost (cents)' }), el('input', { name: 'unitCost', type: 'number', min: '0', value: '0' }))),
    el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'submit', text: 'Create order' })));

  orderForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(orderForm));
    if (!d.supplierId) { status.textContent = 'Add a supplier first.'; return; }
    try {
      const po = await postJSON('/api/purchase-orders', { supplierId: Number(d.supplierId),
        lines: [{ itemCode: d.itemCode, qty: Number(d.qty), unitCostCents: Number(d.unitCost) || 0 }] });
      status.textContent = 'Drafted ' + po.number;
      orderForm.reset();
      await loadOrders();
    } catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); }
  });

  chart().replaceChildren(head('Procurement'),
    el('h2', { text: 'Suppliers' }), supplierWrap, supplierForm,
    el('h2', { text: 'Purchase orders' }), wrap, orderForm, status);
  await loadSuppliers();
  await loadOrders();
}

async function reports() {
  const status = el('p', { class: 'hint', id: 'rpt-status' });
  const listWrap = el('div', { id: 'rpt-list' });
  const output = el('div', { class: 'card', id: 'rpt-output' }, el('p', { class: 'hint', text: 'No report rendered yet.' }));
  const runsWrap = el('div', { id: 'rpt-runs' });

  let datasets = [];
  let templates = [];
  let current = null;            // the stored template being edited
  let lastParams = {};

  const field = (label, node) => el('label', { class: 'field' }, el('span', { text: label }), node);

  const nameInput = el('input', { type: 'text', name: 'name', id: 'rpt-name', placeholder: 'Report name' });
  const folderInput = el('input', { type: 'text', name: 'folder', id: 'rpt-folder', placeholder: 'Folder (optional)' });
  const datasetSelect = el('select', { name: 'dataset', id: 'rpt-dataset' });
  const titleInput = el('input', { type: 'text', name: 'title', id: 'rpt-title', placeholder: 'Heading printed at the top' });
  const subtitleInput = el('input', { type: 'text', name: 'subtitle', id: 'rpt-subtitle', placeholder: 'Sub-heading (optional)' });
  const orientationSelect = el('select', { name: 'orientation', id: 'rpt-orientation' },
    el('option', { value: 'portrait', text: 'Portrait' }), el('option', { value: 'landscape', text: 'Landscape' }));
  const colsWrap = el('div', { class: 'form-grid', id: 'rpt-cols' });
  const filtersWrap = el('div', { class: 'form-grid', id: 'rpt-filters' });
  const sortSelect = el('select', { name: 'sort', id: 'rpt-sort' });
  const dirSelect = el('select', { name: 'dir', id: 'rpt-dir' },
    el('option', { value: 'asc', text: 'Ascending' }), el('option', { value: 'desc', text: 'Descending' }));

  const dataset = () => datasets.find((d) => d.key === datasetSelect.value) ?? null;

  const renderDatasetControls = (preset = { columns: [], filters: {}, sort: {}, dir: 'asc' }) => {
    const d = dataset();
    colsWrap.replaceChildren();
    filtersWrap.replaceChildren();
    if (!d) return;
    for (const c of d.columns) {
      const box = el('input', { type: 'checkbox', name: 'col', value: c.key });
      box.checked = preset.columns.includes(c.key);
      colsWrap.append(el('label', { class: 'field inline' }, box, el('span', { text: c.label })));
    }
    for (const f of d.filters) {
      if (f.type === 'flag') {
        const box = el('input', { type: 'checkbox', name: 'filter', value: f.key, id: 'rpt-f-' + f.key });
        box.checked = Boolean(preset.filters[f.key]);
        filtersWrap.append(el('label', { class: 'field inline' }, box, el('span', { text: f.key === 'low' ? 'Only items at or below reorder level' : f.key })));
        continue;
      }
      const input = f.type === 'enum'
        ? el('select', { name: 'filter', id: 'rpt-f-' + f.key },
            el('option', { value: '', text: 'any' }),
            ...f.values.map((v) => el('option', { value: v, text: v })))
        : el('input', { type: 'date', name: 'filter', id: 'rpt-f-' + f.key });
      if (preset.filters[f.key] !== undefined) input.value = preset.filters[f.key];
      filtersWrap.append(field(f.key.replace('_', ' '), input));
    }
    sortSelect.replaceChildren(el('option', { value: '', text: 'as stored' }),
      ...d.sortable.map((k) => el('option', { value: k, text: k })));
    if (preset.sort) sortSelect.value = preset.sort;
    dirSelect.value = preset.dir || 'asc';
  };

  const loadList = async () => {
    templates = await getJSON('/api/reports/templates').catch(() => []);
    if (!templates.length) { listWrap.replaceChildren(hint('No saved reports yet — configure one on the right and save it.')); return; }
    listWrap.replaceChildren(table(['Report', 'Folder', 'Dataset', 'v', 'Actions'],
      templates.map((t) => {
        const act = el('span', { class: 'row' });
        act.append(el('button', { class: 'btn ghost sm', type: 'button', text: 'Open',
          onclick: () => {
            current = t;
            nameInput.value = t.name;
            folderInput.value = t.folder || '';
            datasetSelect.value = t.dataset;
            titleInput.value = t.layout?.title || '';
            subtitleInput.value = t.layout?.subtitle || '';
            orientationSelect.value = t.layout?.orientation || 'portrait';
            renderDatasetControls({
              columns: t.columns.map((c) => c.key),
              filters: Object.fromEntries(t.filters.map((f) => [f.key, f.value])),
              sort: t.sort[0]?.key || '', dir: t.sort[0]?.dir || 'asc',
            });
            status.textContent = 'Editing “' + t.name + '” v' + t.version;
            loadRuns(t.id);
          } }));
        act.append(el('button', { class: 'btn ghost sm', type: 'button', text: 'Run',
          onclick: () => { current = t; renderPreview(); } }));
        act.append(el('a', { class: 'btn ghost sm', href: '/api/reports/templates/' + t.id + '/export.csv', text: 'CSV' }));
        return [t.name, t.folder || '—', t.dataset, String(t.version), act];
      })));
  };

  const collect = () => {
    const columns = [...colsWrap.querySelectorAll('input[name=col]:checked')].map((i) => ({ key: i.value }));
    const filters = [];
    for (const node of filtersWrap.querySelectorAll('[name=filter]')) {
      const key = node.id.replace('rpt-f-', '');
      const value = node.type === 'checkbox' ? (node.checked ? true : null) : node.value;
      if (value !== null && value !== '' && value !== false) filters.push({ key, value });
    }
    const sort = sortSelect.value ? [{ key: sortSelect.value, dir: dirSelect.value }] : [];
    return {
      name: nameInput.value.trim(),
      dataset: datasetSelect.value,
      folder: folderInput.value.trim() || null,
      columns, filters, sort,
      layout: { title: titleInput.value.trim(), subtitle: subtitleInput.value.trim(), orientation: orientationSelect.value },
    };
  };

  const paramsFromForm = () => {
    const params = {};
    for (const node of filtersWrap.querySelectorAll('[name=filter]')) {
      const key = node.id.replace('rpt-f-', '');
      const value = node.type === 'checkbox' ? (node.checked ? true : null) : node.value;
      if (value !== null && value !== '' && value !== false) params[key] = value;
    }
    return params;
  };

  const drawOutput = (result) => {
    const layout = result.template.layout || {};
    const head2 = el('div', { class: 'rpt-head' },
      el('h2', { text: layout.title || result.template.name }),
      layout.subtitle ? el('p', { class: 'hint', text: layout.subtitle }) : null);
    const body = table(result.headers, result.rows.map((r) => Object.values(r)));
    const foot = el('p', { class: 'hint', text: result.rowCount + ' row' + (result.rowCount === 1 ? '' : 's') + ' · run ' + result.runId });
    output.replaceChildren(head2, body, foot);
  };

  const renderPreview = async (format = 'preview') => {
    if (!current) { status.textContent = 'Save or open a report first.'; return null; }
    const params = paramsFromForm();
    lastParams = params;
    try {
      const r = await postJSON('/api/reports/templates/' + current.id + '/run', { params, format });
      drawOutput(r);
      status.textContent = 'Rendered ' + r.rowCount + ' row' + (r.rowCount === 1 ? '' : 's');
      await loadRuns(current.id);
      return r;
    } catch (err) {
      status.textContent = 'Could not render: ' + (err.body?.message || err.message);
      return null;
    }
  };

  const loadRuns = async (id) => {
    const runs = await getJSON('/api/reports/templates/' + id + '/runs').catch(() => []);
    if (!runs.length) { runsWrap.replaceChildren(hint('This report has not been run yet.')); return; }
    runsWrap.replaceChildren(table(['When', 'By', 'Format', 'Rows', 'Parameters'],
      runs.slice(0, 8).map((r) => [String(r.at).slice(0, 16).replace('T', ' '), r.actor || '—', r.format,
        String(r.rowCount), Object.entries(r.params || {}).map(([k, v]) => k + '=' + v).join(' ') || '—'])));
  };

  const save = el('button', { class: 'btn primary', type: 'button', id: 'rpt-save', text: 'Save report',
    onclick: async () => {
      const body = collect();
      try {
        const saved = current
          ? await fetchWithVersion(current, body)
          : await postJSON('/api/reports/templates', body);
        current = saved;
        status.textContent = 'Saved “' + saved.name + '” v' + saved.version;
        await loadList();
      } catch (err) {
        status.textContent = 'Not saved: ' + (err.body?.message || err.message);
      }
    } });

  const fetchWithVersion = async (tpl, body) => {
    const csrf = decodeURIComponent((document.cookie.match(/(?:^|; )vh_csrf=([^;]*)/) || [])[1] || '');
    const res = await fetch('/api/reports/templates/' + tpl.id, {
      method: 'PATCH', credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({ ...body, version: tpl.version }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(payload.message || res.status); e.body = payload; throw e; }
    return payload;
  };

  const preview = el('button', { class: 'btn ghost', type: 'button', id: 'rpt-preview', text: 'Preview',
    onclick: () => renderPreview('preview') });
  const printBtn = el('button', { class: 'btn ghost', type: 'button', id: 'rpt-print', text: 'Print',
    onclick: async () => { await renderPreview('print'); window.print(); } });
  const csvLink = el('a', { class: 'btn ghost', id: 'rpt-csv', href: '/api/reports/templates/0/export.csv', text: 'Export CSV' });

  const editor = el('section', { class: 'card', id: 'rpt-editor' },
    el('h2', { text: 'Report designer' }),
    el('div', { class: 'form-grid' }, field('Name', nameInput), field('Folder', folderInput)),
    el('div', { class: 'form-grid' }, field('Data source', datasetSelect), field('Sort by', sortSelect), field('Direction', dirSelect)),
    el('h3', { text: 'Columns' }), colsWrap,
    el('h3', { text: 'Filters and parameters' }), filtersWrap,
    el('h3', { text: 'Layout' }),
    el('div', { class: 'form-grid' }, field('Heading', titleInput), field('Sub-heading', subtitleInput), field('Paper', orientationSelect)),
    el('div', { class: 'row' }, save, preview, printBtn, csvLink),
    status);

  datasets = await getJSON('/api/reports/datasets').catch(() => []);
  if (!datasets.length) {
    chart().replaceChildren(head('Reports'), hint('Could not read the report datasets — the account may not hold report.read.', true));
    return;
  }
  datasetSelect.replaceChildren(...datasets.map((d) => el('option', { value: d.key, text: d.label })));
  datasetSelect.addEventListener('change', () => renderDatasetControls());
  renderDatasetControls();

  chart().replaceChildren(
    head('Reports'),
    el('div', { class: 'split' }, el('section', { class: 'card' }, el('h2', { text: 'Saved reports' }), listWrap), editor),
    output,
    el('section', { class: 'card' }, el('h2', { text: 'Run history' }), runsWrap));

  await loadList();
}

async function administration() {
  const me = await getJSON('/api/auth/me').catch(() => null);
  chart().replaceChildren(head('Administration'),
    table(['Field', 'Value'], [
      ['Signed in as', me?.user?.username ?? '—'],
      ['Role', me?.user?.role ?? '—'],
      ['Permissions', (me?.permissions ?? []).length],
    ]),
    hint('Resource, tariff and user administration screens are still to be built.', true));
}

async function reception() {
  const field = (label, name, type = 'text', extra = {}) => el('label', { class: 'field' },
    el('span', { text: label }),
    el('input', { type, name, ...extra }));

  const form = el('form', { class: 'card', id: 'reg-form' },
    el('h2', { text: 'Register a patient' }),
    el('div', { class: 'form-grid' },
      field('Given name', 'givenName', 'text', { required: 'required' }),
      field('Family name', 'familyName', 'text', { required: 'required' }),
      field('Date of birth', 'dateOfBirth', 'date'),
      el('label', { class: 'field' }, el('span', { text: 'Sex' }),
        el('select', { name: 'sex' },
          ...['unknown', 'female', 'male', 'other'].map((v) => el('option', { value: v, text: v })))),
      field('Phone', 'phone'),
      field('Blood group', 'bloodGroup')),
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', type: 'submit', text: 'Register' })),
    el('p', { class: 'hint', id: 'reg-msg' }));

  const out = el('div', { id: 'reg-out' });
  chart().replaceChildren(head('Reception'), form, checkinCard(), out);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const msg = document.getElementById('reg-msg');
    const btn = form.querySelector('button[type=submit]');
    const data = Object.fromEntries(new FormData(form));
    btn.disabled = true;
    msg.textContent = 'Registering…';
    try {
      const patient = await postJSON('/api/patients', {
        givenName: data.givenName, familyName: data.familyName,
        dateOfBirth: data.dateOfBirth || null, sex: data.sex,
        phone: data.phone || null, bloodGroup: data.bloodGroup || null,
      });
      msg.textContent = '';
      form.reset();
      out.replaceChildren(el('div', { class: 'card' },
        el('h2', { text: 'Registered · ' + patient.mrn }),
        el('p', { text: patient.given_name + ' ' + patient.family_name + ' · ' + (patient.sex || 'unknown')
          + (patient.date_of_birth ? ' · born ' + patient.date_of_birth : '') }),
        el('div', { class: 'row' },
          el('button', { class: 'btn primary', type: 'button', text: 'Start an encounter',
            onclick: async (evt) => {
              evt.target.disabled = true;
              try {
                const enc = await postJSON('/api/encounters', { patientId: patient.id, kind: 'ed' });
                evt.target.replaceWith(el('span', { class: 'chip', text: 'Encounter #' + enc.id + ' open' }));
              } catch (err) {
                evt.target.replaceWith(el('span', { class: 'chip', text: err.message }));
              }
            } }))));
    } catch (err) {
      const b = err.body || {};
      msg.textContent = b.error === 'duplicate_patient'
        ? 'This person is already registered as ' + b.mrn
        : b.error === 'missing_field' ? 'Missing: ' + b.field
          : b.error === 'date_in_future' ? 'Date of birth cannot be in the future'
            : 'Could not register: ' + err.message;
    } finally { btn.disabled = false; }
  });
}

async function appointments() {
  const facility = await getJSON('/api/facility').catch(() => ({ timezone: undefined }));
  // times are stored in UTC; they must be shown on the hospital's clock, not sliced out of the ISO string
  const clock = (iso) => (iso ? new Intl.DateTimeFormat('en-GB', {
    timeZone: facility.timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)) : '');
  const dayOf = (iso) => (iso ? new Intl.DateTimeFormat('en-CA', {
    timeZone: facility.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso)) : '');
  const today = dayOf(new Date().toISOString());
  const dayInput = el('input', { type: 'date', value: today, id: 'appt-day' });
  const listWrap = el('div', { id: 'appt-list' });

  const patientSearch = el('input', { type: 'search', placeholder: 'Find patient by name or MRN', id: 'appt-q' });
  const results = el('div', { class: 'row', id: 'appt-hits' });
  const resourceSel = el('select', { id: 'appt-resource' }, el('option', { value: '', text: 'loading…' }));
  const startInput = el('input', { type: 'datetime-local', id: 'appt-start' });
  const durInput = el('select', { id: 'appt-dur' },
    ...[15, 20, 30, 45, 60].map((m) => el('option', { value: String(m), text: m + ' minutes', ...(m === 30 ? { selected: 'selected' } : {}) })));
  const msg = el('p', { class: 'hint', id: 'appt-msg' });
  let chosen = null;

  const bookBtn = el('button', { class: 'btn primary', type: 'button', text: 'Book appointment' });
  bookBtn.addEventListener('click', async () => {
    if (!chosen) { msg.textContent = 'Choose a patient first.'; return; }
    if (!resourceSel.value || !startInput.value) { msg.textContent = 'Choose a room and a start time.'; return; }
    bookBtn.disabled = true;
    msg.textContent = 'Booking…';
    try {
      const appt = await postJSON('/api/appointments', {
        patientId: chosen.id, resourceId: Number(resourceSel.value),
        startsAt: new Date(startInput.value).toISOString(), durationMinutes: Number(durInput.value),
      });
      msg.textContent = 'Booked ' + clock(appt.starts_at) + ' on ' + dayOf(appt.starts_at) + ' for ' + chosen.mrn;
      chosen = null; results.replaceChildren();
      patientSearch.value = '';
      await loadList();
    } catch (err) {
      const b = err.body || {};
      // the service refusals are slot_taken / slot_conflict_<resource|clinician>: both mean the slot is gone
      msg.textContent = b.error === 'slot_taken' ? 'That slot is already taken for this room'
        : b.error && b.error.startsWith('slot_conflict') ? 'That slot is already taken (' + b.error.replace('slot_conflict_', '') + ')'
        : 'Could not book: ' + (b.error || err.message);
    } finally { bookBtn.disabled = false; }
  });

  const loadList = async () => {
    const rows = await getJSON('/api/appointments?day=' + dayInput.value).catch(() => []);
    if (!rows.length) { listWrap.replaceChildren(hint('No appointments on ' + dayInput.value + '.')); return; }

    const act = (a) => {
      const open = a.status === 'booked';
      const reshuffle = el('button', { class: 'btn ghost sm', type: 'button', text: 'Reschedule',
        onclick: async (ev) => {
          if (!startInput.value) { msg.textContent = 'Pick the new date and time in the form first.'; return; }
          ev.target.disabled = true;
          try {
            await postJSON('/api/appointments/' + a.id + '/reschedule', {
              startsAt: new Date(startInput.value).toISOString(), durationMinutes: Number(durInput.value) });
            msg.textContent = 'Moved ' + (a.mrn ?? '') + ' to ' + startInput.value.replace('T', ' ');
            await loadList();
          } catch (err) {
            const b = err.body || {};
            msg.textContent = b.error && b.error.startsWith('slot_conflict')
              ? 'That slot is already taken (' + b.error.replace('slot_conflict_', '') + ')'
              : 'Could not reschedule: ' + (b.error || err.message);
            ev.target.disabled = false;
          }
        } });
      const cancel = el('button', { class: 'btn ghost sm', type: 'button', text: 'Cancel',
        onclick: async (ev) => {
          ev.target.disabled = true;
          try {
            await postJSON('/api/appointments/' + a.id + '/cancel', { note: 'cancelled at the desk' });
            msg.textContent = 'Cancelled ' + (a.mrn ?? '') + ' — ' + clock(a.starts_at);
            await loadList();
          } catch (err) {
            msg.textContent = 'Could not cancel: ' + (err.body?.error || err.message);
            ev.target.disabled = false;
          }
        } });
      return open ? el('span', { class: 'row' }, reshuffle, cancel) : el('span', { class: 'hint', text: a.status });
    };

    listWrap.replaceChildren(table(['Time', 'Patient', 'Clinician', 'Room', 'Duration', 'Status', 'Actions'],
      rows.map((a) => [clock(a.starts_at), (a.full_name ?? '') + ' · ' + (a.mrn ?? ''),
        a.clinician_name ?? '—', a.resource_name ?? '—', (a.duration_min ?? 30) + ' min', a.status, act(a)])));
  };

  patientSearch.addEventListener('input', async (ev) => {
    const q = ev.target.value.trim();
    if (q.length < 2) { results.replaceChildren(); return; }
    const hits = await getJSON('/api/patients?q=' + encodeURIComponent(q)).catch(() => []);
    results.replaceChildren(...hits.slice(0, 5).map((p) => el('button', {
      class: 'btn ghost sm', type: 'button', text: p.given_name + ' ' + p.family_name + ' · ' + p.mrn,
      onclick: () => { chosen = p; msg.textContent = 'Patient: ' + p.mrn; },
    })));
  });

  const resources = await getJSON('/api/resources').catch(() => []);
  resourceSel.replaceChildren(...(resources.length
    ? resources.map((r) => el('option', { value: String(r.id), text: r.name + (r.kind ? ' · ' + r.kind : '') }))
    : [el('option', { value: '', text: 'no rooms configured' })]));

  dayInput.addEventListener('change', loadList);

  chart().replaceChildren(head('Appointments'),
    el('div', { class: 'row' }, el('span', { class: 'hint', text: 'Day' }), dayInput),
    listWrap,
    el('section', { class: 'card' },
      el('h2', { text: 'Book an appointment' }),
      el('div', { class: 'form-grid' },
        el('label', { class: 'field' }, el('span', { text: 'Patient' }), patientSearch),
        el('label', { class: 'field' }, el('span', { text: 'Room' }), resourceSel),
        el('label', { class: 'field' }, el('span', { text: 'Starts' }), startInput),
        el('label', { class: 'field' }, el('span', { text: 'Duration' }), durInput)),
      results, el('div', { class: 'row' }, bookBtn), msg));
  await loadList();
}

async function tasks() {
  const status = el('p', { class: 'hint', id: 'task-msg' });
  const wrap = el('div', { id: 'task-list' });
  const filter = el('select', { id: 'task-filter' },
    ...[['open', 'Open and in progress'], ['', 'Everything'], ['done', 'Completed'], ['cancelled', 'Cancelled']]
      .map(([v, label]) => el('option', { value: v, text: label })));

  const load = async () => {
    const rows = await getJSON('/api/work-items' + (filter.value ? '?status=' + filter.value : '')).catch(() => []);
    if (!rows.length) { wrap.replaceChildren(hint('Nothing on the list.')); return; }
    wrap.replaceChildren(table(['When', 'Kind', 'Title', 'Priority', 'Assignee', 'Status', 'Action'],
      rows.map((w) => {
        const when = (w.starts_at ?? w.due_at ?? '').slice(0, 16).replace('T', ' ');
        const actions = el('span', { class: 'row' });
        if (w.status === 'open') actions.append(el('button', { class: 'btn ghost sm', type: 'button', text: 'Start',
          onclick: async () => {
            try { await postJSON('/api/work-items/' + w.id + '/start', {}); status.textContent = 'Started: ' + w.title; await load(); }
            catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); }
          } }));
        if (w.status === 'open' || w.status === 'in_progress') {
          actions.append(el('button', { class: 'btn primary sm', type: 'button', text: 'Done',
            onclick: async () => {
              try { await postJSON('/api/work-items/' + w.id + '/complete', {}); status.textContent = 'Completed: ' + w.title; await load(); }
              catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); }
            } }));
        }
        if (w.status === 'done') {
          actions.append(el('button', { class: 'btn ghost sm', type: 'button', text: 'Reopen',
            onclick: async () => {
              try { await postJSON('/api/work-items/' + w.id + '/reopen', {}); status.textContent = 'Reopened: ' + w.title; await load(); }
              catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); }
            } }));
        }
        if (w.status !== 'done' && w.status !== 'cancelled') {
          actions.append(el('button', { class: 'btn ghost sm', type: 'button', text: 'Cancel',
            onclick: async () => {
              const reason = window.prompt('Why is this being cancelled?');
              if (!reason) return;
              try { await postJSON('/api/work-items/' + w.id + '/cancel', { reason }); status.textContent = 'Cancelled: ' + w.title; await load(); }
              catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); }
            } }));
        }
        return [when, w.kind, w.title, w.priority, w.assignee_name ?? '—', w.status, actions];
      })));
  };

  const kindSel = el('select', { name: 'kind' },
    el('option', { value: 'task', text: 'task' }), el('option', { value: 'event', text: 'event' }));
  const form = el('form', { class: 'card' },
    el('h2', { text: 'Add a work item' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Title' }), el('input', { name: 'title', required: 'required' })),
      el('label', { class: 'field' }, el('span', { text: 'Kind' }), kindSel),
      el('label', { class: 'field' }, el('span', { text: 'Priority' }),
        el('select', { name: 'priority' }, ...['low', 'normal', 'high', 'urgent'].map((p) => el('option', { value: p, text: p })))),
      el('label', { class: 'field' }, el('span', { text: 'Due (task)' }), el('input', { name: 'dueAt', type: 'datetime-local' })),
      el('label', { class: 'field' }, el('span', { text: 'Starts (event)' }), el('input', { name: 'startsAt', type: 'datetime-local' })),
      el('label', { class: 'field' }, el('span', { text: 'Ends (event)' }), el('input', { name: 'endsAt', type: 'datetime-local' }))),
    el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'submit', text: 'Add' })));

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(form));
    const body = { title: d.title, kind: d.kind, priority: d.priority };
    if (d.kind === 'task') body.dueAt = d.dueAt ? new Date(d.dueAt).toISOString() : null;
    else { body.startsAt = d.startsAt ? new Date(d.startsAt).toISOString() : null; body.endsAt = d.endsAt ? new Date(d.endsAt).toISOString() : null; }
    try {
      await postJSON('/api/work-items', body);
      status.textContent = 'Added: ' + d.title;
      form.reset();
      await load();
    } catch (err) {
      const code = err.body?.error;
      status.textContent = code === 'due_required' ? 'A task needs a due time'
        : code === 'window_required' ? 'An event needs a start and an end'
          : 'Refused: ' + (code || err.message);
    }
  });

  filter.addEventListener('change', load);
  chart().replaceChildren(head('Tasks & events'),
    el('div', { class: 'row' }, el('span', { class: 'hint', text: 'Show' }), filter),
    wrap, form, status);
  await load();
}

async function messages() {
  const status = el('p', { class: 'hint', id: 'msg-status' });
  const listWrap = el('div', { id: 'msg-list' });
  const view = el('div', { id: 'msg-view' });

  const openThread = async (id) => {
    const t = await getJSON('/api/threads/' + id).catch((err) => ({ error: err.message }));
    if (t.error) { view.replaceChildren(hint('Could not open: ' + t.error)); return; }
    await postJSON('/api/threads/' + id + '/read', {}).catch(() => {});
    const body = el('textarea', { name: 'body', rows: '3', placeholder: 'Write a reply…' });
    const send = el('button', { class: 'btn primary', type: 'button', text: 'Send' });
    send.addEventListener('click', async () => {
      if (!body.value.trim()) { status.textContent = 'Type a message first.'; return; }
      send.disabled = true;
      try {
        await postJSON('/api/threads/' + id + '/messages', { body: body.value.trim() });
        body.value = '';
        status.textContent = 'Sent';
        await openThread(id);
        await loadList();
      } catch (err) {
        status.textContent = err.body?.error === 'thread_closed' ? 'That thread is closed.' : 'Send failed: ' + (err.body?.error || err.message);
      } finally { send.disabled = false; }
    });
    view.replaceChildren(el('section', { class: 'card' },
      el('h2', { text: t.subject }),
      el('p', { class: 'hint', text: t.participants.map((p) => p.display_name).join(' · ') + (t.closed_at ? ' · closed' : '') }),
      el('div', { class: 'msg-thread' }, ...t.messages.map((m) => el('div', { class: 'msg' },
        el('div', { class: 'msg-head', text: (m.author_name ?? 'system') + ' · ' + String(m.created_at).slice(0, 16).replace('T', ' ') }),
        el('div', { class: 'msg-body', text: m.body })))),
      t.closed_at ? el('p', { class: 'hint', text: 'This thread is closed.' }) : el('div', {}, body, el('div', { class: 'row' }, send))));
  };

  const loadList = async () => {
    const rows = await getJSON('/api/threads').catch(() => []);
    if (!rows.length) { listWrap.replaceChildren(hint('No messages yet.')); return; }
    listWrap.replaceChildren(table(['Unread', 'Subject', 'Participants', 'Last message', ''],
      rows.map((t) => [String(t.unread), t.subject, (t.participants ?? '').slice(0, 40),
        (t.last_body ?? '').slice(0, 60),
        el('button', { class: 'btn ghost sm', type: 'button', text: 'Open', onclick: () => openThread(t.id) })])));
  };

  const form = el('form', { class: 'card' },
    el('h2', { text: 'Start a conversation' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Subject' }), el('input', { name: 'subject', required: 'required' })),
      el('label', { class: 'field' }, el('span', { text: 'To (user id)' }), el('input', { name: 'to', type: 'number', required: 'required' })),
      el('label', { class: 'field' }, el('span', { text: 'Message' }), el('input', { name: 'body' }))),
    el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'submit', text: 'Send' })));

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(form));
    try {
      await postJSON('/api/threads', { subject: d.subject, kind: 'direct', participantIds: [Number(d.to)], body: d.body || null });
      status.textContent = 'Thread started';
      form.reset();
      await loadList();
    } catch (err) {
      status.textContent = 'Could not start: ' + (err.body?.error || err.message);
    }
  });

  chart().replaceChildren(head('Internal communications'), listWrap, view, form, status);
  await loadList();
}

async function optical() {
  const status = el('p', { class: 'hint', id: 'opt-msg' });
  const wrap = el('div', { id: 'opt-list' });
  const pending = el('div', { id: 'opt-view' });
  let chosen = null;

  const load = async () => {
    const rows = await getJSON('/api/optical/orders?status=open').catch(() => []);
    if (!rows.length) { wrap.replaceChildren(hint('No open optical orders.')); return; }
    wrap.replaceChildren(table(['Order', 'Patient', 'Kind', 'Frame', 'Lens', 'Total', 'Status', 'Workshop'],
      rows.map((o) => {
        const act = el('span', { class: 'row' });
        if (o.status === 'ordered') act.append(el('button', { class: 'btn ghost sm', type: 'button', text: 'To workshop',
          onclick: async () => { try { await postJSON('/api/optical/orders/' + o.id + '/advance', { to: 'in_workshop' }); status.textContent = '#' + o.id + ' in workshop'; await load(); } catch (e) { status.textContent = 'Refused: ' + (e.body?.error || e.message); } } }));
        if (o.status === 'in_workshop') act.append(el('button', { class: 'btn ghost sm', type: 'button', text: 'Ready',
          onclick: async () => { try { await postJSON('/api/optical/orders/' + o.id + '/advance', { to: 'ready' }); status.textContent = '#' + o.id + ' ready'; await load(); } catch (e) { status.textContent = 'Refused: ' + (e.body?.error || e.message); } } }));
        if (o.status === 'ready') act.append(el('button', { class: 'btn primary sm', type: 'button', text: 'Dispense',
          onclick: async () => { try { await postJSON('/api/optical/orders/' + o.id + '/advance', { to: 'dispensed' }); status.textContent = '#' + o.id + ' dispensed'; await load(); } catch (e) { status.textContent = 'Refused: ' + (e.body?.error || e.message); } } }));
        if (!o.invoice_id) act.append(el('button', { class: 'btn ghost sm', type: 'button', text: 'Invoice',
          onclick: async () => { try { const r = await postJSON('/api/optical/orders/' + o.id + '/invoice', {}); status.textContent = 'Invoiced #' + r.invoice_id; await load(); } catch (e) { status.textContent = 'Refused: ' + (e.body?.error || e.message); } } }));
        return ['#' + o.id, o.patient_name + ' · ' + o.mrn, o.kind, o.frame_code ?? '—', o.lens_code ?? '—', money(o.total_cents), o.status, act];
      })));
  };

  const q = el('input', { type: 'search', placeholder: 'Find patient', id: 'opt-q' });
  const hits = el('div', { class: 'row', id: 'opt-hits' });
  q.addEventListener('input', async (ev) => {
    const term = ev.target.value.trim();
    if (term.length < 2) { hits.replaceChildren(); return; }
    const found = await getJSON('/api/patients?q=' + encodeURIComponent(term)).catch(() => []);
    hits.replaceChildren(...found.slice(0, 4).map((p) => el('button', {
      class: 'btn ghost sm', type: 'button', text: p.given_name + ' ' + p.family_name + ' · ' + p.mrn,
      onclick: () => { chosen = p; status.textContent = 'Patient ' + p.mrn + ' selected'; },
    })));
  });

  const form = el('form', { class: 'card' },
    el('h2', { text: 'New prescription' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Right sphere' }), el('input', { name: 'rs', type: 'number', step: '0.25' })),
      el('label', { class: 'field' }, el('span', { text: 'Right cyl' }), el('input', { name: 'rc', type: 'number', step: '0.25' })),
      el('label', { class: 'field' }, el('span', { text: 'Right axis' }), el('input', { name: 'ra', type: 'number', min: '1', max: '180' })),
      el('label', { class: 'field' }, el('span', { text: 'Left sphere' }), el('input', { name: 'ls', type: 'number', step: '0.25' })),
      el('label', { class: 'field' }, el('span', { text: 'Left cyl' }), el('input', { name: 'lc', type: 'number', step: '0.25' })),
      el('label', { class: 'field' }, el('span', { text: 'Left axis' }), el('input', { name: 'la', type: 'number', min: '1', max: '180' })),
      el('label', { class: 'field' }, el('span', { text: 'Frame code' }), el('input', { name: 'frameCode', placeholder: 'OPT-FRAME-1' })),
      el('label', { class: 'field' }, el('span', { text: 'Lens code' }), el('input', { name: 'lensCode', placeholder: 'OPT-LENS-SV' }))),
    el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'submit', text: 'Prescribe and order' })));

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!chosen) { status.textContent = 'Choose a patient first.'; return; }
    const d = Object.fromEntries(new FormData(form));
    try {
      const rx = await postJSON('/api/optical/prescriptions', { patientId: chosen.id, eyes: {
        right: { sphere: d.rs === '' ? null : Number(d.rs), cylinder: d.rc === '' ? null : Number(d.rc), axis: d.ra === '' ? null : Number(d.ra) },
        left: { sphere: d.ls === '' ? null : Number(d.ls), cylinder: d.lc === '' ? null : Number(d.lc), axis: d.la === '' ? null : Number(d.la) },
      } });
      await postJSON('/api/optical/orders', { patientId: chosen.id, prescriptionId: rx.id,
        frameCode: d.frameCode || null, lensCode: d.lensCode || null });
      status.textContent = 'Prescription #' + rx.id + ' and order placed';
      form.reset(); hits.replaceChildren(); q.value = ''; chosen = null;
      await load();
    } catch (err) {
      const code = err.body?.error;
      status.textContent = code === 'axis_required' ? 'A cylinder needs an axis'
        : code === 'invalid_axis' ? 'Axis must be 1–180' : 'Refused: ' + (code || err.message);
    }
  });

  chart().replaceChildren(head('Optical retail'),
    el('div', { class: 'form-grid' }, el('label', { class: 'field' }, el('span', { text: 'Patient' }), q)),
    hits, wrap, form, status);
  await load();
}

async function banking() {
  const status = el('p', { class: 'hint', id: 'bank-msg' });
  const accountsWrap = el('div', { id: 'bank-accounts' });
  const ledgerWrap = el('div', { id: 'bank-ledger' });
  let accounts = [];

  const loadLedger = async () => {
    const rows = await getJSON('/api/bank/transactions').catch(() => []);
    if (!rows.length) { ledgerWrap.replaceChildren(hint('No bank transactions yet.')); return; }
    ledgerWrap.replaceChildren(table(['When', 'Account', 'Kind', 'Amount', 'Reference', 'Reconciled', ''],
      rows.map((t) => [String(t.at).slice(0, 16).replace('T', ' '), t.account_name, t.kind,
        money(t.amount_cents), t.reference ?? '—', t.statement_ref ?? '—',
        t.statement_ref ? el('span', { class: 'chip', text: 'reconciled' }) : el('button', {
          class: 'btn ghost sm', type: 'button', text: 'Reconcile',
          onclick: async () => {
            const ref = window.prompt('Statement reference for this entry?');
            if (!ref) return;
            try {
              await postJSON('/api/bank/transactions/' + t.id + '/reconcile', { statementRef: ref });
              status.textContent = 'Reconciled ' + money(t.amount_cents);
              await loadLedger();
            } catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); }
          } })])));
  };

  const loadAccounts = async () => {
    accounts = await getJSON('/api/bank/accounts').catch(() => []);
    if (!accounts.length) { accountsWrap.replaceChildren(hint('No accounts yet — open one below.')); return; }
    accountsWrap.replaceChildren(table(['Account', 'Kind', 'Currency', 'Balance', 'Entries'],
      accounts.map((a) => [a.name, a.kind, a.currency, money(a.balance_cents), String(a.entries)])));
  };

  const accountOption = (a) => el('option', { value: String(a.id), text: a.name + ' · ' + money(a.balance_cents) });
  const accountSelect = (name, label) => el('label', { class: 'field' }, el('span', { text: label }),
    el('select', { name, class: 'bank-account-select' }, ...accounts.map(accountOption)));

  // the forms are built before the first fetch resolves, so their account lists are filled in once the
  // accounts are known — an empty select is what made the first transfer attempt impossible
  const refillAccountSelects = () => {
    for (const sel of document.querySelectorAll('.bank-account-select')) {
      const previous = sel.value;
      sel.replaceChildren(...accounts.map(accountOption));
      if (previous && [...sel.options].some((o) => o.value === previous)) sel.value = previous;
    }
  };

  const openForm = el('form', { class: 'card' },
    el('h2', { text: 'Open an account' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Name' }), el('input', { name: 'name', required: 'required' })),
      el('label', { class: 'field' }, el('span', { text: 'Kind' }),
        el('select', { name: 'kind' }, ...['cash', 'bank', 'card', 'mobile'].map((k) => el('option', { value: k, text: k })))),
      el('label', { class: 'field' }, el('span', { text: 'Opening balance (cents)' }), el('input', { name: 'opening', type: 'number', value: '0' }))),
    el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'submit', text: 'Open' })));

  openForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(openForm));
    try {
      await postJSON('/api/bank/accounts', { name: d.name, kind: d.kind, openingBalanceCents: Number(d.opening) || 0 });
      status.textContent = 'Opened ' + d.name;
      openForm.reset();
      await loadAccounts(); refillAccountSelects(); await loadLedger();
    } catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); }
  });

  const moveForm = el('form', { class: 'card' },
    el('h2', { text: 'Post a transaction' }),
    el('div', { class: 'form-grid' },
      accountSelect('accountId', 'Account'),
      el('label', { class: 'field' }, el('span', { text: 'Kind' }),
        el('select', { name: 'kind' }, ...['deposit', 'withdrawal', 'fee', 'refund'].map((k) => el('option', { value: k, text: k })))),
      el('label', { class: 'field' }, el('span', { text: 'Amount (cents)' }), el('input', { name: 'amount', type: 'number', min: '1', required: 'required' })),
      el('label', { class: 'field' }, el('span', { text: 'Reference' }), el('input', { name: 'reference' }))),
    el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'submit', text: 'Post' })));

  moveForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(moveForm));
    try {
      await postJSON('/api/bank/transactions', { accountId: Number(d.accountId), kind: d.kind,
        amountCents: Number(d.amount), reference: d.reference || null });
      status.textContent = d.kind + ' posted: ' + money(Number(d.amount));
      moveForm.reset();
      await loadAccounts(); await loadLedger();
    } catch (err) {
      const code = err.body?.error;
      status.textContent = code === 'insufficient_funds' ? 'Refused: that account does not hold that much'
        : 'Refused: ' + (code || err.message);
    }
  });

  const transferForm = el('form', { class: 'card' },
    el('h2', { text: 'Transfer between accounts' }),
    el('div', { class: 'form-grid' },
      accountSelect('fromAccountId', 'From'),
      accountSelect('toAccountId', 'To'),
      el('label', { class: 'field' }, el('span', { text: 'Amount (cents)' }), el('input', { name: 'amount', type: 'number', min: '1', required: 'required' })),
      el('label', { class: 'field' }, el('span', { text: 'Reference' }), el('input', { name: 'reference' }))),
    el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'submit', text: 'Transfer' })));

  transferForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(transferForm));
    try {
      await postJSON('/api/bank/transfer', { fromAccountId: Number(d.fromAccountId), toAccountId: Number(d.toAccountId),
        amountCents: Number(d.amount), reference: d.reference || null });
      status.textContent = 'Transferred ' + money(Number(d.amount));
      await loadAccounts(); await loadLedger();
    } catch (err) {
      const code = err.body?.error;
      status.textContent = code === 'same_account' ? 'Refused: choose two different accounts'
        : code === 'insufficient_funds' ? 'Refused: the source account does not hold that much'
          : 'Refused: ' + (code || err.message);
    }
  });

  chart().replaceChildren(head('Banking'),
    el('h2', { text: 'Accounts' }), accountsWrap,
    el('h2', { text: 'Ledger' }), ledgerWrap,
    openForm, moveForm, transferForm, status);
  await loadAccounts();
  refillAccountSelects();
  await loadLedger();
}

async function payables() {
  const status = el('p', { class: 'hint', id: 'ap-msg' });
  const summaryWrap = el('div', { id: 'ap-summary' });
  const creditsWrap = el('div', { id: 'ap-credits' });
  const listWrap = el('div', { id: 'ap-list' });
  let suppliers = [];
  let accounts = [];

  const loadSummary = async () => {
    const s = await getJSON('/api/payables/summary').catch(() => null);
    if (!s) { summaryWrap.replaceChildren(hint('Could not read the payables summary.')); return; }
    summaryWrap.replaceChildren(
      el('p', { class: 'hint', text: 'Outstanding ' + money(s.total_outstanding_cents) + ' · overdue ' + money(s.overdue_total_cents) }),
      table(['Supplier', 'Invoiced', 'Paid', 'Outstanding'],
        s.suppliers.map((r) => [r.name, money(r.invoiced_cents), money(r.paid_cents), money(r.outstanding_cents)])));
  };

  // Supplier credits: returns that are owed back, drawn against invoices. Issuing one moves no money, which is
  // why it is a separate document from a payment and why the refund needs its own authorisation.
  const loadCredits = async () => {
    const [credits, awaiting, invoices] = await Promise.all([
      getJSON('/api/supplier-credits').catch(() => null),
      getJSON('/api/supplier-returns?awaitingCredit=1').catch(() => []),
      getJSON('/api/supplier-invoices?status=open').catch(() => []),
    ]);
    if (!credits) { creditsWrap.replaceChildren(hint('Could not read supplier credits.')); return; }
    const parts = [];
    if (awaiting.length) {
      parts.push(el('h3', { text: 'Returns awaiting a credit note' }));
      parts.push(table(['Return', 'Supplier', 'Value', 'Actions'],
        awaiting.map((r) => [r.reference, String(r.supplierId), money(r.creditCents), el('button', {
          class: 'btn ghost sm', type: 'button', 'data-return': String(r.id), text: 'Issue credit note',
          onclick: async () => {
            try {
              const made = await postJSON('/api/supplier-returns/' + r.id + '/credit', {});
              status.textContent = 'Issued ' + made.number + ' for ' + money(made.amountCents) + ' — no cash moved';
              await loadCredits(); await loadInvoices(); await loadSummary();
            } catch (err) { status.textContent = 'Credit refused: ' + (err.body?.error || err.message); }
          },
        })])));
    }
    if (credits.length) {
      parts.push(el('h3', { text: 'Credit memos' }));
      parts.push(table(['Number', 'Amount', 'Allocated', 'Unapplied', 'State', 'Actions'],
        credits.map((c) => {
          const act = el('span', { class: 'row' });
          if (c.unappliedCents > 0) {
            const mine = invoices.filter((i) => i.supplier_id === c.supplierId);
            const sel = el('select', { 'data-credit-invoice': String(c.id) },
              ...mine.map((i) => el('option', { value: String(i.id), text: i.number + ' · ' + money(i.outstanding_cents) })));
            act.append(sel, el('button', {
              class: 'btn primary sm', type: 'button', 'data-credit-apply': String(c.id), text: 'Apply',
              onclick: async () => {
                const invoiceId = Number(sel.value);
                if (!invoiceId) { status.textContent = 'That supplier has no open invoice to credit.'; return; }
                try {
                  const out = await postJSON('/api/supplier-credits/' + c.id + '/allocate', { invoiceId, amountCents: null });
                  status.textContent = 'Applied ' + money(out.credit.amountCents - out.credit.unappliedCents) +
                    ' of ' + c.number + ' — invoice now ' + money(out.invoiceOutstandingCents) + ' outstanding, no cash moved';
                  await loadCredits(); await loadInvoices(); await loadSummary();
                } catch (err) { status.textContent = 'Allocation refused: ' + (err.body?.error || err.message); }
              },
            }));
          }
          return [c.number, money(c.amountCents), money(c.allocatedCents), money(c.unappliedCents), c.state, act];
        })));
    } else if (!awaiting.length) {
      parts.push(hint('No supplier credits. A return that is not refunded becomes one.'));
    }
    creditsWrap.replaceChildren(...parts);
  };

  const loadInvoices = async () => {
    const rows = await getJSON('/api/supplier-invoices?status=open').catch(() => []);
    if (!rows.length) { listWrap.replaceChildren(hint('No open supplier invoices.')); return; }
    listWrap.replaceChildren(table(['Number', 'Supplier', 'Date', 'Total', 'Outstanding', 'Status', 'Actions'],
      rows.map((i) => {
        const act = el('span', { class: 'row' });
        if (i.status === 'received') act.append(el('button', { class: 'btn ghost sm', type: 'button', text: 'Match',
          onclick: async () => {
            try { const r = await postJSON('/api/supplier-invoices/' + i.id + '/match', {});
              status.textContent = 'Matched ' + i.number + ': ' + r.match_state + (r.variance_cents ? ' (variance ' + money(r.variance_cents) + ')' : '');
              await loadInvoices(); await loadSummary(); }
            catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); }
          } }));
        if (i.status === 'matched' || i.status === 'disputed') act.append(el('button', { class: 'btn ghost sm', type: 'button', text: 'Approve',
          onclick: async () => {
            try { await postJSON('/api/supplier-invoices/' + i.id + '/approve', {});
              status.textContent = 'Approved ' + i.number; await loadInvoices(); }
            catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); }
          } }));
        if (i.status === 'approved' && accounts.length) act.append(el('button', { class: 'btn primary sm', type: 'button', text: 'Pay',
          onclick: async () => {
            const amount = window.prompt('Amount to pay in cents (blank = ' + i.outstanding_cents + ' outstanding)');
            try {
              const out = await postJSON('/api/supplier-payments', { supplierId: i.supplier_id, accountId: accounts[0].id,
                allocations: [{ invoiceId: i.id, amountCents: amount === null || amount === '' ? null : Number(amount) }] });
              status.textContent = 'Paid ' + money(out.amount_cents) + ' on ' + i.number;
              await loadInvoices(); await loadSummary();
            } catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); }
          } }));
        return [i.number, i.supplier_name, i.invoice_date, money(i.total_cents), money(i.outstanding_cents), i.status, act];
      })));
  };

  const supplierSel = el('select', { name: 'supplierId', class: 'ap-supplier-select' });
  const form = el('form', { class: 'card' },
    el('h2', { text: 'Book a supplier invoice' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Supplier' }), supplierSel),
      el('label', { class: 'field' }, el('span', { text: 'Invoice number' }), el('input', { name: 'number', required: 'required' })),
      el('label', { class: 'field' }, el('span', { text: 'Invoice date' }), el('input', { name: 'invoiceDate', type: 'date', required: 'required' })),
      el('label', { class: 'field' }, el('span', { text: 'Purchase order id' }), el('input', { name: 'poId', type: 'number' })),
      el('label', { class: 'field' }, el('span', { text: 'PO line id' }), el('input', { name: 'poLineId', type: 'number' })),
      el('label', { class: 'field' }, el('span', { text: 'Quantity' }), el('input', { name: 'qty', type: 'number', min: '1', required: 'required' })),
      el('label', { class: 'field' }, el('span', { text: 'Unit cost (cents)' }), el('input', { name: 'unitCost', type: 'number', min: '0', required: 'required' }))),
    el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'submit', text: 'Book invoice' })));

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const d = Object.fromEntries(new FormData(form));
    try {
      const inv = await postJSON('/api/supplier-invoices', {
        supplierId: Number(d.supplierId), poId: d.poId ? Number(d.poId) : null, number: d.number,
        invoiceDate: d.invoiceDate, lines: [{ poLineId: d.poLineId ? Number(d.poLineId) : null,
          qtyInvoiced: Number(d.qty), unitCostCents: Number(d.unitCost) }],
      });
      status.textContent = 'Booked ' + inv.number + ' for ' + money(inv.total_cents);
      form.reset();
      await loadInvoices(); await loadSummary();
    } catch (err) {
      const code = err.body?.error;
      status.textContent = code === 'duplicate_invoice' ? 'Refused: that invoice number is already booked'
        : 'Refused: ' + (code || err.message);
    }
  });

  suppliers = await getJSON('/api/suppliers').catch(() => []);
  accounts = await getJSON('/api/bank/accounts').catch(() => []);
  supplierSel.replaceChildren(...suppliers.map((s) => el('option', { value: String(s.id), text: s.name + ' (' + s.code + ')' })));

  chart().replaceChildren(head('Payables'),
    el('h2', { text: 'Supplier balances' }), summaryWrap,
    el('h2', { text: 'Supplier credits' }), creditsWrap,
    el('h2', { text: 'Open invoices' }), listWrap,
    form, status);
  await loadSummary();
  await loadCredits();
  await loadInvoices();
}


/**
 * Radiology: imaging orders, report authoring and authorised finalisation.
 *
 * A report is a draft until someone holding `result.finalize` signs it off, and after that it is read-only.
 * The workspace shows the draft state plainly so nobody mistakes an unsigned report for a result.
 */
async function radiology() {
  const status = el('p', { class: 'hint', id: 'rad-msg' });
  const wrap = el('div', { id: 'rad-list' });

  const load = async () => {
    const orders = await getJSON('/api/lab/worklist?kind=imaging').catch(() => []);
    if (!orders.length) { wrap.replaceChildren(hint('No imaging orders on the worklist.')); return; }

    const rows = [];
    for (const o of orders) {
      const reports = await getJSON('/api/orders/' + o.id + '/radiology-reports').catch(() => []);
      const draft = (reports ?? []).find((r) => r.status !== 'final');
      const final = (reports ?? []).filter((r) => r.status === 'final');

      const findings = el('textarea', { rows: '2', placeholder: 'Findings', style: 'width:100%' });
      const impression = el('input', { type: 'text', placeholder: 'Impression (required)', style: 'width:100%' });
      const severity = el('select', {},
        ...['routine', 'urgent', 'critical'].map((v) => el('option', { value: v, text: v })));
      const form = el('div', { class: 'stack', style: 'display:none' }, findings, impression, severity);

      const write = el('button', { class: 'btn ghost sm', type: 'button', text: draft ? 'View draft' : 'Write report',
        onclick: async () => {
          form.style.display = form.style.display === 'none' ? '' : 'none';
          if (draft) { findings.value = draft.findings ?? ''; impression.value = draft.impression ?? ''; severity.value = draft.severity ?? 'routine'; }
        } });

      const save = el('button', { class: 'btn primary sm', type: 'button', text: 'Save draft',
        onclick: async (ev) => {
          if (!impression.value.trim()) { status.textContent = 'A report needs an impression.'; return; }
          ev.target.disabled = true;
          try {
            await postJSON('/api/orders/' + o.id + '/radiology-reports', {
              findings: findings.value.trim() || null, impression: impression.value.trim(), severity: severity.value,
            });
            status.textContent = 'Draft saved for ' + o.label;
            await load();
          } catch (err) {
            const code = err.body?.error;
            status.textContent = code === 'draft_exists' ? 'That order already has a draft — finalise it first'
              : 'Refused: ' + (code || err.message);
            ev.target.disabled = false;
          }
        } });

      const finalise = draft
        ? el('button', { class: 'btn primary sm', type: 'button', text: 'Finalise',
            onclick: async (ev) => {
              ev.target.disabled = true;
              try {
                await postJSON('/api/radiology-reports/' + draft.id + '/finalize', {});
                status.textContent = 'Finalised report for ' + o.label;
                await load();
              } catch (err) { status.textContent = 'Refused: ' + (err.body?.error || err.message); ev.target.disabled = false; }
            } })
        : null;

      rows.push([o.label, o.patient_name + ' · ' + o.mrn, o.priority, o.status,
        draft ? 'draft' : (final.length ? 'final (' + final.length + ')' : 'none'),
        el('span', { class: 'row' }, write, save, finalise, form)]);
    }

    wrap.replaceChildren(table(['Order', 'Patient', 'Priority', 'Status', 'Report', 'Actions'], rows));
  };

  chart().replaceChildren(head('Radiology'),
    el('p', { class: 'hint', text: 'A report stays a draft until it is finalised; a final report cannot be edited.' }),
    wrap, status);
  await load();
}


/**
 * Accounting — the general ledger as a workspace, not a report.
 *
 * The screen is deliberately blunt about the two things that make a ledger trustworthy: whether it has been
 * started (with an opening, not by drifting into use), and whether the trial balance and the four reconciliations
 * agree. A refusal (an unbalanced entry, a closed period, a duplicate posting) is shown as the server worded it.
 */
async function accounting() {
  const status = el('p', { class: 'hint', id: 'gl-msg' });
  const stateWrap = el('div', { id: 'gl-state' });
  const trialWrap = el('div', { id: 'gl-trial' });
  const recWrap = el('div', { id: 'gl-recon' });
  const jWrap = el('div', { id: 'gl-journals' });
  const mWrap = el('div', { id: 'gl-mappings' });
  const msg = (t) => { status.textContent = t; };

  const startForm = () => {
    const cutoff = el('input', { type: 'date', id: 'gl-cutoff', value: new Date().toISOString().slice(0, 10) });
    const reason = el('input', { type: 'text', id: 'gl-reason', placeholder: 'why the ledger is being opened' });
    const balances = el('textarea', { id: 'gl-openings', rows: 4,
      placeholder: 'one account per line: code, amount in cents — e.g. 1005, 250000' });
    // the opening has to state the hospital's existing positions; deriving them from the subledger is the
    // difference between an opening that reconciles and one that quietly omits history
    const suggest = el('button', { class: 'btn ghost', type: 'button', id: 'gl-suggest', text: 'Use current subledger balances',
      onclick: async () => {
        try {
          const p = await getJSON('/api/gl/opening-proposal');
          balances.value = p.text;
          msg('Opening proposed from ' + p.lines.length + ' subledger position(s)');
        } catch (err) { msg('Could not propose an opening: ' + (err.body?.error || err.message)); }
      } });
    const btn = el('button', { class: 'btn primary', type: 'button', id: 'gl-start', text: 'Post opening balances',
      onclick: async () => {
        const lines = balances.value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
          const [account, amount] = l.split(/[,\s]+/);
          return { account, amountCents: Number(amount) };
        });
        try {
          const out = await postJSON('/api/gl/start', { cutoff: cutoff.value, reason: reason.value, balances: lines });
          msg('Ledger opened with ' + out.journal.number + ' (' + money(out.journal.totalCents) + ')');
          await load();
        } catch (err) { msg('Refused: ' + (err.body?.error || err.message)); }
      } });
    return el('div', { class: 'form' }, cutoff, reason, balances, suggest, btn);
  };

  const entryForm = () => {
    const date = el('input', { type: 'date', id: 'gl-entry-date', value: new Date().toISOString().slice(0, 10) });
    const memo = el('input', { type: 'text', id: 'gl-entry-memo', placeholder: 'what this entry records' });
    const lines = el('textarea', { id: 'gl-entry-lines', rows: 4,
      placeholder: 'one line per row: account, debit, credit — e.g. 1005, 25000, 0' });
    const btn = el('button', { class: 'btn primary', type: 'button', id: 'gl-post', text: 'Post journal',
      onclick: async () => {
        const parsed = lines.value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
          const [account, debit, credit] = l.split(/[,\s]+/);
          return { account, debitCents: Number(debit || 0), creditCents: Number(credit || 0) };
        });
        try {
          const out = await postJSON('/api/gl/journals', { entryDate: date.value, memo: memo.value, lines: parsed });
          msg('Posted ' + out.journal.number + ' for ' + money(out.journal.totalCents));
          await load();
        } catch (err) { msg('Refused: ' + (err.body?.error || err.message)); }
      } });
    return el('div', { class: 'form' }, date, memo, lines, btn);
  };

  const load = async () => {
    const state = await getJSON('/api/gl').catch((err) => ({ error: err.body?.error || err.message }));
    if (state.error) { stateWrap.replaceChildren(hint('Could not read the ledger: ' + state.error)); return; }
    // Recognising the subledger is an act, not a background job: the operator sees how many documents are waiting
    // and decides when they enter the ledger. That is what keeps historical records from being swept in silently.
    const pendingTotal = state.pending
      ? (state.pending.invoice ?? 0) + (state.pending.payment ?? 0) + (state.pending.bank ?? 0)
        + (state.pending.supplierInvoice ?? 0) + (state.pending.supplierCredit ?? 0)
      : 0;
    const sweep = state.started ? el('button', { class: 'btn ghost', type: 'button', id: 'gl-sync',
      text: 'Recognise pending documents' + (pendingTotal ? ' (' + pendingTotal + ')' : ''),
      onclick: async () => {
        try {
          const out = await postJSON('/api/gl/sync', {});
          msg(out.posted.length ? 'Recognised ' + out.posted.length + ' document(s)' : 'Nothing was waiting to be recognised');
          await load();
        } catch (err) { msg('Refused: ' + (err.body?.error || err.message)); }
      } }) : el('span');

    stateWrap.replaceChildren(
      el('p', { class: 'hint', id: 'gl-state-line',
        text: state.started
          ? 'Ledger open from ' + state.cutoff + ' · ' + state.accounts + ' accounts · ' + (state.trial?.journals ?? 0) + ' journals'
          : 'The ledger has not been started. Nothing is posted until an opening is recorded.' }),
      state.started ? sweep : startForm(),
    );
    if (!state.started) {
      trialWrap.replaceChildren();
      recWrap.replaceChildren();
      jWrap.replaceChildren();
      mWrap.replaceChildren();
      return;
    }

    const [trial, rec, journals, mappings] = await Promise.all([
      getJSON('/api/gl/trial-balance').catch(() => null),
      getJSON('/api/gl/reconciliation').catch(() => null),
      getJSON('/api/gl/journals?limit=20').catch(() => []),
      getJSON('/api/gl/mappings').catch(() => []),
    ]);

    if (trial) {
      trialWrap.replaceChildren(
        el('p', { class: 'hint', id: 'gl-balanced', text: trial.balanced
          ? 'Trial balance agrees: ' + money(trial.totals.debitCents) + ' debits = ' + money(trial.totals.creditCents) + ' credits'
          : 'TRIAL BALANCE DOES NOT AGREE' }),
        table(['Account', 'Name', 'Debit', 'Credit', 'Balance'],
          trial.accounts.map((a) => [a.code, a.name, money(a.debitCents), money(a.creditCents), money(a.balanceCents)])),
      );
    }

    if (rec) {
      recWrap.replaceChildren(
        el('p', { class: 'hint', id: 'gl-recon-line', text: rec.ok
          ? 'Every subledger agrees with the ledger (' + rec.items.length + ' checks)'
          : 'Reconciliation differences: ' + rec.items.filter((i) => i.differenceCents !== 0).length }),
        table(['Check', 'Ledger', 'Subledger', 'Difference'],
          rec.items.map((i) => [i.name, money(i.glCents), money(i.subledgerCents), money(i.differenceCents)])),
        (rec.alerts && rec.alerts.length)
          ? el('p', { class: 'hint', id: 'gl-alerts',
            text: 'Changed after the ledger opened, and already inside the opening balance — post an adjusting journal: '
              + rec.alerts.map((a) => a.reference).join(', ') })
          : el('span'),
      );
    }

    jWrap.replaceChildren(
      table(['Number', 'Date', 'Memo', 'Amount', 'Status', ''],
        journals.map((j) => [j.number, j.entryDate, j.memo, money(j.totalCents), j.status, el('span', {},
          j.status === 'posted' ? el('button', { class: 'btn ghost sm', type: 'button', 'data-reverse': String(j.id),
            text: 'Reverse', onclick: async () => {
              const reason = window.prompt('Why reverse ' + j.number + '?');
              if (!reason) return;
              try {
                const out = await postJSON('/api/gl/journals/' + j.id + '/reverse', { reason });
                msg('Reversed ' + out.original.number + ' with ' + out.reversal.number);
                await load();
              } catch (err) { msg('Refused: ' + (err.body?.error || err.message)); }
            } }) : el('span', { class: 'hint', text: 'reversed' }))])),
      entryForm(),
    );

    mWrap.replaceChildren(
      table(['Event', 'Debit', 'Credit', 'Meaning'],
        mappings.map((m) => [m.kind, m.debit_code ?? '—', m.credit_code ?? '—', m.description ?? ''])),
    );
  };

  chart().replaceChildren(head('Accounting'),
    el('h2', { text: 'Ledger' }), stateWrap,
    el('h2', { text: 'Trial balance' }), trialWrap,
    el('h2', { text: 'Reconciliation' }), recWrap,
    el('h2', { text: 'Journals' }), jWrap,
    el('h2', { text: 'Mappings' }), mWrap,
    status);
  await load();
}


/**
 * Company — the hospital's own record, its banks, and transfers between its accounts.
 *
 * This is the original company module: the legal identity and tax registrations, a bank master, the accounts held at
 * those banks, and movements between them. The general ledger is a separate, approved enhancement and is not shown
 * here; nothing on this screen posts an accounting entry.
 */
async function company() {
  const status = el('p', { class: 'hint', id: 'company-msg' });
  const profileWrap = el('div', { id: 'company-profile' });
  const bankWrap = el('div', { id: 'company-banks' });
  const acctWrap = el('div', { id: 'company-accounts' });
  const xferWrap = el('div', { id: 'company-transfers' });
  const msg = (t) => { status.textContent = t; };

  const field = (id, label, value, type = 'text') => el('label', { class: 'field' },
    el('span', { text: label }), el('input', { id, type, value: value ?? '' }));

  const load = async () => {
    const data = await getJSON('/api/company').catch((err) => ({ error: err.body?.error || err.message }));
    if (data.error) { profileWrap.replaceChildren(hint('Could not read the company record: ' + data.error)); return; }

    const p = data;
    const save = el('button', { class: 'btn primary', type: 'button', id: 'company-save', text: 'Save company record',
      onclick: async () => {
        const pick = (id) => document.getElementById(id).value;
        try {
          await postJSON('/api/company', {
            companyName: pick('company-name'), legalName: pick('company-legal'), taxId: pick('company-tax'),
            commercialRegistration: pick('company-cr'), phone: pick('company-phone'), email: pick('company-email'),
            address: pick('company-address'), city: pick('company-city'), country: pick('company-country'),
            currency: pick('company-currency'), defaultTaxBp: Math.round(Number(pick('company-tax-rate') || 0) * 100),
          });
          msg('Company record saved');
          await load();
        } catch (err) { msg('Refused: ' + (err.body?.error || err.message)); }
      } });
    profileWrap.replaceChildren(el('div', { class: 'form grid' },
      field('company-name', 'Company name', p.companyName),
      field('company-legal', 'Legal name', p.legalName),
      field('company-tax', 'Tax / VAT id', p.taxId),
      field('company-cr', 'Commercial registration', p.commercialRegistration),
      field('company-phone', 'Phone', p.phone),
      field('company-email', 'Email', p.email),
      field('company-address', 'Address', p.address),
      field('company-city', 'City', p.city),
      field('company-country', 'Country', p.country),
      field('company-currency', 'Currency', p.currency),
      field('company-tax-rate', 'Default tax %', (Number(p.defaultTaxBp ?? 0) / 100).toFixed(2), 'number'),
      save), el('p', { class: 'hint', id: 'company-updated',
        text: 'Last saved ' + (p.updatedAt ?? 'never') }));

    const bankName = el('input', { id: 'company-bank-name', type: 'text', placeholder: 'bank name' });
    const swift = el('input', { id: 'company-bank-swift', type: 'text', placeholder: 'SWIFT / BIC (optional)' });
    bankWrap.replaceChildren(
      table(['Bank', 'SWIFT', ''], (data.banks ?? []).map((b) => [b.name, b.swift ?? '—', ''])),
      el('div', { class: 'form' }, bankName, swift, el('button', { class: 'btn', type: 'button', id: 'company-bank-add',
        text: 'Add bank', onclick: async () => {
          try {
            await postJSON('/api/company/banks', { name: bankName.value, swift: swift.value || null });
            msg('Bank added');
            await load();
          } catch (err) { msg('Refused: ' + (err.body?.error || err.message)); }
        } })),
    );

    acctWrap.replaceChildren(table(['Account', 'Kind', 'Bank', 'Number', 'Balance', 'Bank & number', ''],
      (data.accounts ?? []).map((a) => {
        const sel = el('select', { 'data-acct-bank': String(a.id) },
          el('option', { value: '', text: '— bank —' }),
          ...(data.banks ?? []).map((b) => el('option', { value: String(b.id), text: b.name,
            selected: a.bankId === b.id ? 'selected' : null })));
        const num = el('input', { 'data-acct-no': String(a.id), type: 'text', value: a.accountNo ?? '' });
        return [a.name, a.kind, a.bankName ?? '—', num, money(a.balanceCents), el('button', {
          class: 'btn ghost sm', type: 'button', 'data-acct-save': String(a.id), text: 'Save',
          onclick: async () => {
            try {
              await postJSON('/api/company/accounts/' + a.id, { bankId: Number(sel.value) || null, accountNo: num.value });
              msg('Account updated');
              await load();
            } catch (err) { msg('Refused: ' + (err.body?.error || err.message)); }
          },
        }), sel];
      })));

    const from = el('select', { id: 'company-xfer-from' },
      ...(data.accounts ?? []).map((a) => el('option', { value: String(a.id), text: a.name })));
    const to = el('select', { id: 'company-xfer-to' },
      ...(data.accounts ?? []).map((a) => el('option', { value: String(a.id), text: a.name })));
    if (to.options.length > 1) to.value = to.options[1].value;
    const src = el('input', { id: 'company-xfer-src', type: 'number', placeholder: 'amount sent (cents)' });
    const dst = el('input', { id: 'company-xfer-dst', type: 'number', placeholder: 'amount received (cents, optional)' });
    const by = el('input', { id: 'company-xfer-by', type: 'text', placeholder: 'transferred by' });
    xferWrap.replaceChildren(
      el('div', { class: 'form' }, from, to, src, dst, by, el('button', {
        class: 'btn primary', type: 'button', id: 'company-xfer-go', text: 'Transfer',
        onclick: async () => {
          try {
            const out = await postJSON('/api/bank/transfer', {
              fromAccountId: Number(from.value), toAccountId: Number(to.value),
              amountCents: Number(src.value), destAmountCents: dst.value === '' ? null : Number(dst.value),
              transferredBy: by.value,
            });
            msg('Transferred ' + money(out.amountSrcCents) + ' → ' + money(out.amountDestCents)
              + (out.differenceCents ? ' (difference ' + money(out.differenceCents) + ')' : ''));
            await load();
          } catch (err) { msg('Refused: ' + (err.body?.error || err.message)); }
        },
      })),
      table(['When', 'From', 'To', 'Sent', 'Received', 'By'],
        (data.transfers ?? []).map((t) => [t.at, t.from ?? '—', t.to ?? '—', money(t.amountSrcCents),
          money(t.amountDestCents), t.transferredBy ?? '—'])),
    );
  };

  chart().replaceChildren(head('Company'),
    el('h2', { text: 'Company record' }), profileWrap,
    el('h2', { text: 'Banks' }), bankWrap,
    el('h2', { text: 'Bank accounts' }), acctWrap,
    el('h2', { text: 'Transfers' }), xferWrap,
    status);
  await load();
}


/* ---------------------------------------------------------------- nursing records (HM7-20) */

function nursingCard() {
  const noteMsg = el('p', { class: 'hint', id: 'nurse-msg' });
  const template = el('select', { id: 'nurse-template' });
  const body = el('textarea', { id: 'nurse-body', rows: '4', style: 'width:100%' });
  const shift = el('select', { id: 'nurse-shift' },
    ...['day', 'evening', 'night'].map((x) => el('option', { value: x, text: x })));
  const enc = el('input', { type: 'number', min: '1', placeholder: 'encounter #', id: 'nurse-enc', style: 'width:110px' });
  const noteList = el('div', { id: 'nurse-list' });

  const handShift = el('select', { id: 'handover-shift' },
    ...['day', 'evening', 'night'].map((x) => el('option', { value: x, text: x })));
  const wardSel = el('select', { id: 'handover-ward' });
  const summary = el('textarea', { id: 'handover-summary', rows: '3', style: 'width:100%' });
  const openItems = el('input', { type: 'text', id: 'handover-items', placeholder: 'open items', style: 'width:100%' });
  const handMsg = el('p', { class: 'hint', id: 'handover-msg' });
  const handList = el('div', { id: 'handover-list' });

  const loadTemplates = async () => {
    const rows = await getJSON('/api/nursing/templates').catch(() => []);
    template.replaceChildren(el('option', { value: '', text: '— no template —' }),
      ...rows.map((t) => el('option', { value: t.code, text: t.name, dataset: { body: t.body } })));
    template.addEventListener('change', () => {
      const chosen = template.options[template.selectedIndex];
      const text = chosen?.dataset?.body;
      if (text && !body.value.trim()) body.value = text;
    });
  };

  const loadNotes = async () => {
    const rows = await getJSON('/api/nursing/notes?limit=15').catch(() => []);
    if (!rows.length) { noteList.replaceChildren(hint('No nursing notes recorded yet.')); return; }
    noteList.replaceChildren(table(['When', 'Patient', 'Shift', 'By', 'Note'], rows.map((n) => [
      String(n.created_at).slice(0, 16).replace('T', ' '), n.patient + ' · ' + n.mrn, n.shift, n.author,
      String(n.body).length > 70 ? String(n.body).slice(0, 70) + '…' : n.body,
    ])));
  };

  const loadWards = async () => {
    const rows = await getJSON('/api/wards').catch(() => []);
    wardSel.replaceChildren(el('option', { value: '', text: '— whole hospital —' }),
      ...rows.map((w) => el('option', { value: String(w.ward.id), text: w.ward.name })));
  };

  const loadHandover = async () => {
    const rows = await getJSON('/api/nursing/handover').catch(() => []);
    if (!rows.length) { handList.replaceChildren(hint('No handover recorded yet.')); return; }
    handList.replaceChildren(table(['When', 'Ward', 'Shift', 'By', 'Summary', 'Open'], rows.map((h) => [
      String(h.created_at).slice(0, 16).replace('T', ' '), h.ward ?? '—', h.shift, h.author,
      String(h.summary).length > 60 ? String(h.summary).slice(0, 60) + '…' : h.summary, h.open_items ?? '—',
    ])));
  };

  const saveNote = el('button', { class: 'btn primary sm', type: 'button', text: 'Save note', id: 'nurse-save',
    onclick: async (ev) => {
      ev.target.disabled = true;
      try {
        await postJSON('/api/nursing/notes', {
          encounterId: Number(enc.value), shift: shift.value,
          templateCode: template.value || null, body: body.value,
        });
        noteMsg.textContent = 'Note recorded for encounter ' + enc.value;
        body.value = '';
        await loadNotes();
      } catch (err) {
        const code = err.body?.error;
        noteMsg.textContent = code === 'shift_required' ? 'Choose the shift the note belongs to'
          : code === 'body_required' ? 'A note needs a body'
            : code === 'encounter_not_found' ? 'No such encounter'
              : 'Refused: ' + (code || err.message);
      }
      ev.target.disabled = false;
    } });

  const saveHandover = el('button', { class: 'btn primary sm', type: 'button', text: 'Record handover', id: 'handover-save',
    onclick: async (ev) => {
      ev.target.disabled = true;
      try {
        await postJSON('/api/nursing/handover', {
          wardId: wardSel.value ? Number(wardSel.value) : null,
          shift: handShift.value, summary: summary.value, openItems: openItems.value || null,
        });
        handMsg.textContent = 'Handover recorded';
        summary.value = ''; openItems.value = '';
        await loadHandover();
      } catch (err) {
        handMsg.textContent = 'Refused: ' + (err.body?.error || err.message);
      }
      ev.target.disabled = false;
    } });

  const card = el('section', { class: 'card', id: 'nursing-card' },
    el('h2', { text: 'Nursing record' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Encounter' }), enc),
      el('label', { class: 'field' }, el('span', { text: 'Shift' }), shift),
      el('label', { class: 'field' }, el('span', { text: 'Template' }), template)),
    body, saveNote, noteMsg,
    el('h2', { text: 'Shift handover' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Ward' }), wardSel),
      el('label', { class: 'field' }, el('span', { text: 'Shift' }), handShift)),
    summary, openItems, saveHandover, handMsg,
    el('h2', { text: 'Recent notes' }), noteList,
    el('h2', { text: 'Handover book' }), handList);

  Promise.all([loadTemplates(), loadNotes(), loadWards(), loadHandover()]).catch(() => {});
  return card;
}


/* ---------------------------------------------------------------- front-desk queue (HM7-19) */

function checkinCard() {
  const msg = el('p', { class: 'hint', id: 'ci-msg' });
  const enc = el('input', { type: 'number', min: '1', id: 'ci-enc', placeholder: 'encounter #', style: 'width:120px' });
  const room = el('input', { type: 'text', id: 'ci-room', placeholder: 'room / bay', style: 'width:150px' });
  const wrap = el('div', { id: 'ci-list' });

  const load = async () => {
    const rows = await getJSON('/api/checkins').catch(() => []);
    if (!rows.length) { wrap.replaceChildren(hint('Nobody is in the queue.')); return; }
    const act = (c) => {
      const step = (label, path) => el('button', { class: 'btn ghost sm', type: 'button', text: label,
        id: `ci-${path}-${c.id}`,
        onclick: async (ev) => {
          ev.target.disabled = true;
          try {
            await postJSON('/api/checkins/' + c.id + '/' + path, {});
            msg.textContent = c.queue_no + ' → ' + label;
            await load();
          } catch (err) {
            msg.textContent = 'Refused: ' + (err.body?.error || err.message);
            ev.target.disabled = false;
          }
        } });
      if (c.status === 'waiting') return el('span', { class: 'row' }, step('Call', 'call'), step('Leave', 'leave'));
      if (c.status === 'called') return el('span', { class: 'row' }, step('Start', 'start'), step('Leave', 'leave'));
      if (c.status === 'in_consultation') return step('Close', 'close');
      return el('span', { class: 'chip', text: c.status });
    };
    wrap.replaceChildren(table(['Queue', 'Patient', 'Room', 'Status', 'Arrived', 'Action'], rows.map((c) => [
      c.queue_no, c.patient_name + ' · ' + c.mrn, c.room ?? '—', c.status,
      String(c.arrived_at).slice(11, 16), act(c),
    ])));
  };

  const go = el('button', { class: 'btn primary sm', type: 'button', text: 'Check in', id: 'ci-go',
    onclick: async (ev) => {
      ev.target.disabled = true;
      try {
        const out = await postJSON('/api/checkins', { encounterId: Number(enc.value), room: room.value || null });
        msg.textContent = 'Checked in ' + out.queue_no + ' (' + out.patient_name + ')';
        enc.value = ''; room.value = '';
        await load();
      } catch (err) {
        const code = err.body?.error;
        msg.textContent = code === 'already_checked_in' ? 'That encounter is already in the queue'
          : code === 'encounter_not_found' ? 'No such encounter'
            : 'Refused: ' + (code || err.message);
      }
      ev.target.disabled = false;
    } });

  const card = el('section', { class: 'card', id: 'checkin-card' },
    el('h2', { text: 'Front desk queue' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Encounter' }), enc),
      el('label', { class: 'field' }, el('span', { text: 'Room' }), room)),
    go, msg, wrap);
  load().catch(() => {});
  return card;
}


/* ---------------------------------------------------------------- materials and the plan workflow (HM7-25/27) */

function materialsCard() {
  const enc = el('input', { type: 'number', min: '1', id: 'mat-enc', placeholder: 'encounter #', style: 'width:120px' });
  const bom = el('select', { id: 'mat-bom' });
  const msg = el('p', { class: 'hint', id: 'mat-msg' });
  const list = el('div', { id: 'mat-list' });

  const tpl = el('select', { id: 'plan-tpl' });
  const start = el('input', { type: 'date', id: 'plan-start' });
  const planMsg = el('p', { class: 'hint', id: 'plan-msg' });
  const planWrap = el('div', { id: 'plan-list' });

  const loadBoms = async () => {
    const rows = await getJSON('/api/boms').catch(() => []);
    bom.replaceChildren(...rows.map((b) => el('option', { value: b.code, text: b.name + ' (' + b.lines + ' items)' })));
  };
  const loadTemplates = async () => {
    const rows = await getJSON('/api/treatment-plans/templates').catch(() => []);
    tpl.replaceChildren(...rows.map((t) => el('option', { value: t.code, text: t.name + ' (' + t.steps + ' steps)' })));
  };
  const loadMaterials = async () => {
    if (!enc.value) return;
    const rows = await getJSON('/api/encounters/' + Number(enc.value) + '/materials').catch(() => []);
    if (!rows.length) { list.replaceChildren(hint('No materials issued for that encounter.')); return; }
    list.replaceChildren(table(['Item', 'Qty', 'Cost/unit', 'Charged', 'Status', 'Return'], rows.map((m) => [
      m.item_name, String(m.qty), money(m.unit_cost_cents), money(m.charged_cents), m.status,
      m.status === 'issued'
        ? el('button', { class: 'btn ghost sm', type: 'button', text: 'Return', id: 'mat-return-' + m.id,
            onclick: async () => {
              const reason = window.prompt('Why is this material being returned?');
              if (!reason) { msg.textContent = 'A return needs a reason.'; return; }
              try {
                await postJSON('/api/materials/' + m.id + '/return', { reason });
                msg.textContent = 'Returned ' + m.item_name;
                await loadMaterials();
              } catch (err) { msg.textContent = 'Refused: ' + (err.body?.error || err.message); }
            } })
        : el('span', { class: 'chip', text: m.status }),
    ])));
  };
  const loadPlan = async () => {
    if (!enc.value) return;
    const rows = await getJSON('/api/encounters/' + Number(enc.value) + '/treatment-plan').catch(() => []);
    const active = rows.find((r) => r.status === 'active') ?? rows[0];
    if (!active) { planWrap.replaceChildren(hint('No treatment plan for that encounter.')); return; }
    const plan = await getJSON('/api/treatment-plans/' + active.id).catch(() => null);
    if (!plan) { planWrap.replaceChildren(hint('Could not read the plan.')); return; }
    planWrap.replaceChildren(table(['Due', 'Code', 'Step', 'Status', 'Action'], plan.entries.map((e) => [
      e.due_on, e.code, e.name, e.status,
      e.status === 'pending'
        ? el('span', { class: 'row' },
          el('button', { class: 'btn primary sm', type: 'button', text: 'Done', id: 'plan-done-' + e.id,
            onclick: async () => {
              try {
                await postJSON('/api/treatment-plans/' + plan.id + '/entries/' + e.id + '/complete', {});
                planMsg.textContent = 'Completed ' + e.name;
                await loadPlan();
              } catch (err) { planMsg.textContent = 'Refused: ' + (err.body?.error || err.message); }
            } }),
          el('button', { class: 'btn ghost sm', type: 'button', text: 'Dismiss', id: 'plan-dismiss-' + e.id,
            onclick: async () => {
              const reason = window.prompt('Why is this step dismissed?');
              if (!reason) { planMsg.textContent = 'A dismissal needs a reason.'; return; }
              try {
                await postJSON('/api/treatment-plans/' + plan.id + '/entries/' + e.id + '/dismiss', { reason });
                planMsg.textContent = 'Dismissed ' + e.name;
                await loadPlan();
              } catch (err) { planMsg.textContent = 'Refused: ' + (err.body?.error || err.message); }
            } }))
        : el('span', { class: 'chip', text: e.status }),
    ])));
  };

  const issue = el('button', { class: 'btn primary sm', type: 'button', text: 'Issue kit', id: 'mat-issue',
    onclick: async (ev) => {
      ev.target.disabled = true;
      try {
        const out = await postJSON('/api/encounters/' + Number(enc.value) + '/materials', { bomCode: bom.value });
        msg.textContent = 'Issued ' + out.issued.length + ' item(s) — charged ' + money(out.chargedCents);
        await loadMaterials();
      } catch (err) { msg.textContent = 'Refused: ' + (err.body?.error || err.message); }
      ev.target.disabled = false;
    } });

  const assign = el('button', { class: 'btn primary sm', type: 'button', text: 'Assign plan', id: 'plan-assign',
    onclick: async (ev) => {
      ev.target.disabled = true;
      try {
        const out = await postJSON('/api/encounters/' + Number(enc.value) + '/treatment-plan',
          { templateCode: tpl.value, startDate: start.value || null });
        planMsg.textContent = 'Plan ' + out.id + ' assigned with ' + out.entries.length + ' step(s)';
        await loadPlan();
      } catch (err) {
        planMsg.textContent = err.body?.error === 'plan_active' ? 'That encounter already has an active plan'
          : 'Refused: ' + (err.body?.error || err.message);
      }
      ev.target.disabled = false;
    } });

  const card = el('section', { class: 'card', id: 'materials-card' },
    el('h2', { text: 'Materials and treatment plan' }),
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Encounter' }), enc),
      el('label', { class: 'field' }, el('span', { text: 'Kit' }), bom)),
    issue, msg,
    el('h2', { text: 'Issued materials' }), list,
    el('div', { class: 'form-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Plan template' }), tpl),
      el('label', { class: 'field' }, el('span', { text: 'Start' }), start)),
    assign, planMsg,
    el('h2', { text: 'Plan steps' }), planWrap);

  Promise.all([loadBoms(), loadTemplates()]).catch(() => {});
  enc.addEventListener('change', () => { loadMaterials().catch(() => {}); loadPlan().catch(() => {}); });
  return card;
}

const ROUTES = {
  dashboard,
  reception,
  appointments,
  tasks,
  messages,
  optical,
  wards,
  laboratory: () => worklist('lab', 'Laboratory worklist'),
  radiology,
  pharmacy,
  billing,
  procurement,
  banking,
  payables,
  accounting,
  company,
  reports,
  administration,
};

export async function openDepartment(id) {
  const fn = ROUTES[id];
  if (!fn) return;
  chart().replaceChildren(head('Loading…'), el('div', { class: 'muted', text: 'Loading department…' }));
  try {
    await fn();
    document.querySelectorAll('.dept').forEach((b) => b.classList.toggle('active', b.dataset.dept === id));
  } catch (err) {
    chart().replaceChildren(head('Department unavailable'), el('p', { class: 'hint', text: err.message }));
  }
}

export function wireDepartments() {
  const nav = document.getElementById('dept-nav');
  if (!nav) return;
  nav.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.dept');
    if (btn) openDepartment(btn.dataset.dept);
  });
}

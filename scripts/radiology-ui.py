import pathlib

p = pathlib.Path('web/departments.js')
s = p.read_text(encoding='utf-8')

fn = r'''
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

      const write = el('button', { class: 'btn ghost sm', type: 'button', text: draft ? 'Edit draft' : 'Write report',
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

const ROUTES = {'''
s = s.replace('const ROUTES = {', fn, 1)
s = s.replace("  radiology: () => worklist('imaging', 'Radiology worklist'),", '  radiology,', 1)
p.write_text(s, encoding='utf-8')
print('radiology workspace added')

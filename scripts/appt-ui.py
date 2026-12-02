import pathlib

p = pathlib.Path('web/departments.js')
s = p.read_text(encoding='utf-8')

old = """  const loadList = async () => {
    const rows = await getJSON('/api/appointments?day=' + dayInput.value).catch(() => []);
    listWrap.replaceChildren(rows.length
      ? table(['Time', 'Patient', 'Clinician', 'Room', 'Duration', 'Status'],
        rows.map((a) => [String(a.starts_at ?? '').slice(11, 16), (a.full_name ?? '') + ' · ' + (a.mrn ?? ''),
          a.clinician_name ?? '—', a.resource_name ?? '—', (a.duration_min ?? 30) + ' min', a.status]))
      : hint('No appointments on ' + dayInput.value + '.'));
  };"""
assert old in s, 'loadList anchor not found'

new = """  const loadList = async () => {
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
            msg.textContent = 'Cancelled ' + (a.mrn ?? '') + ' — ' + String(a.starts_at ?? '').slice(11, 16);
            await loadList();
          } catch (err) {
            msg.textContent = 'Could not cancel: ' + (err.body?.error || err.message);
            ev.target.disabled = false;
          }
        } });
      return open ? el('span', { class: 'row' }, reshuffle, cancel) : el('span', { class: 'hint', text: a.status });
    };

    listWrap.replaceChildren(table(['Time', 'Patient', 'Clinician', 'Room', 'Duration', 'Status', 'Actions'],
      rows.map((a) => [String(a.starts_at ?? '').slice(11, 16), (a.full_name ?? '') + ' · ' + (a.mrn ?? ''),
        a.clinician_name ?? '—', a.resource_name ?? '—', (a.duration_min ?? 30) + ' min', a.status, act(a)])));
  };"""

s = s.replace(old, new, 1)
p.write_text(s, encoding='utf-8')
print('appointment row controls added')

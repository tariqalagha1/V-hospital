import json, pathlib

# ---- parity: one cross-cutting surface moves, and the reason is recorded ---------------------------------
p = pathlib.Path('docs/parity.json')
d = json.loads(p.read_text(encoding='utf-8'))
before = dict(d['score'])

row = next(f for f in d['features'] if f['feature'] == 'Reports/printing')
row['status'] = 'PARTIAL'
row['vh'] = ('report designer: stored template (name, folder, dataset, columns, filters, sort, layout, read/write roles), '
             'dataset-whitelisted rendering with bound parameters, preview, browser print, CSV export, versioned re-editing, '
             'append-only run history (verified in packaged Electron)')
row['gap'] = ('no shipped template library (HM7 carries 86), no RTF/banded layout editor with images or sub-reports, '
              'no scheduled or emailed delivery, no company consolidate reporting')

# ReportsModule keeps its claim ("86 templates, VH has none") — the library is still empty — but the row must not
# pretend the module is absent when a designer now exists.
mod = next(f for f in d['features'] if f['feature'] == 'ReportsModule')
mod['gap'] = ('86 shipped templates and the RTF/banded designer remain absent; VH now has an authored-template designer '
              'over a whitelisted dataset with print and CSV, but no template library to inherit')

weights = d['methodology']['weights']
counts = {}
for f in d['features']:
    counts[f['status']] = counts.get(f['status'], 0) + 1
weighted = sum(weights.get(f['status'], 0) for f in d['features'])
surfaces = len(d['features'])
d['score'] = {'weighted': round(weighted, 2), 'surfaces': surfaces, 'percent': round(weighted / surfaces * 100, 2)}

d.setdefault('history', []).append({
    'change': 'Reports/printing MISSING -> PARTIAL after the report designer was verified in packaged Electron',
    'before': before,
    'after': d['score'],
    'counts': counts,
    'evidence': 'docs/evidence/B07.json (harness scenario "reports")',
    'note': 'ReportsModule stays MISSING for its own claim — the 86-template library is genuinely absent; only the '
            'cross-cutting reporting/printing capability is scored as partial.',
})
p.write_text(json.dumps(d, indent=2) + '\n', encoding='utf-8')
print('parity', before, '->', d['score'], counts)

# ---- the open original requirements keep their status; their implementation note is updated --------------
q = pathlib.Path('docs/original-requirements.json')
o = json.loads(q.read_text(encoding='utf-8'))
items = o['requirements']
for r in items:
    if r['id'] in ('HM7-45', 'HM7-61'):
        r['current_implementation'] = ('server/reports.mjs + web/departments.js: stored report templates over a dataset '
                                       'whitelist (invoices, payments, refunds, appointments, admissions, stock, patients), '
                                       'column/filter/sort selection, layout, preview, print, CSV, run history; role-gated read')
        r['missing_functionality'] = ('shipped template library (86), RTF/banded designer with images and sub-reports, '
                                      'scheduled delivery' if r['id'] == 'HM7-45' else
                                      'shipped template library (86), banded/RTF layout, scheduled delivery')
    if r['id'] == 'HM7-45':
        r['status'] = 'in_progress'
q.write_text(json.dumps(o, indent=2) + '\n', encoding='utf-8')
print('original requirements annotated; open count', sum(1 for r in items if r.get('status') == 'open'))

import json, pathlib
from collections import Counter

p = json.loads(pathlib.Path('docs/parity.json').read_text(encoding='utf-8'))
q = json.loads(pathlib.Path('docs/requirements.json').read_text(encoding='utf-8'))

mods = [
 ('patients','Patients and demographics','server/patients.mjs','yes','yes','reception + chart','none','MATCHED','-','search, detail, allergies, encounters; duplicate override audited'),
 ('scheduling','Appointments','server/scheduling.mjs','yes','yes','appointments','none','PARTIAL','-','booking, overlap refusal, working hours; HM7 slot templates unverified'),
 ('wards','Wards and admissions','server/repo.mjs','yes','yes','wards','none','PARTIAL','-','admit/transfer/discharge; bed board partial'),
 ('nursing','Nursing and NEWS2','server/nursing.mjs','yes','yes','chart tab only','none','PARTIAL','-','NEWS2 scoring; no ward nursing worklist parity'),
 ('orders','Clinical orders','server/orders.mjs','yes','yes','chart tab only','none','PARTIAL','-','order entry with result links'),
 ('lab','Laboratory','server/lab.mjs','yes','yes','laboratory','none','PARTIAL','-','specimen lifecycle; analyser interface not reconstructed'),
 ('radiology','Radiology','none','no','no','radiology scaffold','none','MISSING','GUI-03','no imaging module; Imaging_Edit is MISSING in parity'),
 ('pharmacy','Pharmacy and dispensing','server/pharmacy.mjs','yes','yes','pharmacy','medication','PARTIAL','MED-01/02/03','units, FEFO allocations, returns, per-dispense billing'),
 ('stock','Inventory','server/stock.mjs','yes','yes','pharmacy + procurement','procurement','PARTIAL','-','receipt/adjust/write-off with pack conversion'),
 ('billing','Billing and payments','server/billing.mjs','yes','yes','billing','deposits','PARTIAL','FIN-01/02','invoice, payment, deposit link, idempotent retries'),
 ('insurance','Insurance and claims','server/insurance.mjs','yes','yes','billing partial','none','PARTIAL','-','policy and claim records; batch export unverified'),
 ('finance','Finance and cashier','server/finance.mjs','yes','yes','banking','none','PARTIAL','-','shifts and cash-up; no HM7 general ledger'),
 ('procurement','Procurement','server/procurement.mjs','yes','yes','procurement','procurement','PARTIAL','-','supplier, purchase order, receipt with lot and expiry'),
 ('payables','Accounts payable','server/payables.mjs','yes','yes','payables','payables','MISSING','-','three-way match and partial payment; approved extension'),
 ('banking','Banking','server/banking.mjs','yes','yes','banking','banking, deposits','MISSING','FIN-01','accounts, ledger, transfer, patient deposits; approved extension'),
 ('optical','Optical retail','server/optical.mjs','yes','yes','optical','none','MISSING','-','prescriptions, orders, workshop; approved extension'),
 ('tasks','Tasks and events','server/tasks.mjs','yes','yes','tasks','none','MISSING','-','work items; approved extension'),
 ('comms','Internal communications','server/comms.mjs','yes','yes','messages','none','PARTIAL','GUI-06','threads and read state; graphical transaction unverified'),
 ('forms','Forms and templates','server/forms.mjs','yes','yes','forms','none','PARTIAL','-','templates and submissions'),
 ('catalogue','Documents and catalogue','server/catalogue.mjs','yes','yes','chart tab only','none','PARTIAL','-','document upload; HM7 document workflow absent'),
 ('reports','Reports and printing','none','no','no','reports scaffold','none','MISSING','B07','one CSV export endpoint; HM7 report designer absent'),
 ('ai','AI services','server/ai.mjs + ai/','yes','yes','assistant','none','ENHANCED','-','never writes clinical data'),
 ('auth','Roles and permissions','server/auth.mjs','yes','yes','administration','none','MATCHED','-','permission matrix, sessions, MFA'),
 ('audit','Audit history','server/repo.mjs','yes','yes','administration','none','MATCHED','-','append-only audit trail'),
 ('electron','Electron desktop','desktop/main.cjs','yes','yes','whole application','dashboard, chart, departments','ENHANCED','-','packaged, CSP, verification harness'),
]

matrix = {
 'generated_for': 'VH-MASTER-RECONCILIATION-001',
 'sources': [
   'docs/parity.json — 67-feature inventory, weighted 18.5/67 = 27.61%',
   'docs/PARITY.md, docs/MCS-01-MATRIX.md, docs/parity-score.json',
   'docs/HM7-INSURANCE-DISCOVERY.md, docs/ADR-001-database.md, docs/hm7/',
   'HM7 reference installation (read-only): C:/Users/Win10/AppData/Local/Vertikal Systems/Hospital Manager 7/demo.db.db3',
   'checkpoints P11-02 to P12-BETA-08-app-20261201-200629',
   'docs/requirements.json (corrective queue) and docs/evidence/*.json (graphical runs)',
   'live source: 31 server modules, 146 API routes, db/schema v29, 30 test files, desktop/',
 ],
 'separated_ledgers': {
   'original_hm7_parity': {'denominator': 67, 'weighted': 18.5, 'percent': 27.61,
     'by_status': dict(Counter(f['status'] for f in p['features']))},
   'approved_extensions': ['payables', 'banking', 'optical', 'tasks', 'ai assistance', 'MFA'],
   'corrective_queue': {'total': 13,
     'accepted': len([r for r in q['requirements'] if r['status'] in ('verified', 'waived')]),
     'open': len([r for r in q['requirements'] if r['status'] in ('open', 'in_progress')]),
     'accepted_ids': [r['id'] for r in q['requirements'] if r['status'] in ('verified', 'waived')],
     'open_ids': [r['id'] for r in q['requirements'] if r['status'] in ('open', 'in_progress')]},
 },
 'baseline_verified': {'schema_version': 29, 'tables': 91, 'suites': '32/32', 'assertions': '416/416',
   'build': '738bb92f2944efe6', 'checkpoint': 'P12-BETA-08-app-20261201-200629',
   'gate': 'FAILED — 8 mandatory requirements outstanding'},
 'modules': [dict(module=m, label=l, source=s, code=code, backend=be, interface=ui, graphical=gfx,
   hm7_parity=par, accepted=acc, note=n) for (m, l, s, code, be, ui, gfx, par, acc, n) in mods],
 'parity_features': p['features'],
 'drift': [
   {'finding': 'parity.json declares a 58-surface denominator in methodology but scores 67 surfaces',
    'impact': 'the 27.61% figure is internally inconsistent; 67 is the scoring denominator',
    'action': 'recorded here, not silently rewritten'},
   {'finding': 'three corrective briefs quoted 11 outstanding requirements while the queue held 8',
    'impact': 'stale reporting, not a code defect',
    'action': 'queue is authoritative: 5 accepted, 8 open'},
   {'finding': 'radiology and reports exist as department headings only',
    'impact': 'parity classes Imaging_Edit and the report designer as MISSING',
    'action': 'GUI-03 and B07 track them'},
   {'finding': 'payables, banking, optical and tasks are extensions with no HM7 counterpart',
    'impact': 'they cannot raise original parity and were never counted in 27.61%',
    'action': 'tracked separately as approved extensions'},
   {'finding': 'the dispense permission is held by clinicians, not the pharmacy role',
    'impact': 'the pharmacy workflow needs a clinician session; found while verifying MED',
    'action': 'recorded; permission model deliberately unchanged'},
 ],
}
pathlib.Path('docs/MASTER-PARITY-MATRIX.json').write_text(json.dumps(matrix, indent=2) + '\n', encoding='utf-8')
print('matrix written:', len(matrix['modules']), 'modules,', len(matrix['parity_features']), 'features,', len(matrix['drift']), 'drift findings')

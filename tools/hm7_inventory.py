"""HM7 → VH module inventory.

The P10 schema map classified 133 of 243 tables as "other", which is not a classification. This
script assigns every VS_* table to a functional domain by name evidence, then measures VH coverage
per domain against the live VH database.

Outputs: docs/hm7/MODULE-INVENTORY.md and docs/hm7/module-inventory.json
"""
import json
import sqlite3
from collections import defaultdict, OrderedDict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MAP = ROOT / 'docs/hm7/schema-map.json'
HOSP = ROOT / 'data/vh.db'
OUT_MD = ROOT / 'docs/hm7/MODULE-INVENTORY.md'
OUT_JSON = ROOT / 'docs/hm7/module-inventory.json'

# ordered: first match wins, so the most specific domains come first
DOMAINS = [
    ('AI', ['AIChat', 'AIModel', 'AIPrompt', 'VS_AI']),
    ('Pharmacy', ['Drug', 'Medicat', 'Prescription', 'Dispense', 'Formulary', 'Interaction',
                  'Pharmacy', 'Therap']),
    ('Insurance & claims', ['Insurance', 'Copayer', 'Payer', 'Claim', 'Eligib', 'Preauthori',
                            'Benefit', 'Coverage']),
    ('Optical retail', ['ContactLens', 'SpectacleLens', 'HardContactPrescription',
                        'SoftContactPrescription', 'RetailSale', 'SpecialOffer', 'Optical']),
    ('Procurement & banking', ['Bank', 'PurchaseOrder', 'Supplier', 'Transfer', 'CostCentre',
                               'PriceList', 'ExchangeRate', 'CompanyAccount', 'Import']),
    ('Billing & finance', ['Invoice', 'Payment', 'Receipt', 'Credit', 'Debit', 'Charge', 'Price',
                           'Tariff', 'Currency', 'Tax', 'Discount', 'Ledger', 'Journal',
                           'Account', 'Estimate', 'Quote', 'Cash', 'Exchange']),
    ('Orders, lab & imaging', ['Order', 'Test', 'Result', 'Specimen', 'Sample', 'Analyte',
                               'Culture', 'Imaging', 'Radiolog', 'Panel', 'Investigation']),
    ('Clinical records', ['Encounter', 'Visit', 'Admission', 'Discharge', 'Diagnos', 'Problem',
                          'Allerg', 'Observation', 'Vital', 'Note', 'Progress', 'CarePlan',
                          'Referral', 'Consent', 'Anaesth', 'Surgery', 'Procedure', 'Ward',
                          'Nursing', 'Triage', 'Score', 'InPatient', 'PatientConsultation',
                          'PatientTreatment', 'PatientManagement', 'PatientFinding',
                          'PatientHistory', 'PatientForm', 'PatientReferrer', 'PatientMedical',
                          'MedicalRecord', 'MedicalUnit', 'Medic', 'Ward', 'MedicalAssistant']),
    ('Patient & registration', ['Patient', 'Person', 'Relative', 'Guardian', 'Member', 'Contact',
                                'Address', 'Identity', 'Demograph']),
    ('Inventory & procurement', ['Item', 'Stock', 'Inventory', 'Supplier', 'Purchase',
                                 'BillOfMaterials', 'Warehouse', 'Movement', 'Removal', 'Batch',
                                 'Lot', 'Vendor']),
    ('Scheduling & resources', ['Appointment', 'Calendar', 'Schedule', 'Resource', 'Room', 'Bed',
                                'Slot', 'Roster', 'Shift']),
    ('HR & access control', ['Employee', 'Staff', 'User', 'Role', 'Permission', 'Payroll',
                             'Commission', 'Agent', 'Practitioner', 'Doctor', 'Nurse']),
    ('Forms & templates', ['FormTemplate', 'FormField', 'DataEntryTemplate', 'Questionnaire',
                           'ReportTemplate', 'UIModule']),
    ('Tasks & events', ['Task', 'Event', 'Calendar', 'Resource', 'WorkHour', 'PublicHoliday',
                        'PlanAction', 'TreatmentPlan']),
    ('Documents & content', ['Document', 'File', 'Attach', 'Briefcase', 'Folder', 'Template',
                             'Content', 'CustomText', 'Image', 'Media']),
    ('Communication', ['Communication', 'Email', 'SMS', 'Campaign', 'Message', 'Notification',
                       'Newsletter', 'Reminder', 'MedicalChannel', 'MedicalMessage',
                       'Distribution', 'WebSync', 'WebUser']),
    ('Reporting & audit', ['Report', 'Log', 'Audit', 'Commit', 'History', 'Statistic', 'Snapshot']),
    ('System & configuration', ['Setting', 'Config', 'Option', 'Preference', 'Device', 'Biometric',
                                'Sync', 'Migration', 'Version', 'Sequence', 'Lookup', 'Dictionary',
                                'Type', 'Category', 'Custom', 'Module', 'Plugin', 'License',
                                'Company', 'Branch', 'Location', 'CurrencyRate', 'Country',
                                'Language', 'Number', 'System', 'Group', 'Tag', 'Reference',
                                'ServiceType', 'MeasurementUnit', 'DiseaseClassification',
                                'DiseaseGroup', 'OtherDisease', 'DbLock', 'Module', 'Plugin',
                                'UIModule']),
]

# HM7 core concept -> VH table(s) that implement it today
VH_COVERAGE = {
    'AI': ['ai_session', 'ai_message', 'ai_prompt', 'ai_suggestion'],
    'Pharmacy': ['drug_catalogue', 'drug_interaction', 'prescription', 'prescription_dispense',
                 'stock_item', 'stock_batch'],
    'Insurance & claims': ['patient_insurance'],
    'Billing & finance': ['invoice', 'invoice_line', 'payment', 'payment_adjustment', 'credit_note',
                          'price_item', 'cashier_shift'],
    'Orders, lab & imaging': ['clinical_order', 'specimen', 'result', 'test_catalogue', 'observation'],
    'Clinical records': ['encounter', 'diagnosis', 'diagnosis_catalogue', 'note', 'patient_allergy'],
    'Patient & registration': ['patient', 'patient_document'],
    'Inventory & procurement': ['stock_item', 'stock_movement', 'stock_reservation'],
    'Scheduling & resources': ['location'],
    'HR & access control': ['app_user', 'auth_session', 'mfa_challenge', 'mfa_recovery_code'],
    'Documents & content': ['patient_document'],
    'Communication': [],
    'Reporting & audit': ['audit_event'],
    'System & configuration': ['schema_migration', 'accession_sequence', 'invoice_sequence',
                               'credit_note_sequence'],
}


def domain_of(name: str) -> str:
    bare = name[3:] if name.startswith('VS_') else name
    for domain, needles in DOMAINS:
        if any(n in bare for n in needles):
            return domain
    return 'unclassified'


def main():
    smap = json.loads(MAP.read_text(encoding='utf-8'))
    inventory = smap['inventory']

    vh = sqlite3.connect(f'file:{HOSP}?mode=ro', uri=True)
    vh_tables = {r[0] for r in vh.execute(
        "select name from sqlite_master where type='table' and name not like 'sqlite_%'")}
    vh_rows = {}
    for t in vh_tables:
        try:
            vh_rows[t] = vh.execute(f'select count(*) from "{t}"').fetchone()[0]
        except sqlite3.Error:
            vh_rows[t] = -1

    by_domain = defaultdict(list)
    for entry in inventory:
        by_domain[domain_of(entry['table'])].append(entry)

    order = [d for d, _ in DOMAINS] + ['unclassified']
    result, lines = OrderedDict(), []
    for domain in order:
        tables = by_domain.get(domain, [])
        if not tables:
            continue
        rows = sum(t['rows'] for t in tables)
        money = sum(1 for t in tables for c in t['columns']
                    if any(k in c['type'].upper() for k in ('REAL', 'DOUBLE', 'DECIMAL'))
                    and any(k in c['name'].lower() for k in ('amount', 'price', 'total', 'cost',
                                                             'paid', 'balance', 'fee', 'charge')))
        vh_impl = [t for t in VH_COVERAGE.get(domain, []) if t in vh_tables]
        vh_missing = [t for t in VH_COVERAGE.get(domain, []) if t not in vh_tables]
        ratio = (len(vh_impl) / len(tables)) if tables else 0.0
        if domain == 'unclassified':
            status = 'UNCLASSIFIED'
        elif not vh_impl:
            status = 'MISSING'
        elif ratio >= 0.6:
            status = 'COVERED'
        elif ratio >= 0.25:
            status = 'PARTIAL'
        else:
            status = 'THIN'
        result[domain] = {
            'hm7_tables': len(tables), 'hm7_rows': rows, 'money_columns': money,
            'vh_tables': vh_impl, 'vh_missing': vh_missing, 'status': status,
            'ratio': round(ratio, 3),
            'most_used': sorted(tables, key=lambda t: -t['rows'])[:5],
        }

    OUT_JSON.write_text(json.dumps(result, indent=2), encoding='utf-8')

    total = sum(v['hm7_tables'] for v in result.values())
    lines.append('# HM7 → VH module inventory\n')
    lines.append(f'Generated from `docs/hm7/schema-map.json` (243 tables, 254 indexes, 0 views, '
                 f'0 triggers, 316 inferred relationships) against the live VH database '
                 f'({len(vh_tables)} tables).\n')
    lines.append('| domain | HM7 tables | HM7 rows | money cols typed float | VH tables | status |')
    lines.append('|---|---|---|---|---|---|')
    for domain, v in result.items():
        lines.append(f"| {domain} | {v['hm7_tables']} | {v['hm7_rows']} | {v['money_columns']} | "
                     f"{len(v['vh_tables'])} | **{v['status']}** |")
    lines.append(f'| **total** | **{total}** | | | **{len(vh_tables)}** | |')
    lines.append('\n## Heaviest tables per domain (by row count)\n')
    for domain, v in result.items():
        top = ', '.join(f"`{t['table']}` ({t['rows']})" for t in v['most_used'])
        lines.append(f'- **{domain}** — {top}')
    lines.append('\n## VH equivalents referenced but absent\n')
    gaps = [(d, m) for d, v in result.items() for m in v['vh_missing']]
    if gaps:
        for d, m in gaps:
            lines.append(f'- {d}: `{m}` — named in the coverage map, not in the schema')
    else:
        lines.append('- none')
    OUT_MD.write_text('\n'.join(lines) + '\n', encoding='utf-8')

    print(f'{len(result)} domains, {total} HM7 tables classified')
    for domain, v in result.items():
        print(f"  {domain:28} hm7={v['hm7_tables']:3}  vh={len(v['vh_tables']):2}  {v['status']}")
    print('written:', OUT_MD.relative_to(ROOT), OUT_JSON.relative_to(ROOT))


if __name__ == '__main__':
    main()

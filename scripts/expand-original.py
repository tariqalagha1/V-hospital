import json, pathlib
from collections import Counter

root = pathlib.Path('.')
parity_path = root / 'docs/parity.json'
p = json.loads(parity_path.read_text(encoding='utf-8'))
feats = p['features']
ui = [f for f in feats if f['module'] != 'Cross-cutting']
cross = [f for f in feats if f['module'] == 'Cross-cutting']
assert len(ui) + len(cross) == len(feats) == 67, (len(ui), len(cross), len(feats))

# --- resolve the 58-vs-67 inconsistency against the reference installation -------------------------
# The methodology text claimed "58 UI feature surfaces ... plus 12 cross-cutting" = 70, while the scored
# inventory holds 55 UI surfaces plus 12 cross-cutting = 67. The reference evidence (165 distinct
# VS_GroupUIPermission.PermissionKey rows, 244 tables, 254 indexes) is unchanged, so the denominator and the
# 27.61 % score stand: only the narrative was wrong.
p['methodology']['denominator'] = (
    '55 UI feature surfaces classified from the reference product\'s 165 distinct '
    'VS_GroupUIPermission.PermissionKey rows, plus 12 cross-cutting capabilities observed in its assemblies '
    'and database, giving the 67 scored surfaces.'
)
p['methodology']['resolution'] = {
    'at': '2026-12-01',
    'issue': 'the methodology text claimed 58 UI surfaces + 12 cross-cutting (=70) while the inventory and score use 67',
    'finding': 'the inventory holds 55 UI surfaces (Medical 27, ERP 16, Base 6, Office 4, Communication 1, Messaging 1) + 12 cross-cutting',
    'reference_evidence': {
        'distinct_permission_keys': 165,
        'tables': 244,
        'indexes': 254,
        'source': 'C:/Users/Win10/AppData/Local/Vertikal Systems/Hospital Manager 7/demo.db.db3 (read-only)',
    },
    'decision': 'the narrative was corrected to 55; the denominator (67) and the score (18.5/67 = 27.61 %) are unchanged',
    'score_impact': 'none',
}
p.setdefault('history', []).append({
    'at': '2026-12-01', 'phase': 'scope reconciliation',
    'change': 'methodology denominator text corrected from 58 to the actual 55 UI surfaces',
    'before': {'weighted': 18.5, 'percent': 27.61},
    'after': {'weighted': 18.5, 'percent': 27.61},
    'methodology': 'unchanged scoring; 67 surfaces, same weights, same score',
})
parity_path.write_text(json.dumps(p, indent=2) + '\n', encoding='utf-8')

# --- expand PARTIAL + MISSING into an executable original-requirements queue -----------------------
def area(module):
    return {'Medical': 'clinical', 'ERP': 'administrative-financial', 'Base': 'platform',
            'Office': 'office', 'Communication': 'communication', 'Messaging': 'communication',
            'Cross-cutting': 'platform'}.get(module, 'platform')

reqs = []
for i, f in enumerate(feats, start=1):
    if f['status'] not in ('PARTIAL', 'MISSING'):
        continue
    rid = 'HM7-%02d' % i
    gap = (f.get('gap') or '').strip()
    reqs.append({
        'id': rid,
        'parity_feature': f['feature'],
        'module': f['module'],
        'area': area(f['module']),
        'original_status': f['status'],
        'original_behaviour': f.get('vh') or None,
        'documented_gap': gap or None,
        'current_implementation': None,
        'missing_functionality': gap or 'not reconstructed — see parity inventory',
        'dependencies': [],
        'acceptance_criteria': [
            'the workflow completes end to end in the packaged Electron application on synthetic data',
            'the database state after the workflow is verified directly',
            'a regression assertion covers the behaviour',
            'parity.json status is upgraded only with that evidence',
        ],
        'evidence_required': ['test suite assertion', 'packaged graphical transaction', 'docs/evidence/<ID>.json'],
        'status': 'open',
        'waived_by': None,
    })

queue = {
    'purpose': 'Original HM7 requirements derived from the 67-feature parity inventory (PARTIAL and MISSING only). '
               'This is the ordered backlog behind corrective requirement B08; it is NOT the corrective queue.',
    'denominator': {'surfaces': 67, 'partial': len([f for f in feats if f['status'] == 'PARTIAL']),
                    'missing': len([f for f in feats if f['status'] == 'MISSING']),
                    'matched': len([f for f in feats if f['status'] == 'MATCHED']),
                    'enhanced': len([f for f in feats if f['status'] == 'ENHANCED'])},
    'rules': {
        'a_feature_may_be_upgraded_only_with_evidence': True,
        'approved_extensions_are_not_in_this_queue': True,
        'waiver_requires': 'waived_by',
    },
    'requirements': reqs,
}
(root / 'docs/original-requirements.json').write_text(json.dumps(queue, indent=2) + '\n', encoding='utf-8')

print('denominator: 55 UI + 12 cross-cutting = 67 (score unchanged 27.61%)')
print('original queue:', len(reqs), 'requirements —', Counter(r['original_status'] for r in reqs))
print('by module:', dict(Counter(r['module'] for r in reqs)))

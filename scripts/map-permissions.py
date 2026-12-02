import sqlite3, re, json, pathlib
from collections import Counter, defaultdict

REF = 'C:/Users/Win10/AppData/Local/Vertikal Systems/Hospital Manager 7/demo.db.db3'
c = sqlite3.connect(f'file:{REF}?mode=ro&immutable=1', uri=True)

tables = [r[0] for r in c.execute("select name from sqlite_master where type='table' order by name")]
vs = [t for t in tables if t.startswith('VS_')]
other = [t for t in tables if not t.startswith('VS_')]
print('tables total:', len(tables), '| VS_*:', len(vs), '| other:', other)

keys = [r[0] for r in c.execute('select distinct PermissionKey from VS_GroupUIPermission order by 1')]
print('distinct permission keys:', len(keys))

# group keys by their first token and by likely domain
groups = Counter(k.split('.')[0].split('_')[0] for k in keys)
print('key groups (top):', groups.most_common(12))
print('sample keys:', keys[:12])

# current VH permission matrix
auth = pathlib.Path('server/auth.mjs').read_text(encoding='utf-8')
vh_perms = sorted(set(re.findall(r"'([a-z]+\.[a-z_.]+)'", auth)))
print('VH permissions declared:', len(vh_perms))

# crude coverage: does a VH permission exist whose first token matches the key's first token?
vh_roots = Counter(p.split('.')[0] for p in vh_perms)
covered, uncovered = [], []
for k in keys:
    root = k.split('.')[0].split('_')[0].lower()
    (covered if root in vh_roots or any(r in k.lower() for r in vh_roots) else uncovered).append(k)
print('keys with an obvious VH counterpart:', len(covered), '| without:', len(uncovered))
print('uncovered sample:', uncovered[:20])

pathlib.Path('docs/HM7-PERMISSION-MAP.json').write_text(json.dumps({
    'source': REF,
    'tables': {'total': len(tables), 'vs_prefix': len(vs), 'other': other},
    'permission_keys': {'distinct': len(keys), 'groups': dict(groups)},
    'vh_permissions': vh_perms,
    'covered': covered,
    'uncovered': uncovered,
}, indent=2) + '\n', encoding='utf-8')

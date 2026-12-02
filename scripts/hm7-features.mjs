/** Derive the reference product's feature inventory from its permission keys. */
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';

const db = new DatabaseSync('C:/Users/tariq/Documents/HM7-binary/app/demo.db.db3', { readOnly: true });
const rows = db.prepare('select PermissionKey, count(*) n from VS_GroupUIPermission group by PermissionKey order by PermissionKey').all();
db.close();

const keys = rows.map((r) => r.PermissionKey);
// e.g. Medical_PatientsModule_Access -> module Medical, feature PatientsModule
const parsed = keys.map((k) => {
  const parts = k.split('_');
  const suffix = parts.at(-1);
  const module = parts[0];
  const feature = parts.slice(1, -1).join('_');
  return { key: k, module, feature, suffix };
}).filter((p) => p.feature);

const byModule = {};
for (const p of parsed) {
  byModule[p.module] ??= new Set();
  byModule[p.module].add(p.feature);
}
const features = Object.fromEntries(Object.entries(byModule).map(([m, s]) => [m, [...s].sort()]));
const total = Object.values(features).reduce((n, a) => n + a.length, 0);

writeFileSync('docs/evidence/hm7-feature-inventory.json', JSON.stringify({
  source: { table: 'VS_GroupUIPermission', rows: keys.length, distinctKeys: new Set(keys).size },
  suffixes: Object.fromEntries(Object.entries(parsed.reduce((acc, p) => { acc[p.suffix] = (acc[p.suffix] ?? 0) + 1; return acc; }, {})).sort((a, b) => b[1] - a[1])),
  features,
  featureCount: total,
}, null, 2));

console.log(JSON.stringify({ distinctKeys: new Set(keys).size, modules: Object.keys(features), featureCount: total, perModule: Object.fromEntries(Object.entries(features).map(([m, a]) => [m, a.length])) }, null, 2));
console.log('\nMedical features:');
console.log(features.Medical?.join('\n'));

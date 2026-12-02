#!/usr/bin/env node
/**
 * HM7 forensic schema map — read-only.
 *
 *   node scripts/hm7-schema-map.mjs [--db <path>] [--out docs/hm7]
 *
 * Complements scripts/hm7-inventory.mjs (which covers modules, UI tree, forms, reports, permissions):
 * this one recovers, per table, the columns, primary keys, declared foreign keys, indexes and
 * constraint posture, and splits relationships into DECLARED (a real FK) and INFERRED (a column
 * named like another table). Nothing is written to the source: the connection is readOnly and every
 * statement is a SELECT or a pragma read.
 */

import { DatabaseSync } from 'node:sqlite';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const dbPath = opt('--db', 'C:/Users/tariq/Documents/HM7-binary/app/demo.db.db3');
const outDir = opt('--out', 'docs/hm7');

const db = new DatabaseSync(dbPath, { readOnly: true });
const all = (sql, ...a) => db.prepare(sql).all(...a);
const safe = (name) => `"${String(name).replace(/"/g, '""')}"`;

const tables = all("select name, sql from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name");
const indexRows = all("select name, tbl_name, sql from sqlite_master where type = 'index' and sql is not null");

const moduleOf = (name) => {
  const n = name.replace(/^VS_/, '');
  if (/^(Patient|Admission|Encounter|Visit|Episode|Clinical|Diagnosis|Vital|Note|Observation|Allerg)/i.test(n)) return 'clinical';
  if (/^(CustomerInvoice|CustomerPayment|SupplierInvoice|SupplierPayment|Financial|Cash|Bank|Payment|Invoice|Receipt|Credit|Debit|Ledger)/i.test(n)) return 'financial';
  if (/^(Item|Stock|Inventory|Warehouse|Batch|Lot|Supplier|Purchase|Price)/i.test(n)) return 'inventory';
  if (/^(User|Role|Permission|Session|Audit|Log|Config|Setting|Parameter|Module|UI|Form)/i.test(n)) return 'platform';
  if (/^(Appointment|Booking|Schedule|Resource)/i.test(n)) return 'scheduling';
  if (/^(Lab|Test|Result|Imaging|Radiology|Specimen)/i.test(n)) return 'laboratory';
  if (/^(Drug|Prescription|Dispense|Medicine|Pharmacy)/i.test(n)) return 'pharmacy';
  if (/^(Employee|Staff|Person|Contact|Company|Partner|Coperator|Operator)/i.test(n)) return 'identity';
  return 'other';
};

const moneyName = /total|amount|price|balance|paid|cost|fee|discount|subtotal|tax/i;
const qtyName = /qty|quantity|stock|dose/i;
const floatType = /REAL|FLOAT|DOUBLE|NUMERIC|DECIMAL/i;

const inventory = [];
const declaredFks = [];
const floatMoney = [];
const floatQuantities = [];

for (const table of tables) {
  const columns = all('select cid, name, type, "notnull" as nn, dflt_value, pk from pragma_table_info(?)', table.name);
  const fks = all('select * from pragma_foreign_key_list(?)', table.name);
  const idx = indexRows.filter((i) => i.tbl_name === table.name).map((i) => ({ name: i.name, unique: /unique/i.test(i.sql) }));
  let rows = null;
  try { rows = db.prepare(`select count(*) as n from ${safe(table.name)}`).get().n; } catch { /* unreadable table */ }

  for (const c of columns) {
    if (moneyName.test(c.name) && floatType.test(c.type ?? '')) floatMoney.push({ table: table.name, column: c.name, type: c.type, module: moduleOf(table.name) });
    if (qtyName.test(c.name) && floatType.test(c.type ?? '')) floatQuantities.push({ table: table.name, column: c.name, type: c.type });
  }
  for (const fk of fks) declaredFks.push({ table: table.name, column: fk.from, references: fk.table, to: fk.to, on_delete: fk.on_delete });

  inventory.push({
    table: table.name,
    module: moduleOf(table.name),
    rows,
    columns: columns.map((c) => ({ name: c.name, type: c.type, notNull: !!c.nn, default: c.dflt_value, pk: !!c.pk })),
    primaryKey: columns.filter((c) => c.pk).map((c) => c.name),
    declaredForeignKeys: fks.length,
    indexes: idx,
    hasCheckConstraint: /check\s*\(/i.test(table.sql ?? ''),
    hasUniqueConstraint: /unique/i.test(table.sql ?? ''),
  });
}

// Table names carry a VS_ prefix and columns use CamelCaseID, so both sides are normalised before
// comparing. An inferred link is still only a hypothesis: it is reported separately from declared FKs.
const byBase = new Map();
for (const t of tables) {
  const base = t.name.replace(/^VS_/, '').toLowerCase();
  byBase.set(base, t.name);
  if (base.endsWith('s')) byBase.set(base.slice(0, -1), t.name);
  if (base.endsWith('es')) byBase.set(base.slice(0, -2), t.name);
}
const declaredKeys = new Set(declaredFks.map((f) => `${f.table}.${f.column}`));
const inferredFks = [];
for (const t of inventory) {
  for (const c of t.columns) {
    if (c.pk || !/(ID|Id|_id)$/.test(c.name) || declaredKeys.has(`${t.table}.${c.name}`)) continue;
    const base = c.name.replace(/(ID|Id|_id)$/, '').toLowerCase();
    if (!base || base === 'id') continue;
    const target = byBase.get(base) ?? byBase.get(`${base}s`) ?? null;
    if (target && target !== t.table) inferredFks.push({ table: t.table, column: c.name, inferred_reference: target, confidence: 'name match only' });
  }
}

const modules = {};
for (const t of inventory) {
  modules[t.module] ??= { tables: 0, rows: 0, list: [] };
  modules[t.module].tables++;
  modules[t.module].rows += t.rows ?? 0;
  modules[t.module].list.push(t.table);
}

const summary = {
  generatedAt: new Date().toISOString(),
  source: dbPath,
  readOnly: true,
  tables: inventory.length,
  indexes: indexRows.length,
  views: all("select count(*) as n from sqlite_master where type = 'view'")[0].n,
  triggers: all("select count(*) as n from sqlite_master where type = 'trigger'")[0].n,
  declaredForeignKeys: declaredFks.length,
  inferredRelationships: inferredFks.length,
  tablesWithCheckConstraints: inventory.filter((t) => t.hasCheckConstraint).length,
  tablesWithUniqueConstraints: inventory.filter((t) => t.hasUniqueConstraint).length,
  floatMoneyColumns: floatMoney.length,
  floatQuantityColumns: floatQuantities.length,
};

mkdirSync(outDir, { recursive: true });
writeFileSync(path.join(outDir, 'schema-map.json'), JSON.stringify({
  summary, modules, inventory, declaredForeignKeys: declaredFks, inferredRelationships: inferredFks,
  floatingPointMoney: floatMoney, floatingPointQuantities: floatQuantities,
}, null, 2) + '\n');

const L = [];
L.push('# HM7 schema map (read-only forensic scan)', '');
L.push(`Generated ${summary.generatedAt} from \`${path.basename(dbPath)}\`. No statement in this scan writes.`);
L.push('', '| measure | value |', '|---|---|');
for (const [k, v] of Object.entries(summary)) if (!['generatedAt', 'source'].includes(k)) L.push(`| ${k} | ${v} |`);
L.push('', '## Modules (grouped by table-name prefix)', '', '| module | tables | rows | example tables |', '|---|---|---|---|');
for (const [m, info] of Object.entries(modules).sort((a, b) => b[1].tables - a[1].tables)) {
  L.push(`| ${m} | ${info.tables} | ${info.rows} | ${info.list.slice(0, 6).join(', ')}${info.list.length > 6 ? ' …' : ''} |`);
}
L.push('', '## Where integrity does not live', '');
L.push(`- declares **${summary.declaredForeignKeys}** foreign keys across ${summary.tables} tables`);
L.push(`- **${summary.tablesWithCheckConstraints}** tables carry a CHECK constraint`);
L.push(`- **${summary.triggers}** triggers and **${summary.views}** views`);
L.push('- consequence: the schema enforces almost nothing; the rules sit in Dotfuscated application code,');
L.push('  which is why the same defects (float money, no acceptance audit) recur across the product.');
L.push('', '## Money and quantity storage', '');
L.push(`- **${summary.floatMoneyColumns} money-bearing columns are floating point or DECIMAL.**`);
L.push(`- **${summary.floatQuantityColumns} quantity-bearing columns are floating point** (stock levels included).`);
L.push('- VH uses integer cents and integer quantities; this is the evidence behind that decision.');
L.push('');
if (floatMoney.length) {
  L.push('| table | column | type | module |', '|---|---|---|---|');
  for (const f of floatMoney.slice(0, 30)) L.push(`| ${f.table} | ${f.column} | ${f.type} | ${f.module} |`);
  L.push('');
}
L.push('## Relationships', '');
L.push(`Declared: ${summary.declaredForeignKeys}. Inferred (name match only, hypotheses not facts): ${summary.inferredRelationships}.`);
L.push('Both sets are in `schema-map.json`, labelled; only the declared set is trustworthy as schema truth.');
L.push('');
writeFileSync(path.join(outDir, 'SCHEMA-MAP.md'), L.join('\n'));

console.log(JSON.stringify(summary, null, 2));
console.log(`written ${path.join(outDir, 'schema-map.json')} and SCHEMA-MAP.md`);

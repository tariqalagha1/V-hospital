/** S1-14 (F-09) — dynamic SQL identifiers pass through an explicit allowlist. */

import { promises as fs } from 'node:fs';
import path from 'node:path';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };

let mod = null;
try { mod = await import('../server/sql-ident.mjs'); } catch { /* reported below */ }

await check('SQL identifier allowlist helper exists and enforces the list', async () => {
  assert(mod && typeof mod.assertSqlIdentifier === 'function', 'server/sql-ident.mjs missing');
  const allowed = Object.freeze(['invoice', 'payment']);
  assert(mod.assertSqlIdentifier('invoice', allowed, 'demo table') === 'invoice', 'allowed identifier rejected');
  for (const bad of ['invoice; drop table patient', 'patient', 'invoice --', 'INVOICE']) {
    let threw = null;
    try { mod.assertSqlIdentifier(bad, allowed, 'demo table'); } catch (err) { threw = err; }
    assert(threw, `accepted non-allowlisted identifier: ${bad}`);
    assert(threw.code === 'unknown_identifier', `wrong error code for ${bad}: ${threw.code}`);
  }
  return 'allowlisted accepted; 4 non-allowlisted rejected';
});

await check('gl-sync pages() routes its table name through the allowlist', async () => {
  const text = await fs.readFile(path.join(process.cwd(), 'server/gl-sync.mjs'), 'utf8');
  assert(/import \{ assertSqlIdentifier \}/.test(text), 'gl-sync does not import assertSqlIdentifier');
  assert(/PAGES_TABLES/.test(text), 'gl-sync has no PAGES_TABLES allowlist');
  assert(/assertSqlIdentifier\(table,\s*PAGES_TABLES/.test(text), 'pages() does not validate the table identifier');
  for (const t of ['supplier_invoice', 'payment_adjustment', 'bank_transaction']) {
    assert(text.includes(`'${t}'`), `expected allowlist entry missing: ${t}`);
  }
  return 'pages() validates table against PAGES_TABLES';
});

await check('reports resolve the dataset key through an explicit allowlist', async () => {
  const text = await fs.readFile(path.join(process.cwd(), 'server/reports.mjs'), 'utf8');
  assert(/import \{ assertSqlIdentifier \}/.test(text), 'reports.mjs does not import assertSqlIdentifier');
  assert(/assertSqlIdentifier\(/.test(text), 'reports.mjs does not call assertSqlIdentifier');
  return 'reports dataset key validated';
});

for (const r of results) console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.name}${r.ok ? '' : ' — ' + r.detail}`);
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);

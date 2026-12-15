/** S1-12 (F-12) — mandatory idempotency keys on money and stock postings; retries replay once. */

process.env.VH_KEY_PASSPHRASE = process.env.VH_KEY_PASSPHRASE || 's1-idem-test-passphrase-0001';
process.env.VH_SCRYPT_N = process.env.VH_SCRYPT_N || '16384';

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.mjs';
import { makeClient } from './helpers.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-idem-'));
const app = await createServer({ dbFile: path.join(tmp, 'vh.db'), allowInsecureConfig: true, env: { ...process.env, VH_MODE: 'test', VH_SCRYPT_N: '16384', VH_LOG_LEVEL: 'error' } });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const clients = new Map();
async function as(role) {
  if (clients.has(role)) return clients.get(role);
  const c = app.credentials.find((x) => x.role === role);
  const cl = makeClient(base);
  const r = await cl.login(c.username, c.password);
  if (r.status !== 200) throw new Error(`${role} login ${r.status}`);
  clients.set(role, cl);
  return cl;
}
const noKey = (cl, p, body) => cl.call(p, { method: 'POST', body, autoIdempotency: false });
let patId;

try {
  const reg = await as('registrar');
  const pat = await reg.post('/api/patients', { givenName: 'Idem', familyName: 'Posting', dateOfBirth: '1980-01-01', sex: 'male' });
  eq(pat.status, 201, JSON.stringify(pat.body));
  patId = pat.body.id;

  await check('invoice creation without an idempotency key is rejected', async () => {
    const bill = await as('billing');
    const r = await noKey(bill, '/api/invoices', { patientId: patId, lines: [] });
    eq(r.status, 400, JSON.stringify(r.body));
    eq(r.body.error, 'idempotency_key_required', 'error');
    return '400 idempotency_key_required';
  });

  await check('invoice creation retry with the same key returns the same invoice', async () => {
    const bill = await as('billing');
    const body = { patientId: patId, lines: [] };
    const a = await bill.post('/api/invoices', { ...body, idempotencyKey: 'inv-create-1' });
    eq(a.status, 201, JSON.stringify(a.body));
    const b = await bill.post('/api/invoices', { ...body, idempotencyKey: 'inv-create-1' });
    eq(b.status, 201, JSON.stringify(b.body));
    eq(b.body.id, a.body.id, 'same invoice id');
    eq(b.body.idempotentReplay, true, 'replay marker');
    const n = app.db.prepare("select count(*) c from invoice where created_by = (select id from app_user where role='billing' order by id limit 1)").get().c;
    assert(n >= 1, 'invoice exists');
    return `invoice #${a.body.id} returned once`;
  });

  await check('payment without a key is rejected; retry with a key does not take money twice', async () => {
    const bill = await as('billing');
    const inv = await bill.post('/api/invoices', { patientId: patId, lines: [{ kind: 'service', description: 'Visit', qty: 1, unitCents: 1000 }] });
    eq(inv.status, 201, JSON.stringify(inv.body));
    const missing = await noKey(bill, `/api/invoices/${inv.body.id}/payments`, { amountCents: 400, method: 'cash' });
    eq(missing.status, 400, JSON.stringify(missing.body));
    eq(missing.body.error, 'idempotency_key_required', 'missing key error');

    const first = await bill.post(`/api/invoices/${inv.body.id}/payments`, { amountCents: 400, method: 'cash', idempotencyKey: 'pay-k-1' });
    eq(first.status, 201, JSON.stringify(first.body));
    const second = await bill.post(`/api/invoices/${inv.body.id}/payments`, { amountCents: 400, method: 'cash', idempotencyKey: 'pay-k-1' });
    eq(second.status, 201, JSON.stringify(second.body));
    eq(second.body.idempotentReplay, true, 'replay flag');
    eq(second.body.paid_cents, 400, 'paid amount');
    const pays = app.db.prepare('select count(*) c, coalesce(sum(amount_cents),0) s from payment where invoice_id = ?').get(inv.body.id);
    eq(pays.c, 1, 'payment count');
    eq(pays.s, 400, 'payment sum');

    const conflict = await bill.post(`/api/invoices/${inv.body.id}/payments`, { amountCents: 500, method: 'cash', idempotencyKey: 'pay-k-1' });
    eq(conflict.status, 409, 'same key diff amount');
    eq(conflict.body.error, 'idempotency_conflict', 'conflict error');
    return `invoice #${inv.body.id}: one payment of 400 after replay`;
  });

  await check('a fully paid invoice still replays its original payment on retry', async () => {
    const bill = await as('billing');
    const inv = await bill.post('/api/invoices', { patientId: patId, lines: [{ kind: 'service', description: 'Small', qty: 1, unitCents: 250 }] });
    eq(inv.status, 201, JSON.stringify(inv.body));
    const first = await bill.post(`/api/invoices/${inv.body.id}/payments`, { amountCents: 250, method: 'card', idempotencyKey: 'pay-full-1' });
    eq(first.status, 201, JSON.stringify(first.body));
    const retry = await bill.post(`/api/invoices/${inv.body.id}/payments`, { amountCents: 250, method: 'card', idempotencyKey: 'pay-full-1' });
    eq(retry.status, 201, JSON.stringify(retry.body));
    eq(retry.body.idempotentReplay, true, 'replay');
    eq(app.db.prepare('select count(*) c from payment where invoice_id = ?').get(inv.body.id).c, 1, 'one payment');
    return 'retry on paid invoice returned the prior payment';
  });

  await check('stock receipt requires a key and replays without double-receiving', async () => {
    const ph = await as('physician');
    const missing = await noKey(ph, '/api/stock/receipt', { drugCode: 'AMOX-500', units: 5, lot: 'LOT-IDEM-1', expiresOn: '2030-12-31' });
    eq(missing.status, 400, JSON.stringify(missing.body));
    eq(missing.body.error, 'idempotency_key_required', 'error');
    const body = { drugCode: 'AMOX-500', units: 5, lot: 'LOT-IDEM-1', expiresOn: '2030-12-31', idempotencyKey: 'stock-k-1' };
    const first = await ph.post('/api/stock/receipt', body);
    eq(first.status, 201, JSON.stringify(first.body));
    const onHand = () => app.db.prepare("select coalesce(sum(qty),0) q from stock_batch where drug_code = 'AMOX-500' and lot = 'LOT-IDEM-1'").get().q;
    const afterFirst = onHand();
    const retry = await ph.post('/api/stock/receipt', body);
    eq(retry.status, 201, JSON.stringify(retry.body));
    eq(retry.body.idempotentReplay, true, 'replay');
    eq(onHand(), afterFirst, 'stock not received twice');
    const conflict = await ph.post('/api/stock/receipt', { ...body, units: 9 });
    eq(conflict.status, 409, 'conflict status');
    eq(conflict.body.error, 'idempotency_conflict', 'conflict error');
    return `lot received once (${afterFirst} units)`;
  });
} finally {
  await app.close();
}

for (const r of results) console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.name}${r.ok ? '' : ' — ' + r.detail}`);
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);

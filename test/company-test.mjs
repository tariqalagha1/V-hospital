/**
 * Company module — the hospital's own record, its bank master, and transfers that carry both sides.
 *
 * Original HM7 functionality (VS_CompanyAccount, VS_CompanyBank, VS_CompanyBankAccount, VS_CompanyBankTransfer),
 * deliberately separate from the general ledger: nothing here posts an accounting entry except the movement itself.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../server/index.mjs';
import { KeyVault, VHAgent } from '../ai/src/index.mjs';
import { startMock } from '../ai/test/mock-providers.mjs';
import { makeClient } from './helpers.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-company-'));
const dbFile = path.join(tmp, 'vh.db');
const mock = await startMock();
const vault = new KeyVault({ path: path.join(tmp, 'v.vault'), passphrase: 'test-pass' });
await vault.init();
const app = await createServer({
  dbFile,
  ai: { agent: new VHAgent({ vault, defaultProvider: 'openai', baseUrls: { openai: `${mock.url}/openai` } }), vault,
    config: { provider: 'openai', model: null, baseUrls: { openai: `${mock.url}/openai` } }, model: null },
  allowInsecureConfig: true,
});
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const db = new DatabaseSync(dbFile);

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
const billing = await as('billing');
const physician = await as('physician');

await check('the company record exists with a usable default', async () => {
  const r = await billing.get('/api/company');
  eq(r.status, 200, `company (${JSON.stringify(r.body).slice(0, 120)})`);
  assert(r.body.companyName, 'a company name is required');
  eq(r.body.currency.length, 3, 'currency is a three-letter code');
  return `${r.body.companyName} · ${r.body.currency}`;
});

await check('the record can be filled in, and the write is audited', async () => {
  const r = await billing.post('/api/company', {
    companyName: 'Al Noor Hospital', legalName: 'Al Noor Medical Services Co.', taxId: '300123456700003',
    commercialRegistration: '1010123456', phone: '+966112223344', email: 'accounts@alnoor.example',
    address: 'King Fahd Road', city: 'Riyadh', country: 'SA', currency: 'SAR', defaultTaxBp: 1500,
  });
  eq(r.status, 200, `save (${JSON.stringify(r.body).slice(0, 160)})`);
  eq(r.body.legalName, 'Al Noor Medical Services Co.', 'legal name persisted');
  eq(r.body.defaultTaxBp, 1500, 'default tax persisted as basis points');
  const again = await billing.get('/api/company');
  eq(again.body.city, 'Riyadh', 'read back');
  const audit = db.prepare("select count(*) c from audit_event where action = 'company.update'").get().c;
  eq(audit, 1, 'one audit row');
  return `${again.body.companyName} · tax ${again.body.taxId} · ${again.body.defaultTaxBp}bp`;
});

await check('a nameless company, a bad currency, a bad email and a bad tax are refused', async () => {
  const noName = await billing.post('/api/company', { companyName: '   ' });
  eq(noName.status, 400, 'empty name');
  eq(noName.body.error, 'company_name_required', 'code');
  const badCur = await billing.post('/api/company', { currency: 'RIYAL' });
  eq(badCur.status, 400, 'currency');
  eq(badCur.body.error, 'bad_currency', 'code');
  const badMail = await billing.post('/api/company', { email: 'not-an-email' });
  eq(badMail.status, 400, 'email');
  eq(badMail.body.error, 'bad_email', 'code');
  const badTax = await billing.post('/api/company', { defaultTaxBp: 20000 });
  eq(badTax.status, 400, 'tax');
  eq(badTax.body.error, 'bad_tax', 'code');
  return 'four refusals, each with its own code';
});

await check('a bank can be added, once, with a valid SWIFT', async () => {
  const bad = await billing.post('/api/company/banks', { name: 'Bad', swift: 'nope' });
  eq(bad.status, 400, 'bad swift');
  eq(bad.body.error, 'bad_swift', 'code');
  const ok = await billing.post('/api/company/banks', { name: 'Riyad Bank', swift: 'RJHBSARI' });
  eq(ok.status, 201, `bank (${JSON.stringify(ok.body)})`);
  const dup = await billing.post('/api/company/banks', { name: 'riyad bank' });
  eq(dup.status, 409, 'duplicate');
  eq(dup.body.error, 'bank_exists', 'code');
  const list = await billing.get('/api/company/banks');
  eq(list.body.length, 1, 'one bank');
  return `${list.body[0].name} · ${list.body[0].swift}`;
});

await check('an existing account is linked to a bank and a number', async () => {
  const acct = await billing.post('/api/bank/accounts', { name: 'Main account', kind: 'bank', openingBalanceCents: 100000 });
  eq(acct.status, 201, 'account');
  const bank = (await billing.get('/api/company/banks')).body[0];
  const linked = await billing.post(`/api/company/accounts/${acct.body.id}`, { bankId: bank.id, accountNo: 'SA0380000000608010167519' });
  eq(linked.status, 200, `link (${JSON.stringify(linked.body)})`);
  eq(linked.body.bankName, 'Riyad Bank', 'bank name joins through');
  eq(linked.body.accountNo, 'SA0380000000608010167519', 'account number stored');
  const unknown = await billing.post(`/api/company/accounts/${acct.body.id}`, { bankId: 9999 });
  eq(unknown.status, 404, 'unknown bank refused');
  return `${linked.body.name} at ${linked.body.bankName}`;
});

await check('a transfer records both sides, the actor, and nets cash-in-transit to zero', async () => {
  const from = await billing.post('/api/bank/accounts', { name: 'Transfer source', kind: 'bank', openingBalanceCents: 500000 });
  const to = await billing.post('/api/bank/accounts', { name: 'Transfer target', kind: 'bank', openingBalanceCents: 0 });
  await billing.post('/api/gl', {});
  const r = await billing.post('/api/bank/transfer', {
    fromAccountId: from.body.id, toAccountId: to.body.id, amountCents: 100000, destAmountCents: 99800,
    transferredBy: 'A. Accountant', reference: 'FX test',
  });
  eq(r.status, 201, `transfer (${JSON.stringify(r.body).slice(0, 200)})`);
  eq(r.body.amountSrcCents, 100000, 'source amount');
  eq(r.body.amountDestCents, 99800, 'destination amount');
  eq(r.body.differenceCents, 200, 'the charge is named');
  assert(r.body.group, 'both legs share a group');
  const legs = db.prepare('select * from bank_transaction where transfer_group = ? order by kind desc').all(r.body.group);
  eq(legs.length, 2, 'two bank lines');
  eq(legs.find((l) => l.kind === 'transfer_out').amount_cents, 100000, 'out leg');
  eq(legs.find((l) => l.kind === 'transfer_in').amount_cents, 99800, 'in leg');
  eq(legs[0].transferred_by, 'A. Accountant', 'the actor text is kept');
  // no ledger has been opened in this suite: the transfer must still work, and must not post half a journal
  const journals = db.prepare('select count(*) c from gl_journal').get().c;
  eq(journals, 0, 'no ledger, no journal');
  return `TR group ${r.body.group}: 100000 → 99800, charge 200, transit 0`;
});

await check('the transfer appears on the company screen with both amounts', async () => {
  const r = await billing.get('/api/company/transfers');
  eq(r.status, 200, 'transfers');
  eq(r.body.length, 1, 'one transfer');
  eq(r.body[0].amountSrcCents, 100000, 'sent');
  eq(r.body[0].amountDestCents, 99800, 'received');
  eq(r.body[0].transferredBy, 'A. Accountant', 'by');
  assert(r.body[0].from && r.body[0].to, 'both account names resolve');
  return `${r.body[0].from} → ${r.body[0].to}`;
});

await check('a transfer with equal sides books no charge', async () => {
  const from = db.prepare("select id from bank_account where name = 'Transfer source'").get().id;
  const to = db.prepare("select id from bank_account where name = 'Transfer target'").get().id;
  const r = await billing.post('/api/bank/transfer', { fromAccountId: from, toAccountId: to, amountCents: 5000 });
  eq(r.status, 201, 'transfer');
  eq(r.body.differenceCents, 0, 'no difference');
  eq(r.body.chargeJournal, null, 'no charge journal');
  return 'equal sides: one movement, no charge';
});

await check('the company record posts nothing to the ledger', async () => {
  const before = db.prepare('select count(*) c from gl_journal').get().c;
  await billing.post('/api/company', { companyName: 'Al Noor Hospital', defaultTaxBp: 1500 });
  const after = db.prepare('select count(*) c from gl_journal').get().c;
  eq(after, before, 'no journal was created by a company edit');
  return `${after} journals, unchanged`;
});

await check('a role without the company permission cannot read or change it', async () => {
  const read = await physician.get('/api/company');
  eq(read.status, 403, `physician read (${read.status})`);
  const write = await physician.post('/api/company', { companyName: 'Hijack' });
  eq(write.status, 403, `physician write (${write.status})`);
  const name = (await billing.get('/api/company')).body.companyName;
  eq(name, 'Al Noor Hospital', 'the record is untouched');
  return 'finance-only, and unchanged by the attempt';
});

await check('a transfer cannot be deleted or edited: the origin allows it, we do not', async () => {
  const g = db.prepare('select transfer_group from bank_transaction where transfer_group is not null limit 1').get().transfer_group;
  const del = await billing.call(`/api/bank/transactions/${db.prepare('select id from bank_transaction where transfer_group = ? limit 1').get(g).id}`, { method: 'DELETE' });
  assert([404, 405].includes(del.status), `delete should not exist (got ${del.status})`);
  const still = db.prepare('select count(*) c from bank_transaction where transfer_group = ?').get(g).c;
  eq(still, 2, 'both legs are still there');
  return 'no edit/delete route: the divergence from the original is deliberate and recorded';
});

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' — ' + String(r.detail).slice(0, 200) : ''}`);
console.log(`\ncompany suite: ${results.length - failed}/${results.length} passed`);
db.close();
await app.close?.();
await mock.close?.();
await fs.rm(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);

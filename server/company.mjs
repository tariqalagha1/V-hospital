/**
 * The company module — the hospital's own record and its banking relationships.
 *
 * This is original Hospital Manager functionality, not an enhancement: the reference keeps the company's identity
 * (`VS_CompanyAccount`: legal name, tax id, commercial registration, currency, default tax, contact and address),
 * a bank master (`VS_CompanyBank`: name, SWIFT) and accounts held at those banks (`VS_CompanyBankAccount`).
 * Transfers between those accounts are `VS_CompanyBankTransfer` with **separate source and destination amounts**
 * and a free-text "transferred by" — which is how an FX or charge-bearing movement is recorded.
 *
 * The general ledger is not part of this model and is deliberately kept separate: the company record posts nothing.
 */

import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';
import { audit } from '../db/lib.mjs';

const clean = (v) => (v == null ? null : String(v).trim() || null);

const FIELDS = ['companyName', 'legalName', 'taxId', 'commercialRegistration', 'phone', 'fax', 'email',
  'website', 'address', 'city', 'state', 'zip', 'country', 'defaultTaxBp', 'currency'];

const COLUMN = {
  companyName: 'company_name', legalName: 'legal_name', taxId: 'tax_id',
  commercialRegistration: 'commercial_registration', phone: 'phone', fax: 'fax', email: 'email',
  website: 'website', address: 'address', city: 'city', state: 'state', zip: 'zip', country: 'country',
  defaultTaxBp: 'default_tax_bp', currency: 'currency',
};

function shape(row) {
  if (!row) return null;
  const out = { id: row.id, updatedAt: row.updated_at };
  for (const f of FIELDS) out[f] = row[COLUMN[f]];
  return out;
}

export function getCompany(db) {
  return shape(db.prepare('select * from company_profile where id = 1').get());
}

export function updateCompany(db, { actorId = null, ...input }) {
  const current = getCompany(db);
  const next = { ...current };
  for (const f of FIELDS) {
    if (input[f] !== undefined) next[f] = input[f];
  }
  if (!clean(next.companyName)) throw new HttpError(400, 'company_name_required', 'The company needs a name.');
  if (!/^[A-Za-z]{3}$/.test(String(next.currency ?? ''))) {
    throw new HttpError(400, 'bad_currency', 'Currency is a three-letter code.');
  }
  const tax = Number(next.defaultTaxBp ?? 0);
  if (!Number.isInteger(tax) || tax < 0 || tax > 10000) {
    throw new HttpError(400, 'bad_tax', 'Default tax is basis points (0–10000).');
  }
  const email = clean(next.email);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new HttpError(400, 'bad_email', 'That is not an email address.');
  }
  return withTx(db, () => {
    db.prepare(`update company_profile set
        company_name = ?, legal_name = ?, tax_id = ?, commercial_registration = ?, phone = ?, fax = ?,
        email = ?, website = ?, address = ?, city = ?, state = ?, zip = ?, country = ?,
        default_tax_bp = ?, currency = ?, updated_by = ?, updated_at = ? where id = 1`)
      .run(clean(next.companyName), clean(next.legalName), clean(next.taxId), clean(next.commercialRegistration),
        clean(next.phone), clean(next.fax), email, clean(next.website), clean(next.address), clean(next.city),
        clean(next.state), clean(next.zip), clean(next.country), tax, String(next.currency).toUpperCase(),
        actorId ?? null, new Date().toISOString());
    audit(db, { actorId, action: 'company.update', entity: 'company_profile', entityId: 1,
      detail: { changed: FIELDS.filter((f) => String(input[f] ?? '') !== String(current[f] ?? '')) } });
    return getCompany(db);
  });
}

export function listCompanyBanks(db) {
  return db.prepare('select * from company_bank order by name').all().map((b) => ({
    id: b.id, name: b.name, swift: b.swift, active: !!b.active,
  }));
}

export function createCompanyBank(db, { name, swift = null, actorId = null }) {
  const n = clean(name);
  if (!n) throw new HttpError(400, 'name_required', 'A bank needs a name.');
  const sw = clean(swift);
  if (sw && !/^[A-Z0-9]{8,11}$/.test(sw)) throw new HttpError(400, 'bad_swift', 'A SWIFT/BIC is 8–11 characters.');
  if (db.prepare('select 1 as x from company_bank where lower(name) = lower(?)').get(n)) {
    throw new HttpError(409, 'bank_exists', `"${n}" is already in the bank list.`);
  }
  return withTx(db, () => {
    const id = Number(db.prepare('insert into company_bank (name, swift) values (?,?)').run(n, sw).lastInsertRowid);
    audit(db, { actorId, action: 'company.bank.create', entity: 'company_bank', entityId: id,
      detail: { name: n, swift: sw } });
    return listCompanyBanks(db).find((b) => b.id === id);
  });
}

/** The company's bank accounts, with the bank they are held at and their derived balance. */
export function listCompanyAccounts(db) {
  return db.prepare(`select a.*, b.name bank_name, b.swift bank_swift,
                            (select coalesce(sum(t.amount_cents * case t.kind
                               when 'deposit' then 1 when 'transfer_in' then 1
                               when 'withdrawal' then -1 when 'fee' then -1 when 'transfer_out' then -1 else 0 end),0)
                               from bank_transaction t where t.account_id = a.id) moved
                       from bank_account a left join company_bank b on b.id = a.company_bank_id
                      order by a.name`).all().map((a) => ({
    id: a.id, name: a.name, kind: a.kind, currency: a.currency, active: !!a.active,
    bankId: a.company_bank_id, bankName: a.bank_name, swift: a.bank_swift, accountNo: a.account_no,
    openingBalanceCents: a.opening_balance_cents,
    balanceCents: Number(a.opening_balance_cents) + Number(a.moved),
  }));
}

export function assignCompanyAccount(db, { accountId, bankId = null, accountNo = null, actorId = null }) {
  const acc = db.prepare('select * from bank_account where id = ?').get(Number(accountId));
  if (!acc) throw new HttpError(404, 'account_not_found', 'No such bank account.');
  if (bankId != null && !db.prepare('select 1 as x from company_bank where id = ?').get(Number(bankId))) {
    throw new HttpError(404, 'bank_not_found', 'No such bank.');
  }
  return withTx(db, () => {
    db.prepare('update bank_account set company_bank_id = ?, account_no = ? where id = ?')
      .run(bankId == null ? null : Number(bankId), clean(accountNo), Number(accountId));
    audit(db, { actorId, action: 'company.account.assign', entity: 'bank_account', entityId: Number(accountId),
      detail: { bankId, accountNo: clean(accountNo) } });
    return listCompanyAccounts(db).find((a) => a.id === Number(accountId));
  });
}

/** Transfers as the company module shows them: grouped, with both amounts and who moved the money. */
export function listCompanyTransfers(db, { limit = 50 } = {}) {
  const rows = db.prepare(`select transfer_group, min(id) first_id, min(at) at, max(transferred_by) transferred_by,
                                  max(amount_src_cents) amount_src, max(amount_dest_cents) amount_dest,
                                  max(reference) reference
                             from bank_transaction where transfer_group is not null
                            group by transfer_group order by first_id desc limit ?`).all(Number(limit));
  return rows.map((t) => {
    const legs = db.prepare(`select t.*, a.name account_name from bank_transaction t
                               join bank_account a on a.id = t.account_id
                              where t.transfer_group = ? order by t.kind desc`).all(t.transfer_group);
    return {
      group: t.transfer_group, at: t.at, transferredBy: t.transferred_by,
      amountSrcCents: t.amount_src, amountDestCents: t.amount_dest, reference: t.reference,
      from: legs.find((l) => l.kind === 'transfer_out')?.account_name ?? null,
      to: legs.find((l) => l.kind === 'transfer_in')?.account_name ?? null,
      differenceCents: Number(t.amount_src ?? 0) - Number(t.amount_dest ?? 0),
    };
  });
}

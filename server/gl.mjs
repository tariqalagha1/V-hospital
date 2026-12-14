/**
 * General ledger — configurable double entry over synthetic accounts.
 *
 * The rules here are the ones an accountant would refuse to bend:
 *
 * - **Every journal balances.** Debits equal credits, both computed from integer cents, and a journal with a
 *   single side is refused before it can reach the table.
 * - **A posted journal is immutable.** Lines cannot be edited or deleted (triggers), and a correction is a
 *   *reversal*: a second journal with the sides swapped, naming the journal it reverses, carrying a reason.
 * - **A period is closed by a person.** Posting into a closed period is refused by the service and by a trigger,
 *   so a late batch cannot quietly change a month that has already been reported.
 * - **A document is recognised once.** Every journal carries an `event_key` unique in the database; re-posting
 *   the same document replays the existing journal, and a *different* journal under the same key is a conflict
 *   rather than a silent second posting.
 * - **The ledger starts on purpose.** Nothing historical is posted automatically: `startLedger` records a cutoff
 *   and an opening journal, and only documents at or after the cutoff are ever picked up.
 *
 * Account mappings live in `gl_event_map` (seeded with generic defaults, editable by the owner) so the chart is
 * configuration, not code — the same journal is produced whatever the hospital's accountant decides to call it.
 */

import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';
import { audit } from '../db/lib.mjs';
import { hit } from './failpoint.mjs';

const ISO = () => new Date().toISOString();

export const SOURCE_KINDS = ['manual', 'opening', 'reversal', 'invoice', 'invoice_credit', 'payment',
  'patient_refund', 'bank', 'supplier_invoice', 'supplier_payment', 'supplier_credit', 'supplier_refund',
  'stock', 'amendment'];

/** Generic defaults. A hospital's own accountant edits these rows; nothing here is a production policy. */
const DEFAULT_MAP = [
  ['invoice.issue', '1100', '4000', 'invoice raised: AR up, revenue up'],
  ['invoice.credit_note', '4020', '1100', 'credit note: revenue adjustment against AR'],
  ['invoice.void', '4000', '1100', 'invoice voided: revenue and AR reversed'],
  ['payment.take', '1010', '1100', 'payment taken: undeposited funds against AR'],
  ['payment.refund', '1100', '1010', 'patient refund: AR restored, funds out'],
  ['bank.deposit.payment', null, '1010', 'patient payment banked: cash to the account'],
  ['bank.deposit', null, '4100', 'unrelated deposit: other income'],
  ['bank.withdrawal', '6100', null, 'withdrawal: sundry expense'],
  ['bank.fee', '6100', null, 'bank charge'],
  ['bank.transfer_out', '1020', null, 'transfer out: cash in transit'],
  ['bank.transfer_in', null, '1020', 'transfer in: cash in transit cleared'],
  ['supplier_invoice.approve', '5000', '2000', 'supplier invoice approved: cost and liability'],
  ['supplier_payment', '2000', null, 'supplier paid: liability down, bank down'],
  ['supplier_credit.issue', '2000', '5010', 'supplier credit: liability down, purchase return'],
  ['supplier_credit.refund', null, '2000', 'supplier refund received: bank up, liability restored'],
  ['stock.receipt', '1200', '5000', 'stock received at cost: inventory capitalised'],
  ['stock.dispense', '6300', '1200', 'stock dispensed: cost of goods out of inventory'],
  ['stock.return', '1200', '6300', 'stock returned to the shelf: cost back into inventory'],
  ['stock.adjustment', '6200', '1200', 'adjustment / expiry: inventory written down'],
];

// Seeding is idempotent, so doing it thirty-nine times per lookup is pure cost: the profile showed it at 14.7 % of the
// whole process during a sync. Once per database is enough, and the mapping rows are cached until a mapping is changed.
const seededDb = new WeakSet();
const mapCache = new WeakMap();

function seedMap(db) {
  if (seededDb.has(db)) return;
  for (const [kind, debit, credit, description] of DEFAULT_MAP) {
    db.prepare(`insert or ignore into gl_event_map (kind, debit_code, credit_code, description)
                values (?,?,?,?)`).run(kind, debit, credit, description);
  }
  seededDb.add(db);
}

/** Map row for a kind, with a clear refusal rather than a null account reaching the insert. */
export function mappingFor(db, kind, override = {}) {
  seedMap(db);
  let cache = mapCache.get(db);
  if (!cache) { cache = new Map(); mapCache.set(db, cache); }
  let row = cache.get(String(kind));
  if (row === undefined) {
    row = db.prepare('select * from gl_event_map where kind = ?').get(String(kind))
      ?? { kind, debit_code: null, credit_code: null };
    cache.set(String(kind), row);
  }
  const debit = override.debitCode !== undefined ? override.debitCode : row.debit_code;
  const credit = override.creditCode !== undefined ? override.creditCode : row.credit_code;
  if (!debit && !credit) {
    throw new HttpError(409, 'no_mapping', `No ledger mapping is configured for "${kind}".`);
  }
  return { debitCode: debit ?? null, creditCode: credit ?? null };
}

export function listMappings(db) {
  seedMap(db);
  return db.prepare('select * from gl_event_map order by kind').all();
}

export function setMapping(db, { kind, debitCode = undefined, creditCode = undefined, actorId = null }) {
  mapCache.delete(db);          // a changed mapping must be seen by the next call
  seedMap(db);
  if (!kind) throw new HttpError(400, 'kind_required', 'A mapping needs an event kind.');
  const existing = db.prepare('select * from gl_event_map where kind = ?').get(String(kind));
  if (!existing) throw new HttpError(404, 'unknown_kind', `"${kind}" is not a ledger event.`);
  for (const code of [debitCode, creditCode]) {
    if (code === undefined || code === null) continue;
    const acc = db.prepare('select * from gl_account where code = ?').get(String(code));
    if (!acc) throw new HttpError(400, 'unknown_account', `No account ${code}.`);
    if (acc.synthetic) throw new HttpError(400, 'synthetic_account', `${code} is a header account.`);
  }
  return withTx(db, () => {
    if (debitCode !== undefined) {
      db.prepare('update gl_event_map set debit_code = ? where kind = ?').run(debitCode ?? null, String(kind));
    }
    if (creditCode !== undefined) {
      db.prepare('update gl_event_map set credit_code = ? where kind = ?').run(creditCode ?? null, String(kind));
    }
    audit(db, { actorId, action: 'gl.mapping.update', entity: 'gl_event_map', entityId: null,
      detail: { kind, debitCode, creditCode } });
    return db.prepare('select * from gl_event_map where kind = ?').get(String(kind));
  });
}

// ---------------------------------------------------------------- accounts & periods ------------------------------

export function listAccounts(db) {
  return db.prepare('select * from gl_account order by code').all().map((a) => ({
    code: a.code, name: a.name, type: a.type, normalSide: a.normal_side,
    synthetic: !!a.synthetic, active: !!a.active,
  }));
}

export function createAccount(db, { code, name, type, normalSide, actorId = null }) {
  accountCache.delete(db);        // the next lookup must see the new account
  const c = String(code || '').trim();
  if (!/^[0-9]{4,6}$/.test(c)) throw new HttpError(400, 'bad_code', 'An account code is 4–6 digits.');
  if (!name || !String(name).trim()) throw new HttpError(400, 'name_required', 'An account needs a name.');
  if (!['asset', 'liability', 'equity', 'income', 'expense'].includes(type)) {
    throw new HttpError(400, 'bad_type', 'Account type must be asset, liability, equity, income or expense.');
  }
  const side = normalSide ?? (['asset', 'expense'].includes(type) ? 'debit' : 'credit');
  if (!['debit', 'credit'].includes(side)) throw new HttpError(400, 'bad_side', 'Normal side is debit or credit.');
  if (db.prepare('select 1 as x from gl_account where code = ?').get(c)) {
    throw new HttpError(409, 'account_exists', `Account ${c} already exists.`);
  }
  return withTx(db, () => {
    db.prepare('insert into gl_account (code, name, type, normal_side) values (?,?,?,?)').run(c, String(name).trim(), type, side);
    audit(db, { actorId, action: 'gl.account.create', entity: 'gl_account', entityId: null, detail: { code: c, name, type } });
    return listAccounts(db).find((a) => a.code === c);
  });
}

const monthCode = (iso) => String(iso).slice(0, 7);
const monthEnd = (code) => {
  const [y, m] = code.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0));
  return last.toISOString().slice(0, 10);
};

/** A period per calendar month, created on first use so nobody has to open a month to enter a date in it. */
export function ensurePeriod(db, isoDate) {
  const code = monthCode(isoDate);
  const found = db.prepare('select * from gl_period where code = ?').get(code);
  if (found) return found;
  db.prepare('insert into gl_period (code, starts_on, ends_on) values (?,?,?)')
    .run(code, code + '-01', monthEnd(code));
  return db.prepare('select * from gl_period where code = ?').get(code);
}

export function listPeriods(db) {
  return db.prepare('select * from gl_period order by code').all().map((p) => ({
    id: p.id, code: p.code, startsOn: p.starts_on, endsOn: p.ends_on, status: p.status,
    closedAt: p.closed_at,
  }));
}

export function closePeriod(db, { code, actorId = null, reopen = false }) {
  const p = db.prepare('select * from gl_period where code = ?').get(String(code));
  if (!p) throw new HttpError(404, 'period_not_found', `No period ${code}.`);
  return withTx(db, () => {
    if (reopen) {
      if (p.status === 'open') throw new HttpError(409, 'period_open', 'That period is already open.');
      db.prepare('update gl_period set status = ?, closed_by = null, closed_at = null where id = ?').run('open', p.id);
      audit(db, { actorId, action: 'gl.period.reopen', entity: 'gl_period', entityId: p.id, detail: { code } });
      return listPeriods(db).find((x) => x.id === p.id);
    }
    if (p.status === 'closed') throw new HttpError(409, 'period_closed', 'That period is already closed.');
    // an unbalanced ledger is not a thing a person can close their eyes to
    const trial = trialBalance(db, { code });
    if (trial.totals.debitCents !== trial.totals.creditCents) {
      throw new HttpError(409, 'period_unbalanced', 'The period does not balance; refuse to close it.');
    }
    db.prepare('update gl_period set status = ?, closed_by = ?, closed_at = ? where id = ?')
      .run('closed', actorId ?? null, ISO(), p.id);
    audit(db, { actorId, action: 'gl.period.close', entity: 'gl_period', entityId: p.id,
      detail: { code, journals: trial.journals } });
    return listPeriods(db).find((x) => x.id === p.id);
  });
}

// ---------------------------------------------------------------- posting ---------------------------------------

const lineKey = (l) => `${l.account_code}:${l.debit_cents}:${l.credit_cents}`;

/* Posting a journal asked four questions of the database per line and per call: is this account real, does this event
 * key exist, what does the journal look like now. Under a sync of thousands of documents those reads dominated the
 * process. Accounts and event keys only change through this module, so they are cached per database; the journal
 * returned to the poster is built from the rows just written rather than re-read. */
const accountCache = new WeakMap();
const keyCache = new WeakMap();

function accountFor(db, code) {
  let m = accountCache.get(db);
  if (!m) { m = new Map(); accountCache.set(db, m); }
  if (!m.has(code)) m.set(code, db.prepare('select * from gl_account where code = ?').get(code) ?? null);
  return m.get(code);
}

function knownKeys(db) {
  let set = keyCache.get(db);
  if (!set) {
    set = new Set(db.prepare('select event_key from gl_journal').all().map((r) => r.event_key));
    keyCache.set(db, set);
  }
  return set;
}


function normaliseLines(db, lines) {
  if (!Array.isArray(lines) || lines.length < 2) {
    throw new HttpError(400, 'lines_required', 'A journal needs at least two lines.');
  }
  const out = lines.map((l, i) => {
    const account = String(l.account ?? l.accountCode ?? l.code ?? '').trim();
    const acc = accountFor(db, account);
    if (!acc) throw new HttpError(400, 'unknown_account', `Line ${i + 1}: no account ${account || '(blank)'}.`);
    if (acc.synthetic) throw new HttpError(400, 'synthetic_account', `Line ${i + 1}: ${account} is a header account.`);
    if (!acc.active) throw new HttpError(400, 'inactive_account', `Line ${i + 1}: ${account} is inactive.`);
    const debit = Number(l.debitCents ?? 0);
    const credit = Number(l.creditCents ?? 0);
    if (!Number.isInteger(debit) || !Number.isInteger(credit) || debit < 0 || credit < 0) {
      throw new HttpError(400, 'bad_amount', `Line ${i + 1}: amounts are whole cents, never negative.`);
    }
    if ((debit > 0) === (credit > 0)) {
      throw new HttpError(400, 'one_side', `Line ${i + 1}: exactly one of debit/credit must be positive.`);
    }
    return { account_code: account, debit_cents: debit, credit_cents: credit, memo: l.memo ?? null };
  });
  const debitTotal = out.reduce((s, l) => s + l.debit_cents, 0);
  const creditTotal = out.reduce((s, l) => s + l.credit_cents, 0);
  if (debitTotal !== creditTotal) {
    throw new HttpError(422, 'unbalanced',
      `Debits ${debitTotal} do not equal credits ${creditTotal} — a journal that does not balance is refused.`);
  }
  if (debitTotal === 0) throw new HttpError(400, 'empty_journal', 'A journal of zero has nothing to post.');
  return { lines: out, total: debitTotal };
}

function nextNumber(db, isoDate) {
  const day = String(isoDate).slice(0, 10).replace(/-/g, '');
  const n = db.prepare('select count(*) c from gl_journal where number like ?').get(`JV-${day}-%`).c;
  return `JV-${day}-${String(n + 1).padStart(4, '0')}`;
}

/**
 * Post a balanced journal exactly once. `eventKey` is the document identity — passing the same key again returns
 * the journal that already exists (replay), and a different journal under that key is a conflict.
 */
export function postJournal(db, { entryDate, memo, lines, sourceKind = 'manual', sourceId = null,
  eventKey = null, actorId = null, allowClosedPeriod = false, openingEntry = false }) {
  if (!entryDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(entryDate))) {
    throw new HttpError(400, 'bad_date', 'A journal needs an entry date (YYYY-MM-DD).');
  }
  if (!memo || !String(memo).trim()) throw new HttpError(400, 'memo_required', 'A journal needs a memo.');
  if (!SOURCE_KINDS.includes(sourceKind)) throw new HttpError(400, 'bad_source', `Unknown source ${sourceKind}.`);
  const key = String(eventKey ?? `manual:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`);
  const prepared = normaliseLines(db, lines);
  // without an opening there is no ledger to add to, and a journal posted "before" the opening would sit outside
  // every balance the opening states
  if (!openingEntry && !db.prepare('select 1 as x from gl_ledger where id = 1').get()) {
    throw new HttpError(409, 'ledger_not_started', 'The ledger has not been opened; post its opening balances first.');
  }

  return withTx(db, () => {
    const keys = knownKeys(db);
    const existing = keys.has(key) ? db.prepare('select * from gl_journal where event_key = ?').get(key) : null;
    if (existing) {
      const have = db.prepare('select * from gl_journal_line where journal_id = ? order by account_code, debit_cents')
        .all(existing.id).map(lineKey).sort();
      const want = prepared.lines.map(lineKey).sort();
      if (have.length === want.length && have.every((v, i) => v === want[i])) {
        return { journal: getJournal(db, existing.id), idempotentReplay: true };
      }
      throw new HttpError(409, 'event_conflict',
        `Event "${key}" was already posted as ${existing.number} with different amounts.`);
    }
    const period = ensurePeriod(db, entryDate);
    if (period.status === 'closed' && !allowClosedPeriod) {
      throw new HttpError(409, 'period_closed', `Period ${period.code} is closed; post a correction in an open period.`);
    }
    const number = nextNumber(db, entryDate);
    const id = Number(db.prepare(`insert into gl_journal (number, period_id, entry_date, memo, source_kind, source_id, event_key, posted_by)
                                  values (?,?,?,?,?,?,?,?)`)
      .run(number, period.id, entryDate, String(memo).trim(), sourceKind,
        sourceId == null ? null : String(sourceId), key, actorId ?? null).lastInsertRowid);
    keys.add(key);
    const ins = db.prepare(`insert into gl_journal_line (journal_id, account_code, debit_cents, credit_cents, memo)
                            values (?,?,?,?,?)`);
    for (const l of prepared.lines) ins.run(id, l.account_code, l.debit_cents, l.credit_cents, l.memo);
    // armed by VH_FAILPOINT: proves the posting sits inside the caller's transaction, not beside it
    hit('gl.post.lines');
    audit(db, { actorId, action: 'gl.journal.post', entity: 'gl_journal', entityId: id,
      detail: { number, total: prepared.total, sourceKind, sourceId, eventKey: key } });
    const postedAt = db.prepare('select posted_at from gl_journal where id = ?').get(id)?.posted_at ?? null;
    return {
      journal: {
        id, number, entryDate, memo: String(memo).trim(), sourceKind,
        sourceId: sourceId == null ? null : String(sourceId), status: 'posted', reversalOf: null,
        period: period.code ?? null, periodStatus: period.status ?? null,
        lines: prepared.lines.map((l) => ({ account: l.account_code, debitCents: l.debit_cents,
          creditCents: l.credit_cents, memo: l.memo })),
        totalCents: prepared.total, postedAt,
      },
      idempotentReplay: false,
    };
  });
}

/** A reversal is a new journal, never an edit: same lines, sides swapped, naming what it reverses. */
export function reverseJournal(db, { id, reason, entryDate = null, actorId = null }) {
  const j = db.prepare('select * from gl_journal where id = ?').get(Number(id));
  if (!j) throw new HttpError(404, 'journal_not_found', 'No such journal.');
  if (j.status === 'reversed') throw new HttpError(409, 'already_reversed', `${j.number} is already reversed.`);
  if (j.source_kind === 'reversal') throw new HttpError(409, 'cannot_reverse_reversal', 'A reversal cannot itself be reversed.');
  // The opening is the ledger's floor: reversing it would leave gl_ledger pointing at a journal that no longer
  // states the balances everything since has been added to. Corrections to an opening are ordinary journals against
  // the affected accounts, which is auditable and does not pretend history started differently.
  if (j.source_kind === 'opening') {
    throw new HttpError(409, 'opening_immutable',
      'The opening journal cannot be reversed; post a correction journal against the affected accounts.');
  }
  const why = String(reason ?? '').trim();
  if (!why) throw new HttpError(400, 'reason_required', 'A reversal needs a reason.');

  return withTx(db, () => {
    const lines = db.prepare('select * from gl_journal_line where journal_id = ?').all(Number(id));
    const date = entryDate || ISO().slice(0, 10);
    const period = ensurePeriod(db, date);
    if (period.status === 'closed') {
      throw new HttpError(409, 'period_closed', `Period ${period.code} is closed; reverse in an open period.`);
    }
    const number = nextNumber(db, date);
    const newId = Number(db.prepare(`insert into gl_journal (number, period_id, entry_date, memo, source_kind, source_id, event_key, reversal_of, posted_by)
                                     values (?,?,?,?,?,?,?,?,?)`)
      .run(number, period.id, date, `${j.memo} — reversed: ${why}`, 'reversal', j.source_id,
        `reversal:${j.id}`, j.id, actorId ?? null).lastInsertRowid);
    const ins = db.prepare(`insert into gl_journal_line (journal_id, account_code, debit_cents, credit_cents, memo)
                            values (?,?,?,?,?)`);
    for (const l of lines) ins.run(newId, l.account_code, l.credit_cents, l.debit_cents, 'reversal of ' + j.number);
    db.prepare("update gl_journal set status = 'reversed' where id = ?").run(j.id);
    audit(db, { actorId, action: 'gl.journal.reverse', entity: 'gl_journal', entityId: j.id,
      detail: { reversedBy: number, reason: why } });
    return { original: getJournal(db, j.id), reversal: getJournal(db, newId) };
  });
}

// ---------------------------------------------------------------- read models ------------------------------------

export function getJournal(db, id) {
  const j = db.prepare('select * from gl_journal where id = ?').get(Number(id));
  if (!j) throw new HttpError(404, 'journal_not_found', 'No such journal.');
  const lines = db.prepare('select * from gl_journal_line where journal_id = ? order by id').all(j.id);
  const period = db.prepare('select code, status from gl_period where id = ?').get(j.period_id);
  return {
    id: j.id, number: j.number, entryDate: j.entry_date, memo: j.memo, sourceKind: j.source_kind,
    sourceId: j.source_id, status: j.status, reversalOf: j.reversal_of, postedAt: j.posted_at,
    period: period?.code ?? null, periodStatus: period?.status ?? null,
    lines: lines.map((l) => ({ account: l.account_code, debitCents: l.debit_cents, creditCents: l.credit_cents, memo: l.memo })),
    totalCents: lines.reduce((s, l) => s + l.debit_cents, 0),
  };
}

export function listJournals(db, { from = null, to = null, account = null, limit = 200 } = {}) {
  const where = [];
  const args = [];
  if (from) { where.push('j.entry_date >= ?'); args.push(from); }
  if (to) { where.push('j.entry_date <= ?'); args.push(to); }
  if (account) {
    where.push('exists (select 1 from gl_journal_line l where l.journal_id = j.id and l.account_code = ?)');
    args.push(String(account));
  }
  const rows = db.prepare(`select j.*, (select coalesce(sum(debit_cents),0) from gl_journal_line l where l.journal_id = j.id) total
                            from gl_journal j ${where.length ? 'where ' + where.join(' and ') : ''}
                            order by j.entry_date desc, j.id desc limit ?`).all(...args, Number(limit));
  return rows.map((j) => ({
    id: j.id, number: j.number, entryDate: j.entry_date, memo: j.memo, sourceKind: j.source_kind,
    sourceId: j.source_id, status: j.status, totalCents: j.total,
  }));
}

function balances(db, { from = null, to = null, code = null } = {}) {
  const where = [];
  const args = [];
  if (from) { where.push('j.entry_date >= ?'); args.push(from); }
  if (to) { where.push('j.entry_date <= ?'); args.push(to); }
  if (code) { where.push('p.code = ?'); args.push(code); }
  return db.prepare(`select a.code, a.name, a.type, a.normal_side,
                            coalesce(sum(l.debit_cents),0) debit, coalesce(sum(l.credit_cents),0) credit
                       from gl_account a
                       join gl_journal_line l on l.account_code = a.code
                       join gl_journal j on j.id = l.journal_id
                       join gl_period p on p.id = j.period_id
                       ${where.length ? 'where ' + where.join(' and ') : ''}
                      group by a.code order by a.code`).all(...args);
}

function shapeBalance(r) {
  const signed = r.normal_side === 'debit' ? r.debit - r.credit : r.credit - r.debit;
  return { code: r.code, name: r.name, type: r.type, normalSide: r.normal_side,
    debitCents: r.debit, creditCents: r.credit, balanceCents: signed };
}

export function trialBalance(db, { from = null, to = null, code = null } = {}) {
  const rows = balances(db, { from, to, code });
  const shaped = rows.map(shapeBalance);
  const totals = shaped.reduce((t, r) => ({ debitCents: t.debitCents + r.debitCents, creditCents: t.creditCents + r.creditCents }),
    { debitCents: 0, creditCents: 0 });
  const journals = db.prepare(`select count(*) c from gl_journal j join gl_period p on p.id = j.period_id
                                ${code ? 'where p.code = ?' : ''}`).get(...(code ? [code] : [])).c;
  return { from, to, periodCode: code, accounts: shaped, totals, journals,
    balanced: totals.debitCents === totals.creditCents };
}

export function accountLedger(db, { code, from = null, to = null }) {
  const acc = db.prepare('select * from gl_account where code = ?').get(String(code));
  if (!acc) throw new HttpError(404, 'unknown_account', `No account ${code}.`);
  const where = ['l.account_code = ?'];
  const args = [String(code)];
  if (from) { where.push('j.entry_date >= ?'); args.push(from); }
  if (to) { where.push('j.entry_date <= ?'); args.push(to); }
  const rows = db.prepare(`select j.id, j.number, j.entry_date, j.memo, l.debit_cents, l.credit_cents, l.memo lmemo, j.status
                             from gl_journal_line l join gl_journal j on j.id = l.journal_id
                            where ${where.join(' and ')}
                            order by j.entry_date, j.id, l.id`).all(...args);
  let running = 0;
  const entries = rows.map((r) => {
    running += acc.normal_side === 'debit' ? r.debit_cents - r.credit_cents : r.credit_cents - r.debit_cents;
    return { journalId: r.id, number: r.number, entryDate: r.entry_date, memo: r.memo, lineMemo: r.lmemo,
      debitCents: r.debit_cents, creditCents: r.credit_cents, runningCents: running, status: r.status };
  });
  return { account: listAccounts(db).find((a) => a.code === acc.code), entries, closingCents: running };
}

/** Income statement: revenue and expense over a window, with the profit the difference implies. */
export function incomeStatement(db, { from = null, to = null } = {}) {
  const rows = balances(db, { from, to }).map(shapeBalance);
  const income = rows.filter((r) => r.type === 'income');
  const expense = rows.filter((r) => r.type === 'expense');
  const sum = (xs) => xs.reduce((s, r) => s + r.balanceCents, 0);
  const revenue = sum(income);
  const costs = sum(expense);
  return { from, to, income, expense, revenueCents: revenue, expenseCents: costs, profitCents: revenue - costs };
}

/** Balance sheet: what is owned, what is owed, and what the difference is — the trial balance in plain language. */
export function balanceSheet(db, { asOf = null } = {}) {
  const rows = balances(db, { to: asOf }).map(shapeBalance);
  const pick = (type) => rows.filter((r) => r.type === type);
  const assets = pick('asset');
  const liabilities = pick('liability');
  const equity = pick('equity');
  const pnl = incomeStatement(db, { to: asOf });
  const assetsTotal = assets.reduce((s, r) => s + r.balanceCents, 0);
  const liabTotal = liabilities.reduce((s, r) => s + r.balanceCents, 0);
  const equityTotal = equity.reduce((s, r) => s + r.balanceCents, 0) + pnl.profitCents;
  return { asOf, assets, liabilities, equity, retainedCents: pnl.profitCents,
    assetsCents: assetsTotal, liabilitiesCents: liabTotal, equityCents: equityTotal,
    liabilitiesAndEquityCents: liabTotal + equityTotal,
    balanced: assetsTotal === liabTotal + equityTotal };
}

// ---------------------------------------------------------------- opening balances ---------------------------------

export function ledgerState(db) {
  const row = db.prepare('select * from gl_ledger where id = 1').get();
  return {
    started: !!row,
    cutoff: row?.cutoff ?? null,
    openingJournalId: row?.opening_journal_id ?? null,
    reason: row?.reason ?? null,
    startedAt: row?.started_at ?? null,
  };
}

/**
 * Begin the ledger: post the opening balances against an explicit cutoff, in one transaction, once.
 *
 * Any imbalance in the supplied figures is absorbed by `3900 Opening balance equity` — the standard place for it —
 * and reported, rather than silently dropped. Documents dated before the cutoff are never posted by the sync, so
 * the historical subledger is preserved and not recognised twice.
 */
export function startLedger(db, { cutoff, balances: opening = [], reason, actorId = null, dryRun = false }) {
  const at = String(cutoff ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(at)) throw new HttpError(400, 'bad_cutoff', 'A cutoff date (YYYY-MM-DD) is required.');
  const why = String(reason ?? '').trim();
  if (!why) throw new HttpError(400, 'reason_required', 'Starting the ledger needs a stated reason.');
  if (ledgerState(db).started) throw new HttpError(409, 'ledger_started', 'The ledger has already been started.');

  const lines = [];
  let debit = 0;
  let credit = 0;
  for (const b of opening) {
    const code = String(b.account ?? b.code ?? '').trim();
    const acc = db.prepare('select * from gl_account where code = ?').get(code);
    if (!acc) throw new HttpError(400, 'unknown_account', `No account ${code}.`);
    if (acc.synthetic) throw new HttpError(400, 'synthetic_account', `${code} is a header account.`);
    const amount = Number(b.amountCents ?? b.balanceCents ?? 0);
    if (!Number.isInteger(amount)) throw new HttpError(400, 'bad_amount', `${code}: opening balances are whole cents.`);
    if (amount === 0) continue;
    const side = b.side ?? b.normalSide ?? acc.normal_side;
    if (!['debit', 'credit'].includes(side)) throw new HttpError(400, 'bad_side', `${code}: side is debit or credit.`);
    // a negative figure on the natural side is the same thing as a positive one on the other side
    const useSide = amount > 0 ? side : (side === 'debit' ? 'credit' : 'debit');
    const mag = Math.abs(amount);
    lines.push({ account: code, debitCents: useSide === 'debit' ? mag : 0, creditCents: useSide === 'credit' ? mag : 0,
      memo: 'opening balance' });
    if (useSide === 'debit') debit += mag; else credit += mag;
  }
  const difference = debit - credit;
  if (difference !== 0) {
    lines.push({ account: '3900', debitCents: difference < 0 ? -difference : 0,
      creditCents: difference > 0 ? difference : 0, memo: 'opening difference' });
  }
  if (!lines.length) throw new HttpError(400, 'nothing_to_open', 'No opening balances were supplied.');
  if (dryRun) {
    return { dryRun: true, cutoff: at, lines, debitCents: debit, creditCents: credit, differenceCents: difference };
  }
  return withTx(db, () => {
    const { journal } = postJournal(db, { entryDate: at, memo: `Opening balances at ${at}`,
      lines, sourceKind: 'opening', sourceId: 'opening', eventKey: 'opening:1', actorId, openingEntry: true });
    db.prepare('insert into gl_ledger (id, cutoff, opening_journal_id, reason, started_by) values (1,?,?,?,?)')
      .run(at, journal.id, why, actorId ?? null);
    // what the opening states per document, so a later amendment can be measured against it instead of being
    // posted whole or dropped
    const bal = db.prepare(`insert or replace into gl_opening_document (kind, doc_id, amount_cents) values (?,?,?)`);
    // The baseline is the document's GROSS total: that is the value the subledger will still report, and it is what a
    // later amendment must be measured against. Payments already made before activation belong in the operator's opening
    // A/R figure, not in this row — storing a net figure here made the first sync post the gross total on top of a baseline
    // that had already deducted the same payments (D3: 610,800c overstated on the TEST-002 book).
    for (const inv of db.prepare("select * from invoice where status <> 'void'").all()) {
      bal.run('invoice', String(inv.id), Number(inv.total_cents));
    }
    for (const si of db.prepare("select * from supplier_invoice where status not in ('cancelled')").all()) {
      const paid = db.prepare('select coalesce(sum(amount_cents),0) v from supplier_payment_allocation where invoice_id = ?').get(si.id).v;
      const credited = db.prepare('select coalesce(sum(amount_cents),0) v from supplier_credit_allocation where invoice_id = ?').get(si.id).v;
      bal.run('supplier_invoice', String(si.id), Number(si.total_cents) - Number(paid) - Number(credited));
    }
    audit(db, { actorId, action: 'gl.ledger.start', entity: 'gl_ledger', entityId: 1,
      detail: { cutoff: at, journal: journal.number, accounts: lines.length, difference } });
    return { started: true, cutoff: at, journal, differenceCents: difference };
  });
}

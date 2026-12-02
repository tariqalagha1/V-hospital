/**
 * Insurance coverage and claims.
 *
 * Coverage resolution is explicit and ordered: a plan-item override wins over the plan default, and a
 * `covered = 0` override means the item is not reimbursable at all. The answer is computed, never
 * stored on the line until adjudication, so a changed plan cannot silently rewrite history.
 *
 * A claim's money is re-derived from its lines on every transition; the client never supplies a total.
 */

import { audit, now } from '../db/lib.mjs';
import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';

const pct = (n, p) => Math.round((n * p) / 100);

export const createPlan = (db, { payerName, planName, basis = 'percent', defaultPercent = 0,
  defaultCapCents = 0, discountPercent = 0, validFrom = null, validTo = null, actorId = null }) =>
  withTx(db, () => {
    if (!payerName?.trim() || !planName?.trim()) throw new HttpError(400, 'name_required', 'payer and plan names are required');
    if (!['percent', 'cap', 'fixed'].includes(basis)) throw new HttpError(400, 'invalid_basis', 'basis must be percent, cap or fixed');
    if (defaultPercent < 0 || defaultPercent > 100) throw new HttpError(400, 'invalid_percent', 'percent must be 0..100');
    const { lastInsertRowid } = db.prepare(`insert into insurance_plan(payer_name, plan_name, basis,
        default_percent, default_cap_cents, discount_percent, valid_from, valid_to, created_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(payerName.trim(), planName.trim(), basis, defaultPercent, defaultCapCents, discountPercent, validFrom, validTo, now());
    audit(db, { actorId, action: 'insurance.plan.create', entity: 'insurance_plan', entityId: Number(lastInsertRowid) });
    return db.prepare('select * from insurance_plan where id = ?').get(Number(lastInsertRowid));
  });

export const setPlanItem = (db, { planId, itemCode, percent = null, capCents = null, fixedCents = null,
  covered = 1, actorId = null }) => withTx(db, () => {
  const plan = db.prepare('select * from insurance_plan where id = ?').get(planId);
  if (!plan) throw new HttpError(404, 'plan_not_found', 'no such plan');
  db.prepare(`insert into insurance_plan_item(plan_id, item_code, percent, cap_cents, fixed_cents, covered)
              values (?, ?, ?, ?, ?, ?)
              on conflict(plan_id, item_code) do update set percent = excluded.percent,
                cap_cents = excluded.cap_cents, fixed_cents = excluded.fixed_cents, covered = excluded.covered`)
    .run(planId, itemCode, percent, capCents, fixedCents, covered);
  audit(db, { actorId, action: 'insurance.plan.item', entity: 'insurance_plan', entityId: planId, detail: { itemCode } });
  return db.prepare('select * from insurance_plan_item where plan_id = ? and item_code = ?').get(planId, itemCode);
});

export const addMember = (db, { planId, patientId, memberNumber, expiryDate = null, actorId = null }) => withTx(db, () => {
  const plan = db.prepare('select * from insurance_plan where id = ?').get(planId);
  if (!plan) throw new HttpError(404, 'plan_not_found', 'no such plan');
  if (!db.prepare('select 1 as x from patient where id = ?').get(patientId)) {
    throw new HttpError(404, 'patient_not_found', 'no such patient');
  }
  try {
    db.prepare(`insert into insurance_member(plan_id, patient_id, member_number, expiry_date, created_at)
                values (?, ?, ?, ?, ?)`).run(planId, patientId, memberNumber, expiryDate, now());
  } catch (err) {
    if (/UNIQUE/.test(err?.message ?? '')) throw new HttpError(409, 'member_exists', 'this patient is already on the plan');
    throw err;
  }
  audit(db, { actorId, action: 'insurance.member.add', entity: 'insurance_member', entityId: patientId });
  return db.prepare('select * from insurance_member where plan_id = ? and patient_id = ?').get(planId, patientId);
});

/** What the plan pays for one item at one price. Pure, so it can be unit-tested and quoted in the UI. */
export function coverageFor(db, { planId, itemCode, amountCents }) {
  const plan = db.prepare('select * from insurance_plan where id = ?').get(planId);
  if (!plan) throw new HttpError(404, 'plan_not_found', 'no such plan');
  const override = db.prepare('select * from insurance_plan_item where plan_id = ? and item_code = ?').get(planId, itemCode);
  if (override && override.covered === 0) {
    return { covered: false, reason: 'item_excluded', approvedCents: 0, patientShareCents: amountCents };
  }
  const basis = override?.fixed_cents != null ? 'fixed'
    : override?.cap_cents != null ? 'cap'
    : override?.percent != null ? 'percent' : plan.basis;
  const percent = override?.percent ?? plan.default_percent;
  const cap = override?.cap_cents ?? plan.default_cap_cents;
  const fixed = override?.fixed_cents ?? 0;

  let approved;
  if (basis === 'fixed') approved = Math.min(fixed, amountCents);
  else if (basis === 'cap') approved = Math.min(cap, amountCents);
  else approved = pct(amountCents, percent);
  if (basis !== 'fixed' && cap > 0) approved = Math.min(approved, cap);
  approved = Math.max(0, Math.min(approved, amountCents));
  return { covered: true, basis, percent, capCents: cap, approvedCents: approved,
    patientShareCents: amountCents - approved };
}

const recalc = (db, claimId) => {
  const rows = db.prepare('select claimed_cents, approved_cents, patient_share_cents from claim_line where claim_id = ?').all(claimId);
  const claimed = rows.reduce((s, r) => s + r.claimed_cents, 0);
  const approved = rows.reduce((s, r) => s + r.approved_cents, 0);
  const share = rows.reduce((s, r) => s + r.patient_share_cents, 0);
  db.prepare(`update claim set total_claimed_cents = ?, total_approved_cents = ?, patient_share_cents = ?
              where id = ?`).run(claimed, approved, share, claimId);
  return { claimed, approved, share };
};

export const createClaim = (db, { patientId, invoiceId = null, planId = null, memberNumber = null, actorId = null }) =>
  withTx(db, () => {
    if (!db.prepare('select 1 as x from patient where id = ?').get(patientId)) {
      throw new HttpError(404, 'patient_not_found', 'no such patient');
    }
    let lines = [];
    if (invoiceId != null) {
      const inv = db.prepare('select * from invoice where id = ?').get(invoiceId);
      if (!inv) throw new HttpError(404, 'invoice_not_found', 'no such invoice');
      if (inv.patient_id !== patientId) throw new HttpError(409, 'invoice_patient_mismatch', 'that invoice belongs to another patient');
      lines = db.prepare('select * from invoice_line where invoice_id = ? order by id').all(invoiceId)
        .map((l) => ({ itemCode: l.price_code ?? l.description, description: l.description,
          qty: l.qty, amount: l.amount_cents }));
    }
    let id;
    try {
      const res = db.prepare(`insert into claim(patient_id, invoice_id, plan_id, member_number, created_at, created_by)
                              values (?, ?, ?, ?, ?, ?)`).run(patientId, invoiceId, planId, memberNumber, now(), actorId);
      id = Number(res.lastInsertRowid);
    } catch (err) {
      if (/UNIQUE/.test(err?.message ?? '')) throw new HttpError(409, 'claim_exists', 'this invoice already has a live claim');
      throw err;
    }
    let no = 0;
    for (const l of lines) {
      const cov = planId == null ? { approvedCents: 0, patientShareCents: l.amount }
        : coverageFor(db, { planId, itemCode: l.itemCode, amountCents: l.amount });
      db.prepare(`insert into claim_line(claim_id, line_no, item_code, description, qty,
                    claimed_cents, approved_cents, patient_share_cents)
                  values (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, ++no, String(l.itemCode), l.description, l.qty, l.amount, cov.approvedCents, cov.patientShareCents);
    }
    recalc(db, id);
    db.prepare('insert into claim_event(claim_id, kind, note, at, actor_id) values (?, ?, ?, ?, ?)')
      .run(id, 'created', `${lines.length} line(s)`, now(), actorId);
    audit(db, { actorId, action: 'claim.create', entity: 'claim', entityId: id });
    return getClaim(db, { claimId: id });
  });

export function getClaim(db, { claimId }) {
  const claim = db.prepare(`select c.*, p.mrn, p.given_name || ' ' || p.family_name as patient_name,
                                   ip.payer_name, ip.plan_name
                            from claim c join patient p on p.id = c.patient_id
                            left join insurance_plan ip on ip.id = c.plan_id
                            where c.id = ?`).get(claimId);
  if (!claim) throw new HttpError(404, 'claim_not_found', 'no such claim');
  claim.lines = db.prepare('select * from claim_line where claim_id = ? order by line_no').all(claimId);
  claim.events = db.prepare('select * from claim_event where claim_id = ? order by id').all(claimId);
  return claim;
}

export const listClaims = (db, { status = null, patientId = null, limit = 100 } = {}) => {
  const where = [], params = [];
  if (status) { where.push('c.status = ?'); params.push(status); }
  if (patientId) { where.push('c.patient_id = ?'); params.push(patientId); }
  return db.prepare(`select c.*, p.mrn, p.given_name || ' ' || p.family_name as patient_name
                     from claim c join patient p on p.id = c.patient_id
                     ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by c.created_at desc limit ?`).all(...params, limit);
};

const TRANSITIONS = {
  draft: ['submitted', 'void'],
  submitted: ['approved', 'partially_approved', 'rejected', 'void'],
  approved: ['void'],
  partially_approved: ['void'],
  rejected: ['void'],
  void: [],
};

export const submitClaim = (db, { claimId, payerRef = null, actorId = null }) => withTx(db, () => {
  const claim = db.prepare('select * from claim where id = ?').get(claimId);
  if (!claim) throw new HttpError(404, 'claim_not_found', 'no such claim');
  if (claim.status !== 'draft') throw new HttpError(409, 'not_draft', `claim is ${claim.status}`);
  if (claim.total_claimed_cents === 0) throw new HttpError(409, 'nothing_to_claim', 'the claim has no lines');
  const changed = db.prepare(`update claim set status = 'submitted', submitted_at = ?, payer_ref = ?,
                              version = version + 1 where id = ? and status = 'draft' and version = ?`)
    .run(now(), payerRef, claimId, claim.version).changes;
  if (changed !== 1) throw new HttpError(409, 'stale_version', 'the claim changed underneath you');
  db.prepare('insert into claim_event(claim_id, kind, note, at, actor_id) values (?, ?, ?, ?, ?)')
    .run(claimId, 'submitted', payerRef, now(), actorId);
  audit(db, { actorId, action: 'claim.submit', entity: 'claim', entityId: claimId });
  return getClaim(db, { claimId });
});

/** Adjudicate one line. The decision is per line, and the claim status follows from the lines. */
export const adjudicateLine = (db, { claimId, lineNo, approvedCents, message = null, actorId = null }) =>
  withTx(db, () => {
    const claim = db.prepare('select * from claim where id = ?').get(claimId);
    if (!claim) throw new HttpError(404, 'claim_not_found', 'no such claim');
    if (claim.status !== 'submitted') throw new HttpError(409, 'not_submitted', `claim is ${claim.status}`);
    const line = db.prepare('select * from claim_line where claim_id = ? and line_no = ?').get(claimId, lineNo);
    if (!line) throw new HttpError(404, 'line_not_found', 'no such claim line');
    const approved = Math.max(0, Math.min(Number(approvedCents), line.claimed_cents));
    const share = line.claimed_cents - approved;
    const status = approved === 0 ? 'rejected' : approved === line.claimed_cents ? 'approved' : 'partially_approved';
    db.prepare(`update claim_line set approved_cents = ?, patient_share_cents = ?, line_status = ?, message = ?
                where id = ?`).run(approved, share, status, message, line.id);
    db.prepare('insert into claim_event(claim_id, kind, note, at, actor_id) values (?, ?, ?, ?, ?)')
      .run(claimId, `line_${status}`, `line ${lineNo}: ${approved}/${line.claimed_cents}`, now(), actorId);
    const totals = recalc(db, claimId);
    const pending = db.prepare("select count(*) n from claim_line where claim_id = ? and line_status = 'pending'").get(claimId).n;
    let claimStatus = 'submitted';
    if (pending === 0) {
      claimStatus = totals.approved === 0 ? 'rejected'
        : totals.approved === totals.claimed ? 'approved' : 'partially_approved';
      db.prepare('update claim set status = ?, decided_at = ? where id = ?').run(claimStatus, now(), claimId);
      db.prepare('insert into claim_event(claim_id, kind, note, at, actor_id) values (?, ?, ?, ?, ?)')
        .run(claimId, claimStatus, `approved ${totals.approved} of ${totals.claimed}`, now(), actorId);
    }
    audit(db, { actorId, action: 'claim.adjudicate', entity: 'claim', entityId: claimId, detail: { lineNo, approved } });
    return getClaim(db, { claimId });
  });

export const voidClaim = (db, { claimId, reason, actorId = null }) => withTx(db, () => {
  const claim = db.prepare('select * from claim where id = ?').get(claimId);
  if (!claim) throw new HttpError(404, 'claim_not_found', 'no such claim');
  if (!TRANSITIONS[claim.status]?.includes('void')) {
    throw new HttpError(409, 'cannot_void', `a ${claim.status} claim cannot be voided`);
  }
  db.prepare("update claim set status = 'void', version = version + 1 where id = ?").run(claimId);
  db.prepare('insert into claim_event(claim_id, kind, note, at, actor_id) values (?, ?, ?, ?, ?)')
    .run(claimId, 'void', reason, now(), actorId);
  audit(db, { actorId, action: 'claim.void', entity: 'claim', entityId: claimId });
  return getClaim(db, { claimId });
});

export function plans(db) {
  return db.prepare(`select p.*, (select count(*) from insurance_plan_item i where i.plan_id = p.id) items,
                            (select count(*) from insurance_member m where m.plan_id = p.id) members
                     from insurance_plan p where p.is_active = 1 order by p.payer_name, p.plan_name`).all();
}

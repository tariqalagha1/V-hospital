/**
 * The treatment-plan code workflow.
 *
 * The reference models a plan as a template (`VS_TreatmentPlanTemplate`) whose entries carry a code, a description and
 * a `DaysAfterPlanStart` + `StartTime` — that is, a timetable of coded steps. Assigning the template to a patient turns
 * those offsets into due dates; the workflow is then completing or dismissing each step, with the plan closing when
 * nothing is pending. Codes come from `VS_ProcedureCode`.
 *
 * The plan is never rewritten: an entry is completed or dismissed with a reason, and the plan keeps both.
 */

import { withTx } from '../db/tx.mjs';
import { audit, now } from '../db/lib.mjs';
import { HttpError } from './errors.mjs';

const clean = (v) => (v == null ? null : String(v).trim() || null);

export function listTemplates(db) {
  return db.prepare(`select t.*, (select count(*) from treatment_plan_entry e where e.template_code = t.code) as steps
                     from treatment_plan_template t where t.active = 1 order by t.name`).all();
}

export function templateDetail(db, code) {
  const t = db.prepare('select * from treatment_plan_template where code = ?').get(code);
  if (!t) throw new HttpError(404, 'template_not_found', 'No such treatment plan template.');
  t.entries = db.prepare('select * from treatment_plan_entry where template_code = ? order by days_after_start, id').all(code);
  return t;
}

export const addTemplate = (db, { code, name, note = null, entries = [], actorId }) => withTx(db, () => {
  const key = clean(code);
  if (!key) throw new HttpError(400, 'code_required', 'A plan template needs a code.');
  if (!clean(name)) throw new HttpError(400, 'name_required', 'A plan template needs a name.');
  if (db.prepare('select code from treatment_plan_template where code = ?').get(key)) {
    throw new HttpError(409, 'template_exists', `${key} already exists.`);
  }
  if (!Array.isArray(entries) || entries.length === 0) throw new HttpError(400, 'no_entries', 'A plan needs at least one step.');
  db.prepare('insert into treatment_plan_template (code, name, note) values (?, ?, ?)').run(key, clean(name), clean(note));
  for (const e of entries) {
    const stepCode = clean(e?.code);
    const stepName = clean(e?.name);
    if (!stepCode || !stepName) throw new HttpError(400, 'step_incomplete', 'Every step needs a code and a name.');
    const days = Number(e.daysAfterStart ?? 0);
    if (!Number.isInteger(days) || days < 0) throw new HttpError(400, 'bad_offset', 'Days after start must be 0 or more.');
    db.prepare('insert into treatment_plan_entry (template_code, code, name, days_after_start, start_time) values (?, ?, ?, ?, ?)')
      .run(key, stepCode, stepName, days, clean(e.startTime));
  }
  audit(db, { actorId, action: 'plan.template.create', entity: 'treatment_plan_template', entityId: null,
    detail: { code: key, steps: entries.length } });
  return templateDetail(db, key);
});

function dueOn(startIso, days) {
  const d = new Date(startIso);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export const assignPlan = (db, { encounterId, templateCode, startDate = null, actorId }) => withTx(db, () => {
  const enc = db.prepare('select id from encounter where id = ?').get(encounterId);
  if (!enc) throw new HttpError(404, 'encounter_not_found', 'No such encounter.');
  const tpl = templateDetail(db, templateCode);
  const open = db.prepare("select id from patient_treatment_plan where encounter_id = ? and status = 'active'").get(encounterId);
  if (open) throw new HttpError(409, 'plan_active', 'That encounter already has an active treatment plan.');

  const start = startDate ? String(startDate).slice(0, 10) : now().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) throw new HttpError(400, 'bad_start', 'Start date must be YYYY-MM-DD.');
  const info = db.prepare('insert into patient_treatment_plan (encounter_id, template_code, created_by) values (?, ?, ?)')
    .run(encounterId, templateCode, actorId);
  const planId = Number(info.lastInsertRowid);
  for (const e of tpl.entries) {
    db.prepare('insert into patient_treatment_entry (plan_id, code, name, due_on) values (?, ?, ?, ?)')
      .run(planId, e.code, e.name, dueOn(start, e.days_after_start));
  }
  audit(db, { actorId, action: 'plan.assign', entity: 'patient_treatment_plan', entityId: planId,
    detail: { encounterId, templateCode, start } });
  return planDetail(db, planId);
});

export function planDetail(db, planId) {
  const plan = db.prepare(`select p.*, t.name as template_name, u.display_name as created_by_name
                           from patient_treatment_plan p
                           join treatment_plan_template t on t.code = p.template_code
                           join app_user u on u.id = p.created_by where p.id = ?`).get(planId);
  if (!plan) throw new HttpError(404, 'plan_not_found', 'No such treatment plan.');
  plan.entries = db.prepare(`select e.*, u.display_name as completed_by_name from patient_treatment_entry e
                             left join app_user u on u.id = e.completed_by
                             where e.plan_id = ? order by e.due_on, e.id`).all(planId);
  plan.pending = plan.entries.filter((e) => e.status === 'pending').length;
  return plan;
}

export function plansFor(db, { encounterId }) {
  return db.prepare(`select p.*, t.name as template_name from patient_treatment_plan p
                     join treatment_plan_template t on t.code = p.template_code
                     where p.encounter_id = ? order by p.started_at desc`).all(encounterId);
}

function closeIfFinished(db, planId, actorId) {
  const { pending } = db.prepare("select count(*) as pending from patient_treatment_entry where plan_id = ? and status = 'pending'")
    .get(planId);
  if (pending === 0) {
    db.prepare("update patient_treatment_plan set status = 'completed', closed_at = ?, closed_by = ? where id = ? and status = 'active'")
      .run(now(), actorId, planId);
  }
}

export const completeEntry = (db, { planId, entryId, note = null, actorId }) => withTx(db, () => {
  const entry = db.prepare('select * from patient_treatment_entry where id = ? and plan_id = ?').get(entryId, planId);
  if (!entry) throw new HttpError(404, 'entry_not_found', 'No such plan step.');
  const plan = db.prepare('select status from patient_treatment_plan where id = ?').get(planId);
  if (plan.status !== 'active') throw new HttpError(409, 'plan_closed', 'That plan is not active.');
  if (entry.status !== 'pending') throw new HttpError(409, 'entry_closed', `That step is already ${entry.status}.`);
  db.prepare("update patient_treatment_entry set status = 'done', completed_at = ?, completed_by = ?, note = ? where id = ?")
    .run(now(), actorId, clean(note), entryId);
  closeIfFinished(db, planId, actorId);
  audit(db, { actorId, action: 'plan.entry.done', entity: 'patient_treatment_entry', entityId: entryId,
    detail: { planId, code: entry.code } });
  return planDetail(db, planId);
});

export const dismissEntry = (db, { planId, entryId, reason, actorId }) => withTx(db, () => {
  const why = clean(reason);
  if (!why) throw new HttpError(400, 'reason_required', 'Dismissing a step needs a reason.');
  const entry = db.prepare('select * from patient_treatment_entry where id = ? and plan_id = ?').get(entryId, planId);
  if (!entry) throw new HttpError(404, 'entry_not_found', 'No such plan step.');
  if (entry.status !== 'pending') throw new HttpError(409, 'entry_closed', `That step is already ${entry.status}.`);
  const plan = db.prepare('select status from patient_treatment_plan where id = ?').get(planId);
  if (plan.status !== 'active') throw new HttpError(409, 'plan_closed', 'That plan is not active.');
  db.prepare("update patient_treatment_entry set status = 'dismissed', completed_at = ?, completed_by = ?, note = ? where id = ?")
    .run(now(), actorId, why, entryId);
  closeIfFinished(db, planId, actorId);
  audit(db, { actorId, action: 'plan.entry.dismiss', entity: 'patient_treatment_entry', entityId: entryId,
    detail: { planId, code: entry.code, reason: why } });
  return planDetail(db, planId);
});

/** The printable code list the reference gates behind AllowCodePrinting. */
export function planCodes(db, planId) {
  const plan = planDetail(db, planId);
  return { plan: plan.id, patient: plan.encounter_id, status: plan.status,
    codes: plan.entries.map((e) => ({ code: e.code, name: e.name, dueOn: e.due_on, status: e.status })) };
}

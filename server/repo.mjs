/** Data access. Every clinical read/write goes through here so audit stays honest. */

import { withTx } from '../db/tx.mjs';
import { hit } from './failpoint.mjs';
import { audit, ageFrom, now } from '../db/lib.mjs';
import { listOrders, criticalResults } from './orders.mjs';
import { listDocuments } from './catalogue.mjs';
import { listPrescriptions } from './pharmacy.mjs';
import { listInvoices } from './billing.mjs';

export function searchPatients(db, q = '', limit = 25) {
  const term = String(q ?? '').trim();
  if (!term) {
    return db.prepare(`
      select p.id, p.mrn, p.given_name, p.family_name, p.date_of_birth, p.sex, p.phone,
             (select count(*) from encounter e where e.patient_id = p.id) as encounter_count
      from patient p where p.deleted_at is null order by p.family_name limit ?`).all(limit);
  }
  const like = `%${term.replace(/[%_]/g, (m) => '\\' + m)}%`;
  return db.prepare(`
    select p.id, p.mrn, p.given_name, p.family_name, p.date_of_birth, p.sex, p.phone,
           (select count(*) from encounter e where e.patient_id = p.id) as encounter_count
    from patient p
    where p.deleted_at is null
      and (p.mrn like ? escape '\\'
        or p.given_name like ? escape '\\'
        or p.family_name like ? escape '\\'
        or (p.given_name || ' ' || p.family_name) like ? escape '\\'
        or p.phone like ? escape '\\')
    order by p.family_name, p.given_name
    limit ?`).all(like, like, like, like, like, limit);
}

export function getPatient(db, id) {
  const p = db.prepare('select * from patient where id = ? and deleted_at is null').get(id);
  if (!p) return null;
  p.age = ageFrom(p.date_of_birth);
  p.allergies = db.prepare(`
    select a.id, a.substance, a.reaction, a.severity, u.display_name as recorded_by_name
    from patient_allergy a left join app_user u on u.id = a.recorded_by
    where a.patient_id = ? and a.deleted_at is null order by a.severity desc`).all(id);
  p.encounters = db.prepare(`
    select e.id, e.kind, e.status, e.arrived_at, e.chief_complaint, e.triage_level,
           u.display_name as practitioner, l.name as location
    from encounter e
    left join app_user u on u.id = e.practitioner_id
    left join location l on l.id = e.location_id
    where e.patient_id = ? order by e.arrived_at desc`).all(id);
  return p;
}

function createEncounterTx(db, { patientId, kind = 'ed', chiefComplaint = null, triageLevel = null, locationId = null, practitionerId = null, actorId }) {
  const patient = db.prepare('select id from patient where id = ? and deleted_at is null').get(patientId);
  if (!patient) throw new Error('patient_not_found');
  if (!['ed', 'outpatient', 'inpatient', 'telehealth'].includes(kind)) throw new Error('bad_kind');
  const res = db.prepare(`insert into encounter(patient_id, location_id, kind, status, triage_level, chief_complaint, practitioner_id)
                          values (?,?,?,?,?,?,?)`)
    .run(patientId, locationId, kind, 'open', triageLevel, chiefComplaint, practitionerId);
  const id = Number(res.lastInsertRowid);
  hit('encounter.create.after_insert');
  const actorLabel = actorId == null ? 'system'
    : db.prepare('select display_name from app_user where id = ?').get(actorId)?.display_name ?? 'staff';
  audit(db, { actorId, actorLabel, action: 'encounter.create', entity: 'encounter', entityId: id, detail: { patientId, kind } });
  return getEncounter(db, id);
}
export function createEncounter(...args) { return withTx(args[0], () => createEncounterTx(...args)); }

export function getEncounter(db, id) {
  const e = db.prepare(`
    select e.*, p.mrn, p.given_name, p.family_name, p.date_of_birth, p.sex, p.blood_group,
           p.phone, u.display_name as practitioner_name, l.name as location_name
    from encounter e
    join patient p on p.id = e.patient_id
    left join app_user u on u.id = e.practitioner_id
    left join location l on l.id = e.location_id
    where e.id = ?`).get(id);
  if (!e) return null;
  e.patient = { id: e.patient_id, mrn: e.mrn, given_name: e.given_name, family_name: e.family_name, age: ageFrom(e.date_of_birth), sex: e.sex, blood_group: e.blood_group, phone: e.phone };
  e.allergies = db.prepare(`
    select substance, reaction, severity from patient_allergy
    where patient_id = ? and deleted_at is null order by severity desc`).all(e.patient_id);

  e.notes = db.prepare(`
    select n.id, n.kind, n.body, n.source, n.created_at, u.display_name as author
    from note n left join app_user u on u.id = n.author_id
    where n.encounter_id = ? order by n.created_at`).all(id);

  const obs = db.prepare(`
    select code, label, value_num, value_text, unit, taken_at from observation
    where encounter_id = ? order by taken_at desc, id desc`).all(id);
  const seen = new Set();
  e.vitals = [];
  for (const o of obs) {
    if (seen.has(o.code)) continue;      // latest value per code
    seen.add(o.code);
    e.vitals.push(o);
  }
  e.vitals.reverse();

  e.diagnoses = db.prepare('select id, system, code, label, is_primary, certainty from diagnosis where encounter_id = ? order by is_primary desc, id').all(id);
  e.orders = listOrders(db, id);
  e.critical_results = criticalResults(db, id);
  e.documents = listDocuments(db, e.patient_id);
  e.prescriptions = listPrescriptions(db, id);
  e.invoices = listInvoices(db, { encounterId: id });
  e.suggestions = db.prepare(`
    select s.id, s.kind, s.provider, s.model, s.content, s.status, s.created_at,
           s.decided_at, s.note_id, u.display_name as decided_by_name
    from ai_suggestion s left join app_user u on u.id = s.decided_by
    where s.encounter_id = ? order by s.id desc`).all(id);
  return e;
}

const actorLabel = (db, id) => (id == null ? null
  : db.prepare('select display_name from app_user where id = ?').get(id)?.display_name ?? null);

function createNoteTx(db, { encounterId, authorId, kind, body, source = 'human', supersedesId = null }) {
  const res = db.prepare('insert into note(encounter_id, author_id, kind, body, source, supersedes_id) values (?,?,?,?,?,?)')
    .run(encounterId, authorId, kind, body, source, supersedesId);
  const id = Number(res.lastInsertRowid);
  hit('note.create.after_insert');
  audit(db, { actorId: authorId, actorLabel: actorLabel(db, authorId), action: 'note.create', entity: 'note', entityId: id, detail: { encounterId, kind, source } });
  return db.prepare('select * from note where id = ?').get(id);
}
export function createNote(...args) { return withTx(args[0], () => createNoteTx(...args)); }

/** Structured facts handed to the model. Nothing here is free text from another system. */
export function encounterFacts(db, encounterId) {
  const e = getEncounter(db, encounterId);
  if (!e) return null;
  return {
    patient: {
      mrn: e.patient.mrn,
      name: `${e.patient.given_name} ${e.patient.family_name}`,
      age: e.patient.age,
      sex: e.patient.sex,
      blood_group: e.patient.blood_group,
    },
    allergies: e.allergies.map((a) => `${a.substance} (${a.severity}${a.reaction ? ', ' + a.reaction : ''})`),
    encounter: {
      kind: e.kind,
      status: e.status,
      arrived_at: e.arrived_at,
      chief_complaint: e.chief_complaint,
      triage_level: e.triage_level,
      location: e.location_name,
      practitioner: e.practitioner_name,
    },
    vitals: e.vitals.map((v) => `${v.label}: ${v.value_num ?? v.value_text}${v.unit ? ' ' + v.unit : ''}`),
    diagnoses: e.diagnoses.map((d) => `${d.system} ${d.code} ${d.label}${d.certainty ? ' (' + d.certainty + ')' : ''}`),
    notes: e.notes.map((n) => ({ kind: n.kind, author: n.author, at: n.created_at, body: n.body })),
  };
}

export function getPrompt(db, name) {
  return db.prepare('select * from ai_prompt where name = ? and is_active = 1').get(name) ?? null;
}

export function createAiSession(db, { patientId, encounterId, provider, model, contextName, createdBy }) {
  const res = db.prepare(`insert into ai_session(patient_id, encounter_id, provider, model, context_name, created_by)
                          values (?,?,?,?,?,?)`)
    .run(patientId, encounterId, provider, model, contextName, createdBy);
  return Number(res.lastInsertRowid);
}

export function saveAiMessage(db, { sessionId, role, content, tokensIn = null, tokensOut = null, latencyMs = null }) {
  db.prepare('insert into ai_message(session_id, role, content, tokens_in, tokens_out, latency_ms) values (?,?,?,?,?,?)')
    .run(sessionId, role, content, tokensIn, tokensOut, latencyMs);
}

export function createSuggestion(db, { sessionId, encounterId, patientId, kind, promptId, provider, model, content }) {
  const res = db.prepare(`insert into ai_suggestion(session_id, encounter_id, patient_id, kind, prompt_id, provider, model, content)
                          values (?,?,?,?,?,?,?,?)`)
    .run(sessionId, encounterId, patientId, kind, promptId, provider, model, content);
  const id = Number(res.lastInsertRowid);
  audit(db, { actorLabel: 'clinical assistant', action: 'ai.suggest', entity: 'ai_suggestion', entityId: id, detail: { encounterId, kind, provider, model }, aiSuggestionId: id });
  return db.prepare('select * from ai_suggestion where id = ?').get(id);
}

/** Accept or reject a proposal. Accepting is what writes into the chart, and by whom. */
function decideSuggestionTx(db, { suggestionId, decision, actorId, note = null }) {
  if (!['accepted', 'rejected'].includes(decision)) throw new Error('decision must be accepted or rejected');
  const s = db.prepare('select * from ai_suggestion where id = ?').get(suggestionId);
  if (!s) return { error: 'not_found' };
  if (s.status !== 'proposed') return { error: 'already_decided', status: s.status };

  let noteId = null;
  if (decision === 'accepted') {
    const created = createNote(db, {
      encounterId: s.encounter_id,
      authorId: actorId,
      kind: 'ai_summary',
      body: s.content,
      source: 'ai',
    });
    noteId = created.id;
  }
  db.prepare(`update ai_suggestion set status = ?, decided_at = ?, decided_by = ?, decision_note = ?, note_id = ?
              where id = ?`).run(decision, now(), actorId, note, noteId, suggestionId);

  audit(db, {
    actorId,
    actorLabel: actorLabel(db, actorId),
    action: decision === 'accepted' ? 'ai.accept' : 'ai.reject',
    entity: 'ai_suggestion',
    entityId: suggestionId,
    detail: { model: s.model, provider: s.provider, noteId, decisionNote: note },
    aiSuggestionId: suggestionId,
  });
  return db.prepare('select * from ai_suggestion where id = ?').get(suggestionId);
}
export function decideSuggestion(...args) { return withTx(args[0], () => decideSuggestionTx(...args)); }

export function listAudit(db, { entity = null, entityId = null, limit = 100 } = {}) {
  if (entity && entityId != null) {
    return db.prepare(`select * from audit_event where entity = ? and entity_id = ? order by id desc limit ?`).all(entity, entityId, limit);
  }
  return db.prepare('select * from audit_event order by id desc limit ?').all(limit);
}

export function users(db) {
  return db.prepare('select id, username, display_name, role from app_user where is_active = 1 order by role, display_name').all();
}

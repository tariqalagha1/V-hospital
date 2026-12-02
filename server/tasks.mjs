/**
 * Tasks and events — the hospital's shared work list.
 *
 * One table (`work_item`) covers both: a task is owed by a due time, an event occupies a window. Every
 * mutation writes its history row in the same transaction, and the CHECK constraints refuse a finished
 * item without a closer or a cancelled one without a reason, so no reader has to guess.
 */

import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';

const KINDS = new Set(['task', 'event']);
const PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const OPEN_STATES = ['open', 'in_progress'];

const clean = (v) => (typeof v === 'string' ? v.trim() : v);
const isoOrNull = (v) => {
  const s = clean(v);
  if (!s) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, 'invalid_time', 'timestamps must be ISO-8601');
  return d.toISOString();
};

function record(db, { id, action, actorId = null, detail = null }) {
  db.prepare('insert into work_item_event (work_item_id, action, actor_id, detail) values (?,?,?,?)')
    .run(id, action, actorId, detail ? JSON.stringify(detail) : null);
}

export function createWorkItem(db, { kind = 'task', title, detail = null, priority = 'normal', dueAt = null,
  startsAt = null, endsAt = null, assigneeId = null, patientId = null, encounterId = null, actorId = null }) {
  const k = clean(kind) || 'task';
  if (!KINDS.has(k)) throw new HttpError(400, 'invalid_kind', 'kind must be task or event');
  const name = clean(title);
  if (!name) throw new HttpError(400, 'title_required', 'a work item needs a title');
  if (name.length > 200) throw new HttpError(400, 'title_too_long', 'titles are limited to 200 characters');
  const prio = clean(priority) || 'normal';
  if (!PRIORITIES.has(prio)) throw new HttpError(400, 'invalid_priority', 'unknown priority');

  const due = isoOrNull(dueAt);
  const starts = isoOrNull(startsAt);
  const ends = isoOrNull(endsAt);

  if (k === 'task' && !due) throw new HttpError(400, 'due_required', 'a task needs a due time');
  if (k === 'event' && (!starts || !ends)) throw new HttpError(400, 'window_required', 'an event needs a start and an end');
  if (k === 'event' && new Date(ends) <= new Date(starts)) throw new HttpError(400, 'invalid_window', 'an event must end after it starts');

  if (assigneeId && !db.prepare('select 1 as x from app_user where id = ?').get(Number(assigneeId))) {
    throw new HttpError(400, 'unknown_assignee', 'no such user');
  }
  if (patientId && !db.prepare('select 1 as x from patient where id = ?').get(Number(patientId))) {
    throw new HttpError(400, 'unknown_patient', 'no such patient');
  }

  return withTx(db, () => {
    const info = db.prepare(`insert into work_item
      (kind, title, detail, priority, status, due_at, starts_at, ends_at, assignee_id, patient_id, encounter_id, created_by)
      values (?,?,?,?, 'open', ?,?,?,?,?,?,?)`)
      .run(k, name, clean(detail) || null, prio, due, starts, ends,
        assigneeId ? Number(assigneeId) : null, patientId ? Number(patientId) : null,
        encounterId ? Number(encounterId) : null, actorId ?? null);
    const id = Number(info.lastInsertRowid);
    record(db, { id, action: 'created', actorId, detail: { kind: k, assigneeId: assigneeId ?? null } });
    return getWorkItem(db, { id });
  });
}

export function getWorkItem(db, { id }) {
  const row = db.prepare(`select w.*, u.display_name as assignee_name, c.display_name as created_by_name,
                                 p.mrn, p.given_name || ' ' || p.family_name as patient_name
                          from work_item w
                          left join app_user u on u.id = w.assignee_id
                          left join app_user c on c.id = w.created_by
                          left join patient p on p.id = w.patient_id
                          where w.id = ?`).get(Number(id));
  if (!row) throw new HttpError(404, 'work_item_not_found', 'no such work item');
  row.history = db.prepare(`select e.id, e.at, e.action, e.detail, u.display_name as actor
                            from work_item_event e left join app_user u on u.id = e.actor_id
                            where e.work_item_id = ? order by e.id`).all(Number(id));
  return row;
}

export function listWorkItems(db, { status = null, assigneeId = null, kind = null, patientId = null,
  from = null, to = null, limit = 200 } = {}) {
  const where = [];
  const params = [];
  if (status === 'open') { where.push("w.status in ('open','in_progress')"); }
  else if (status) { where.push('w.status = ?'); params.push(status); }
  if (assigneeId) { where.push('w.assignee_id = ?'); params.push(Number(assigneeId)); }
  if (kind) { where.push('w.kind = ?'); params.push(kind); }
  if (patientId) { where.push('w.patient_id = ?'); params.push(Number(patientId)); }
  // a window filter matches a task's due time or an event's start
  if (from) { where.push("coalesce(w.starts_at, w.due_at) >= ?"); params.push(from); }
  if (to) { where.push("coalesce(w.starts_at, w.due_at) <= ?"); params.push(to); }
  return db.prepare(`select w.*, u.display_name as assignee_name,
                            p.mrn, p.given_name || ' ' || p.family_name as patient_name
                     from work_item w
                     left join app_user u on u.id = w.assignee_id
                     left join patient p on p.id = w.patient_id
                     ${where.length ? 'where ' + where.join(' and ') : ''}
                     order by coalesce(w.starts_at, w.due_at, w.created_at), w.id
                     limit ?`).all(...params, Math.min(Number(limit) || 200, 500));
}

export function assignWorkItem(db, { id, assigneeId, actorId = null }) {
  return withTx(db, () => {
    const item = db.prepare('select * from work_item where id = ?').get(Number(id));
    if (!item) throw new HttpError(404, 'work_item_not_found', 'no such work item');
    if (!OPEN_STATES.includes(item.status)) throw new HttpError(409, 'closed_item', `item is ${item.status}`);
    if (assigneeId && !db.prepare('select 1 as x from app_user where id = ?').get(Number(assigneeId))) {
      throw new HttpError(400, 'unknown_assignee', 'no such user');
    }
    db.prepare("update work_item set assignee_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?")
      .run(assigneeId ? Number(assigneeId) : null, Number(id));
    record(db, { id: Number(id), action: 'assigned', actorId, detail: { assigneeId: assigneeId ?? null } });
    return getWorkItem(db, { id });
  });
}

export function startWorkItem(db, { id, actorId = null }) {
  return withTx(db, () => {
    const item = db.prepare('select * from work_item where id = ?').get(Number(id));
    if (!item) throw new HttpError(404, 'work_item_not_found', 'no such work item');
    if (item.status !== 'open') throw new HttpError(409, 'wrong_status', `item is ${item.status}`);
    db.prepare("update work_item set status = 'in_progress', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?")
      .run(Number(id));
    record(db, { id: Number(id), action: 'started', actorId });
    return getWorkItem(db, { id });
  });
}

export function completeWorkItem(db, { id, actorId = null, note = null }) {
  return withTx(db, () => {
    const item = db.prepare('select * from work_item where id = ?').get(Number(id));
    if (!item) throw new HttpError(404, 'work_item_not_found', 'no such work item');
    if (item.status === 'done') throw new HttpError(409, 'already_done', 'that item is already complete');
    if (item.status === 'cancelled') throw new HttpError(409, 'cancelled_item', 'a cancelled item cannot be completed');
    db.prepare(`update work_item
                   set status = 'done', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), completed_by = ?,
                       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                 where id = ?`).run(actorId ?? null, Number(id));
    record(db, { id: Number(id), action: 'completed', actorId, detail: note ? { note } : null });
    return getWorkItem(db, { id });
  });
}

export function reopenWorkItem(db, { id, actorId = null }) {
  return withTx(db, () => {
    const item = db.prepare('select * from work_item where id = ?').get(Number(id));
    if (!item) throw new HttpError(404, 'work_item_not_found', 'no such work item');
    if (item.status !== 'done') throw new HttpError(409, 'wrong_status', `item is ${item.status}`);
    db.prepare("update work_item set status = 'open', completed_at = null, completed_by = null, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?")
      .run(Number(id));
    record(db, { id: Number(id), action: 'reopened', actorId });
    return getWorkItem(db, { id });
  });
}

export function cancelWorkItem(db, { id, reason, actorId = null }) {
  const why = clean(reason);
  if (!why) throw new HttpError(400, 'reason_required', 'a cancellation needs a reason');
  return withTx(db, () => {
    const item = db.prepare('select * from work_item where id = ?').get(Number(id));
    if (!item) throw new HttpError(404, 'work_item_not_found', 'no such work item');
    if (item.status === 'done') throw new HttpError(409, 'already_done', 'a completed item cannot be cancelled');
    if (item.status === 'cancelled') throw new HttpError(409, 'already_cancelled', 'that item is already cancelled');
    db.prepare(`update work_item set status = 'cancelled', cancel_reason = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                 where id = ?`).run(why, Number(id));
    record(db, { id: Number(id), action: 'cancelled', actorId, detail: { reason: why } });
    return getWorkItem(db, { id });
  });
}

export function dueWorkItems(db, { withinHours = 24, now = new Date().toISOString() } = {}) {
  const limit = new Date(new Date(now).getTime() + Number(withinHours) * 3600_000).toISOString();
  return db.prepare(`select w.*, u.display_name as assignee_name
                     from work_item w left join app_user u on u.id = w.assignee_id
                     where w.status in ('open','in_progress') and w.due_at is not null and w.due_at <= ?
                     order by w.due_at limit 100`).all(limit);
}

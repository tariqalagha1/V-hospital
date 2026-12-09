/**
 * The front desk's queue (HM7-19).
 *
 * The reference has no check-in table: an arrival is a patient reaching a location, and the encounter is what the rest
 * of the system already knows about. What was missing here is the *day* — who is in the building, in what order, and
 * how long they waited. That is one row per arrival, moved through states, with the timestamps written by the
 * transitions rather than by the browser.
 */

import { withTx } from '../db/tx.mjs';
import { audit, now } from '../db/lib.mjs';
import { HttpError } from './errors.mjs';

const NEXT = {
  waiting: ['called', 'left'],
  called: ['in_consultation', 'left'],
  in_consultation: ['done'],
  done: [],
  left: [],
};

function shape(db, id) {
  return db.prepare(`select c.*, p.mrn, p.given_name || ' ' || p.family_name as patient_name
                     from checkin c join patient p on p.id = c.patient_id where c.id = ?`).get(id) ?? null;
}

/** Queue numbers restart each day and are never reused, so the board reads like the paper one. */
function nextQueueNo(db) {
  const day = now().slice(0, 10).replaceAll('-', '');
  const { n } = db.prepare("select count(*) as n from checkin where substr(arrived_at,1,10) = substr(?,1,10)").get(now());
  return `Q-${day}-${String(n + 1).padStart(3, '0')}`;
}

export const arrive = (db, { encounterId, room = null, actorId }) => withTx(db, () => {
  const enc = db.prepare('select id, patient_id from encounter where id = ?').get(encounterId);
  if (!enc) throw new HttpError(404, 'encounter_not_found', 'No such encounter.');
  const open = db.prepare("select id from checkin where encounter_id = ? and status in ('waiting','called','in_consultation')")
    .get(encounterId);
  if (open) throw new HttpError(409, 'already_checked_in', 'That encounter is already in the queue.');
  const queueNo = nextQueueNo(db);
  const info = db.prepare('insert into checkin (encounter_id, patient_id, queue_no, room, actor_id) values (?, ?, ?, ?, ?)')
    .run(encounterId, enc.patient_id, queueNo, room == null ? null : String(room).trim() || null, actorId);
  const id = Number(info.lastInsertRowid);
  audit(db, { actorId, action: 'checkin.arrive', entity: 'checkin', entityId: id, detail: { encounterId, queueNo } });
  return shape(db, id);
});

export const advance = (db, { checkinId, to, actorId }) => withTx(db, () => {
  const row = db.prepare('select * from checkin where id = ?').get(checkinId);
  if (!row) throw new HttpError(404, 'checkin_not_found', 'No such check-in.');
  if (!NEXT[row.status].includes(to)) {
    throw new HttpError(409, 'bad_transition', `A check-in that is ${row.status} cannot become ${to}.`);
  }
  const stamp = now();
  const column = to === 'called' ? 'called_at' : to === 'in_consultation' ? 'seen_at'
    : (to === 'done' || to === 'left') ? 'closed_at' : null;
  db.prepare(`update checkin set status = ?${column ? `, ${column} = ?` : ''} where id = ?`)
    .run(...(column ? [to, stamp, checkinId] : [to, checkinId]));
  audit(db, { actorId, action: `checkin.${to}`, entity: 'checkin', entityId: checkinId,
    detail: { from: row.status, to } });
  return shape(db, checkinId);
});

export function queue(db, { status = null, limit = 100 } = {}) {
  const where = status ? 'where c.status = ?' : '';
  const params = status ? [status, Math.min(Number(limit) || 100, 300)] : [Math.min(Number(limit) || 100, 300)];
  return db.prepare(`select c.*, p.mrn, p.given_name || ' ' || p.family_name as patient_name
                     from checkin c join patient p on p.id = c.patient_id
                     ${where}
                     order by case c.status when 'waiting' then 0 when 'called' then 1 when 'in_consultation' then 2 else 3 end,
                              c.arrived_at
                     limit ?`).all(...params);
}

/** How long people actually waited today: the number the front desk is judged on. */
export function waitingTimes(db, { day = null } = {}) {
  const target = day ?? now().slice(0, 10);
  const rows = db.prepare(`select id, queue_no, arrived_at, called_at, seen_at, closed_at, status from checkin
                           where substr(arrived_at,1,10) = ? order by arrived_at`).all(target);
  const minutes = (a, b) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 60000) : null);
  return rows.map((r) => ({
    ...r,
    waitMinutes: minutes(r.arrived_at, r.called_at ?? r.seen_at),
    consultationMinutes: minutes(r.seen_at, r.closed_at),
  }));
}

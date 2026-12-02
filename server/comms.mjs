/**
 * Internal communications — thread-scoped messages between staff.
 *
 * Authorisation is membership: every read and every write resolves the caller's participant row first,
 * so a thread id guessed from a screen is useless to a non-participant. Read state is a high-water mark
 * per participant, which makes "unread" a comparison rather than a table of per-recipient rows.
 */

import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';

const clean = (v) => (typeof v === 'string' ? v.trim() : v);

function participant(db, threadId, userId) {
  return db.prepare('select * from thread_participant where thread_id = ? and user_id = ?')
    .get(Number(threadId), Number(userId));
}

function assertMember(db, threadId, userId) {
  const p = participant(db, threadId, userId);
  if (!p) throw new HttpError(403, 'not_a_participant', 'you are not on this thread');
  return p;
}

export function createThread(db, { subject, kind = 'direct', participantIds = [], body = null, actorId = null }) {
  const title = clean(subject);
  if (!title) throw new HttpError(400, 'subject_required', 'a thread needs a subject');
  if (title.length > 160) throw new HttpError(400, 'subject_too_long', 'subjects are limited to 160 characters');
  const k = clean(kind) || 'direct';
  if (!['direct', 'group', 'broadcast'].includes(k)) throw new HttpError(400, 'invalid_kind', 'unknown thread kind');

  const ids = [...new Set([...(participantIds ?? []).map(Number).filter(Boolean), Number(actorId)])];
  if (k === 'direct' && ids.length !== 2) {
    throw new HttpError(400, 'direct_needs_two', 'a direct thread has exactly two participants');
  }
  for (const id of ids) {
    if (!db.prepare('select 1 as x from app_user where id = ?').get(id)) {
      throw new HttpError(400, 'unknown_participant', 'no such user: ' + id);
    }
  }

  return withTx(db, () => {
    const info = db.prepare('insert into thread (subject, kind, created_by) values (?,?,?)')
      .run(title, k, actorId ?? null);
    const id = Number(info.lastInsertRowid);
    const addStmt = db.prepare('insert into thread_participant (thread_id, user_id) values (?,?)');
    for (const uid of ids) addStmt.run(id, uid);
    if (body && clean(body)) {
      const msg = db.prepare('insert into message (thread_id, author_id, body) values (?,?,?)')
        .run(id, actorId ?? null, clean(body));
      // the author has by definition read the message they just wrote — otherwise their own thread
      // opens with an unread badge on the first line
      db.prepare('update thread_participant set last_read_id = ? where thread_id = ? and user_id = ?')
        .run(Number(msg.lastInsertRowid), id, Number(actorId));
      db.prepare("update thread set updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?").run(id);
    }
    return getThread(db, { threadId: id, userId: actorId });
  });
}

export function listThreads(db, { userId, unreadOnly = false, limit = 100 }) {
  const rows = db.prepare(`
    select t.*, tp.last_read_id,
           (select count(*) from message m where m.thread_id = t.id and m.id > tp.last_read_id) as unread,
           (select count(*) from message m where m.thread_id = t.id) as messages,
           (select m.body from message m where m.thread_id = t.id order by m.id desc limit 1) as last_body,
           (select u.display_name from message m join app_user u on u.id = m.author_id
             where m.thread_id = t.id order by m.id desc limit 1) as last_author,
           (select group_concat(u.display_name, ', ') from thread_participant tp2
             join app_user u on u.id = tp2.user_id where tp2.thread_id = t.id) as participants
    from thread t
    join thread_participant tp on tp.thread_id = t.id and tp.user_id = ?
    order by coalesce((select max(m.id) from message m where m.thread_id = t.id), 0) desc, t.updated_at desc
    limit ?`).all(Number(userId), Math.min(Number(limit) || 100, 200));
  return unreadOnly ? rows.filter((r) => r.unread > 0) : rows;
}

export function getThread(db, { threadId, userId }) {
  assertMember(db, threadId, userId);
  const thread = db.prepare('select * from thread where id = ?').get(Number(threadId));
  const messages = db.prepare(`select m.*, u.display_name as author_name, u.role as author_role
                               from message m left join app_user u on u.id = m.author_id
                               where m.thread_id = ? order by m.id`).all(Number(threadId));
  const participants = db.prepare(`select tp.user_id, tp.last_read_id, u.display_name, u.role
                                    from thread_participant tp join app_user u on u.id = tp.user_id
                                    where tp.thread_id = ? order by u.display_name`).all(Number(threadId));
  return { ...thread, messages, participants };
}

export function postMessage(db, { threadId, body, actorId = null }) {
  const text = clean(body);
  if (!text) throw new HttpError(400, 'body_required', 'a message needs a body');
  if (text.length > 4000) throw new HttpError(400, 'body_too_long', 'messages are limited to 4000 characters');

  return withTx(db, () => {
    const thread = db.prepare('select * from thread where id = ?').get(Number(threadId));
    if (!thread) throw new HttpError(404, 'thread_not_found', 'no such thread');
    if (thread.closed_at) throw new HttpError(409, 'thread_closed', 'that thread is closed');
    assertMember(db, threadId, actorId);

    const info = db.prepare('insert into message (thread_id, author_id, body) values (?,?,?)')
      .run(Number(threadId), actorId ?? null, text);
    const id = Number(info.lastInsertRowid);
    // the author has by definition read their own message
    db.prepare('update thread_participant set last_read_id = ? where thread_id = ? and user_id = ?')
      .run(id, Number(threadId), Number(actorId));
    db.prepare("update thread set updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?").run(Number(threadId));
    return getThread(db, { threadId, userId: actorId });
  });
}

/**
 * Mark everything up to `upToId` (default: the newest message) as read. A high-water mark only ever
 * moves forward: marking an older message read must not resurrect newer ones as unread.
 */
export function markRead(db, { threadId, userId, upToId = null }) {
  return withTx(db, () => {
    assertMember(db, threadId, userId);
    const newest = db.prepare('select coalesce(max(id), 0) m from message where thread_id = ?').get(Number(threadId)).m;
    const target = upToId ? Math.min(Number(upToId), newest) : newest;
    const row = participant(db, threadId, userId);
    if (target > row.last_read_id) {
      db.prepare('update thread_participant set last_read_id = ? where thread_id = ? and user_id = ?')
        .run(target, Number(threadId), Number(userId));
    }
    return { threadId: Number(threadId), lastReadId: Math.max(target, row.last_read_id) };
  });
}

export function closeThread(db, { threadId, actorId = null }) {
  return withTx(db, () => {
    const thread = db.prepare('select * from thread where id = ?').get(Number(threadId));
    if (!thread) throw new HttpError(404, 'thread_not_found', 'no such thread');
    if (thread.created_by !== Number(actorId)) {
      throw new HttpError(403, 'not_owner', 'only the thread owner can close it');
    }
    if (thread.closed_at) throw new HttpError(409, 'already_closed', 'that thread is already closed');
    db.prepare("update thread set closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?").run(Number(threadId));
    return getThread(db, { threadId, userId: actorId });
  });
}

export function unreadTotal(db, { userId }) {
  return db.prepare(`select coalesce(sum((select count(*) from message m where m.thread_id = t.id and m.id > tp.last_read_id)), 0) n
                     from thread t join thread_participant tp on tp.thread_id = t.id and tp.user_id = ?`)
    .get(Number(userId)).n;
}

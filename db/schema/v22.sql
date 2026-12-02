-- VH schema v22 — internal communications.
--
-- Messaging is thread-scoped and membership is explicit: a message is visible because the reader is a
-- participant in its thread, not because they know the id. Read state is per participant and stored as a
-- high-water mark (the id of the last message seen) so a new message is unread for everyone else without
-- writing a row per recipient per message.

create table if not exists thread (
  id          integer primary key autoincrement,
  subject     text not null,
  kind        text not null default 'direct' check (kind in ('direct', 'group', 'broadcast')),
  created_by  integer references app_user(id),
  created_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  closed_at   text
);
create index if not exists ix_thread_updated on thread(updated_at desc);

create table if not exists thread_participant (
  thread_id    integer not null references thread(id) on delete cascade,
  user_id      integer not null references app_user(id),
  added_at     text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_read_id integer not null default 0,     -- highest message id this participant has seen
  primary key (thread_id, user_id)
);
create index if not exists ix_thread_participant_user on thread_participant(user_id);

create table if not exists message (
  id          integer primary key autoincrement,
  thread_id   integer not null references thread(id) on delete cascade,
  author_id   integer references app_user(id),   -- null means the system wrote it
  body        text not null,
  created_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index if not exists ix_message_thread on message(thread_id, id);

-- a sent message is part of the record: correcting it means sending another, never editing history
create trigger if not exists message_no_update
before update on message
begin
  select raise(abort, 'message is append-only');
end;

create trigger if not exists message_no_delete
before delete on message
begin
  select raise(abort, 'message is append-only');
end;

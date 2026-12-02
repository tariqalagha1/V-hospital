-- VH schema v21 — tasks and events.
--
-- A single work item covers both: a task is something to do by a due time, an event is something that
-- happens over a window (a meeting, a clinic session, a scheduled procedure). Keeping them in one table
-- means a ward's to-do list and its diary are the same query, which is how the original behaved.
--
-- nursing_task stays what it is: a clinical checklist bound to an encounter and owned by nursing. This
-- table is the hospital-wide work list (administrative and clinical) and does not replace it.

create table if not exists work_item (
  id            integer primary key autoincrement,
  kind          text not null default 'task' check (kind in ('task', 'event')),
  title         text not null,
  detail        text,
  priority      text not null default 'normal' check (priority in ('low', 'normal', 'high', 'urgent')),
  status        text not null default 'open' check (status in ('open', 'in_progress', 'done', 'cancelled')),
  due_at        text,                          -- tasks: when it is owed
  starts_at     text,                          -- events: when it begins
  ends_at       text,                          -- events: when it ends
  assignee_id   integer references app_user(id),
  patient_id    integer references patient(id),
  encounter_id  integer references encounter(id),
  created_by    integer references app_user(id),
  created_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at  text,
  completed_by  integer references app_user(id),
  cancel_reason text,
  -- an event needs a window; a task needs a due date. Refusing the half-formed row here means no
  -- reader downstream has to cope with "event with no end".
  check (kind <> 'event' or (starts_at is not null and ends_at is not null and ends_at > starts_at)),
  check (kind <> 'task' or due_at is not null),
  -- a finished item always records who and when, and a cancelled one always records why
  check (status <> 'done' or (completed_at is not null and completed_by is not null)),
  check (status <> 'cancelled' or cancel_reason is not null)
);
create index if not exists ix_work_item_assignee on work_item(assignee_id, status, due_at);
create index if not exists ix_work_item_due on work_item(status, due_at);
create index if not exists ix_work_item_window on work_item(kind, starts_at);

-- append-only history: a task that changes hands or closes must show when and by whom
create table if not exists work_item_event (
  id            integer primary key autoincrement,
  work_item_id  integer not null references work_item(id) on delete cascade,
  at            text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  action        text not null check (action in ('created', 'assigned', 'started', 'completed', 'reopened', 'cancelled', 'edited')),
  actor_id      integer references app_user(id),
  detail        text
);
create index if not exists ix_work_item_event on work_item_event(work_item_id, id);

create trigger if not exists work_item_event_no_update
before update on work_item_event
begin
  select raise(abort, 'work_item_event is append-only');
end;

create trigger if not exists work_item_event_no_delete
before delete on work_item_event
begin
  select raise(abort, 'work_item_event is append-only');
end;

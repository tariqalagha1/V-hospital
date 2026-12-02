-- VH schema v17 — nursing: fluid balance and nursing tasks.
--
-- Vitals already live in `observation` (code/label/value/unit/taken_at), so nursing does NOT create a
-- parallel vitals table; the early-warning score is derived from those rows. What is genuinely missing
-- is fluid balance and the nursing task list.

create table if not exists fluid_balance (
  id           integer primary key autoincrement,
  encounter_id integer not null references encounter(id),
  kind         text not null check (kind in ('intake', 'output')),
  route        text check (route in ('oral', 'iv', 'ng', 'urine', 'drain', 'vomit', 'stool', 'other')),
  amount_ml    integer not null check (amount_ml > 0),
  note         text,
  at           text not null,
  recorded_by  integer references app_user(id)
);

create index if not exists ix_fluid_encounter on fluid_balance(encounter_id, at);

create table if not exists nursing_task (
  id           integer primary key autoincrement,
  encounter_id integer not null references encounter(id),
  kind         text not null check (kind in ('observation', 'medication', 'turn', 'fluid', 'hygiene',
                                             'sample', 'mobility', 'other')),
  description  text not null,
  due_at       text,
  status       text not null default 'pending' check (status in ('pending', 'done', 'cancelled')),
  completed_at text,
  assigned_to  integer references app_user(id),
  created_by   integer references app_user(id),
  created_at   text not null,
  version      integer not null default 1,
  check ((status = 'done') = (completed_at is not null))
);

create index if not exists ix_nursing_task on nursing_task(encounter_id, status, due_at);

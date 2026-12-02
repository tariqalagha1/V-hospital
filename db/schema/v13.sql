-- VH schema v13 — scheduling: resources, opening hours, appointments.
--
-- Rules that hold for everything below:
--   * a slot belongs to a resource at an exact start time; two booked appointments cannot share one,
--     and that is enforced by a partial unique index, not by a check in JavaScript
--   * a clinician cannot be in two places at once either — same construction, different index
--   * appointments are never deleted: cancelling writes a status and an append-only event row
--   * times are stored as ISO-8601 UTC strings, so string comparison is chronological comparison

create table if not exists resource (
  id          integer primary key autoincrement,
  kind        text not null check (kind in ('room', 'chair', 'bed', 'bay', 'equipment')),
  name        text not null unique,
  location_id integer references location(id),
  active      integer not null default 1 check (active in (0, 1)),
  created_at  text not null
);

create table if not exists work_hour (
  id          integer primary key autoincrement,
  resource_id integer not null references resource(id) on delete cascade,
  weekday     integer not null check (weekday between 0 and 6),   -- 0 = Sunday
  start_min   integer not null check (start_min between 0 and 1439),
  end_min     integer not null check (end_min between 1 and 1440),
  unique (resource_id, weekday, start_min),
  check (end_min > start_min)
);

create table if not exists holiday (
  day  text primary key,          -- YYYY-MM-DD, clinic closed
  name text not null
);

create table if not exists appointment (
  id           integer primary key autoincrement,
  patient_id   integer not null references patient(id),
  clinician_id integer references app_user(id),
  resource_id  integer not null references resource(id),
  starts_at    text not null,                       -- ISO-8601 UTC, on the 30-minute grid
  ends_at      text not null,
  status       text not null default 'booked'
               check (status in ('booked', 'cancelled', 'completed', 'no_show')),
  reason       text,
  version      integer not null default 1,
  created_at   text not null,
  created_by   integer references app_user(id),
  updated_at   text not null,
  check (ends_at > starts_at)
);

-- one booked appointment per resource slot, and one per clinician slot
create unique index if not exists ux_appointment_resource_slot
  on appointment(resource_id, starts_at) where status = 'booked';
create unique index if not exists ux_appointment_clinician_slot
  on appointment(clinician_id, starts_at) where status = 'booked' and clinician_id is not null;

create index if not exists ix_appointment_day on appointment(starts_at, status);
create index if not exists ix_appointment_patient on appointment(patient_id, starts_at);

create table if not exists appointment_event (
  id             integer primary key autoincrement,
  appointment_id integer not null references appointment(id),
  kind           text not null check (kind in ('booked', 'rescheduled', 'cancelled', 'completed', 'no_show')),
  from_starts_at text,
  to_starts_at   text,
  note           text,
  at             text not null,
  actor_id       integer references app_user(id)
);

create index if not exists ix_appointment_event on appointment_event(appointment_id, id);

-- the event stream is a history, so it cannot be rewritten
create trigger if not exists appointment_event_no_update
before update on appointment_event
begin
  select raise(abort, 'appointment_event is append-only');
end;

create trigger if not exists appointment_event_no_delete
before delete on appointment_event
begin
  select raise(abort, 'appointment_event is append-only');
end;

-- VH schema v16 — wards, beds and admissions.
-- A patient cannot be admitted twice at once and a bed cannot hold two patients: both are partial
-- unique indexes, so a racing admit fails in SQL rather than in a JavaScript precheck.

create table if not exists ward (
  id integer primary key autoincrement,
  name text not null unique,
  specialty text,
  floor text,
  active integer not null default 1 check (active in (0, 1)),
  created_at text not null
);

create table if not exists bed (
  id integer primary key autoincrement,
  ward_id integer not null references ward(id) on delete cascade,
  label text not null,
  kind text not null default 'standard' check (kind in ('standard', 'monitored', 'isolation', 'paediatric')),
  active integer not null default 1 check (active in (0, 1)),
  created_at text not null,
  unique (ward_id, label)
);

create table if not exists admission (
  id integer primary key autoincrement,
  patient_id integer not null references patient(id),
  bed_id integer not null references bed(id),
  encounter_id integer references encounter(id),
  attending_id integer references app_user(id),
  reason text,
  status text not null default 'admitted' check (status in ('admitted', 'discharged')),
  admitted_at text not null,
  discharged_at text,
  created_by integer references app_user(id),
  version integer not null default 1,
  check ((status = 'discharged') = (discharged_at is not null))
);

create unique index if not exists ux_admission_patient_open
  on admission(patient_id) where status = 'admitted';
create unique index if not exists ux_admission_bed_open
  on admission(bed_id) where status = 'admitted';

create index if not exists ix_admission_bed on admission(bed_id, status);

create table if not exists admission_event (
  id integer primary key autoincrement,
  admission_id integer not null references admission(id),
  kind text not null,
  note text,
  at text not null,
  actor_id integer references app_user(id)
);

create trigger if not exists admission_event_no_update
before update on admission_event
begin select raise(abort, 'admission_event is append-only'); end;

create trigger if not exists admission_event_no_delete
before delete on admission_event
begin select raise(abort, 'admission_event is append-only'); end;

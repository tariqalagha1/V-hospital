-- VH schema v14 — appointment intervals, not appointment starts.
--
-- v13 enforced one booked appointment per (resource, start) and per (clinician, start) with partial
-- unique indexes. That is not interval protection: a 60-minute appointment at 09:00 and a 30-minute
-- appointment at 09:30 share no start time, so both would be accepted and the room would be
-- double-booked.
--
-- SQLite has no exclusion constraint, so the guard is a BEFORE INSERT/UPDATE trigger that aborts when
-- an existing booked interval overlaps the new one. Writers in SQLite are serialised, so a racing
-- writer waits for the lock and then evaluates the trigger against the committed row — this is
-- concurrency-safe in a way that a read-then-insert in JavaScript is not.

alter table appointment add column duration_min integer not null default 30
  check (duration_min between 5 and 480 and duration_min % 5 = 0);

/* ---------------------------------------------------------------- resource intervals */

create trigger if not exists appointment_resource_overlap_insert
before insert on appointment
when new.status = 'booked'
begin
  select raise(abort, 'slot_conflict_resource')
  where exists (
    select 1 from appointment a
    where a.resource_id = new.resource_id
      and a.status = 'booked'
      and a.starts_at < new.ends_at
      and a.ends_at > new.starts_at
  );
end;

create trigger if not exists appointment_resource_overlap_update
before update on appointment
when new.status = 'booked'
begin
  select raise(abort, 'slot_conflict_resource')
  where exists (
    select 1 from appointment a
    where a.resource_id = new.resource_id
      and a.status = 'booked'
      and a.id <> new.id
      and a.starts_at < new.ends_at
      and a.ends_at > new.starts_at
  );
end;

/* ---------------------------------------------------------------- clinician intervals */

create trigger if not exists appointment_clinician_overlap_insert
before insert on appointment
when new.status = 'booked' and new.clinician_id is not null
begin
  select raise(abort, 'slot_conflict_clinician')
  where exists (
    select 1 from appointment a
    where a.clinician_id = new.clinician_id
      and a.status = 'booked'
      and a.starts_at < new.ends_at
      and a.ends_at > new.starts_at
  );
end;

create trigger if not exists appointment_clinician_overlap_update
before update on appointment
when new.status = 'booked' and new.clinician_id is not null
begin
  select raise(abort, 'slot_conflict_clinician')
  where exists (
    select 1 from appointment a
    where a.clinician_id = new.clinician_id
      and a.status = 'booked'
      and a.id <> new.id
      and a.starts_at < new.ends_at
      and a.ends_at > new.starts_at
  );
end;

-- the half-open interval rule is what makes adjacent appointments legal:
--   09:00-09:30 and 09:30-10:00 do not overlap because a.starts_at < new.ends_at is strict.

-- VH schema v24 — dispensing quantity and partial dispensing.
--
-- v7 modelled a prescription as dose/route/frequency but never as a number of units, so the pharmacy had
-- no way to dispense part of an order or to prove it had dispensed all of it. This rebuild adds the two
-- columns that make partial dispensing meaningful and widens the status vocabulary to say so.
--
-- SQLite cannot alter a CHECK constraint, so the table is rebuilt: create, copy, drop, rename, in one
-- transaction supplied by the migrator. Existing rows keep their status and their dispensed total.

create table prescription_v24 (
  id              integer primary key,
  encounter_id    integer not null references encounter(id),
  patient_id      integer not null references patient(id),
  drug_code       text not null references drug_catalogue(code),
  dose            text not null,
  route           text not null,
  frequency       text not null,
  duration_days   integer,
  quantity_units  integer check (quantity_units is null or quantity_units > 0),  -- prescribed units
  dispensed_units integer not null default 0 check (dispensed_units >= 0),
  status          text not null default 'active'
                    check (status in ('active','partially_dispensed','dispensed','cancelled','completed')),
  prescribed_by   integer not null references app_user(id),
  created_at      text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  cancelled_by    integer references app_user(id),
  cancel_reason   text,
  deleted_at      text,
  -- never dispense more than was prescribed, and never claim "dispensed" while units remain
  check (quantity_units is null or dispensed_units <= quantity_units),
  check (status <> 'dispensed' or quantity_units is null or dispensed_units = quantity_units)
);

insert into prescription_v24 (id, encounter_id, patient_id, drug_code, dose, route, frequency, duration_days,
                              quantity_units, dispensed_units, status, prescribed_by, created_at,
                              cancelled_by, cancel_reason, deleted_at)
select id, encounter_id, patient_id, drug_code, dose, route, frequency, duration_days,
       null,
       case when status = 'dispensed' then coalesce((select sum(d.units) from prescription_dispense d
                                                     where d.prescription_id = prescription.id), 0) else 0 end,
       status, prescribed_by, created_at, cancelled_by, cancel_reason, deleted_at
  from prescription;

drop table prescription;
alter table prescription_v24 rename to prescription;
create index if not exists ix_prescription_encounter on prescription(encounter_id, id);
create index if not exists ix_prescription_patient on prescription(patient_id, status);


-- VH schema v7 — pharmacy: drug catalogue, prescriptions, dispensing, interactions.
--
-- A prescription is an order to give a drug; a dispense is evidence it was given. They are
-- separate rows so "prescribed but never dispensed" is visible, and a dispense can never be
-- edited away (append-only, like results).

create table drug_catalogue (
  code            text primary key,
  name            text not null,
  drug_class      text,
  form            text,
  strength        text,
  route           text,
  default_dose    text,
  default_freq    text,
  is_controlled   integer not null default 0 check (is_controlled in (0,1)),
  is_active       integer not null default 1 check (is_active in (0,1)),
  created_at      text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index ix_drug_name on drug_catalogue(name);

-- Pairwise interaction table. Stored once per unordered pair (drug_a < drug_b enforced by CHECK)
-- so a lookup does not depend on which drug was prescribed first.
create table drug_interaction (
  drug_a    text not null references drug_catalogue(code),
  drug_b    text not null references drug_catalogue(code),
  severity  text not null check (severity in ('minor','moderate','major')),
  effect    text not null,
  primary key (drug_a, drug_b),
  check (drug_a < drug_b)
);

create table prescription (
  id            integer primary key,
  encounter_id  integer not null references encounter(id),
  patient_id    integer not null references patient(id),
  drug_code     text not null references drug_catalogue(code),
  dose          text not null,
  route         text not null,
  frequency     text not null,
  duration_days integer,
  status        text not null default 'active' check (status in ('active','dispensed','cancelled','completed')),
  prescribed_by integer not null references app_user(id),
  created_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  cancelled_by  integer references app_user(id),
  cancel_reason text,
  deleted_at    text
);
create index ix_prescription_encounter on prescription(encounter_id, id);
create index ix_prescription_patient on prescription(patient_id, status);

create table prescription_dispense (
  id              integer primary key,
  prescription_id integer not null references prescription(id),
  quantity        text,
  dispensed_by    integer not null references app_user(id),
  dispensed_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  note            text
);
create index ix_dispense_prescription on prescription_dispense(prescription_id);

create trigger prescription_dispense_no_update
before update on prescription_dispense
begin
  select raise(abort, 'dispense records are append-only; record a correction as a new note');
end;

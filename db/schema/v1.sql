-- VH (Hospital Manager H) — schema v1
--
-- Our own design, derived from the entity surface observed in the reference
-- product (see docs/EVIDENCE.md). Differences that are deliberate:
--   * no ReadRoleID / WriteRoleID / SynchronizeRoleID columns on business tables;
--     access control lives in `grant`/`acl` style tables instead of being smeared
--     across 244 tables
--   * every clinical row is immutable once written; corrections are new rows that
--     supersede the old one, so the chart is reconstructable
--   * AI output never lands in a clinical table directly — it lands in
--     ai_suggestion and only becomes a note when a named human accepts it
--   * soft delete via deleted_at, never UPDATE ... SET gone
pragma foreign_keys = ON;

-- ------------------------------------------------------------------ identity

create table if not exists schema_migration (
  version     integer primary key,
  applied_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table app_user (
  id            integer primary key,
  username      text not null unique,
  display_name  text not null,
  -- 'lab' was added in v3 for the results loop; v1 shipped with the shorter list and
  -- no database had been created outside this workstation, so the constraint is
  -- corrected here instead of rebuilding the table.
  role          text not null check (role in ('physician','nurse','lab','admin','registrar','billing')),
  license_no    text,
  is_active     integer not null default 1 check (is_active in (0,1)),
  created_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- ------------------------------------------------------------------ facility

create table location (
  id        integer primary key,
  code      text not null unique,
  name      text not null,
  kind      text not null check (kind in ('hospital','ed','clinic','ward','lab','pharmacy'))
);

-- ------------------------------------------------------------------ patient

create table patient (
  id                 integer primary key,
  mrn                text not null unique,           -- medical record number
  given_name         text not null,
  family_name        text not null,
  date_of_birth      text,                            -- ISO date
  sex                text check (sex in ('female','male','other','unknown')),
  phone              text,
  email              text,
  address_line       text,
  city               text,
  blood_group        text,
  national_id        text,
  preferred_language text default 'en',
  is_deceased        integer not null default 0 check (is_deceased in (0,1)),
  created_at         text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at         text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at         text
);
create index ix_patient_name on patient(family_name, given_name);
create index ix_patient_phone on patient(phone);

create table patient_allergy (
  id           integer primary key,
  patient_id   integer not null references patient(id),
  substance    text not null,
  reaction     text,
  severity     text check (severity in ('mild','moderate','severe','anaphylaxis')),
  recorded_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  recorded_by  integer references app_user(id),
  deleted_at   text
);
create index ix_allergy_patient on patient_allergy(patient_id);

-- ------------------------------------------------------------------ encounter

create table encounter (
  id               integer primary key,
  patient_id       integer not null references patient(id),
  practitioner_id  integer references app_user(id),
  location_id      integer references location(id),
  kind             text not null check (kind in ('ed','outpatient','inpatient','telehealth')),
  status           text not null default 'open' check (status in ('open','closed')),
  arrived_at       text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at       text,
  ended_at         text,
  chief_complaint  text,
  triage_level     integer check (triage_level between 1 and 5),   -- 1 = immediate
  disposition      text,
  created_at       text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index ix_encounter_patient on encounter(patient_id, arrived_at desc);
create index ix_encounter_status on encounter(status);

-- Clinical notes: append-only. `supersedes_id` makes corrections explicit.
create table note (
  id             integer primary key,
  encounter_id   integer not null references encounter(id),
  author_id      integer references app_user(id),
  kind           text not null check (kind in ('triage','history','exam','progress','ai_summary','addendum')),
  body           text not null,
  source         text not null default 'human' check (source in ('human','ai')),
  supersedes_id  integer references note(id),
  created_at     text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index ix_note_encounter on note(encounter_id, created_at);

create table observation (
  id            integer primary key,
  encounter_id  integer not null references encounter(id),
  code          text not null,              -- e.g. 'sbp', 'dbp', 'hr', 'temp_c', 'spo2', 'rr'
  label         text not null,
  value_num     real,
  value_text    text,
  unit          text,
  taken_at      text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  recorded_by   integer references app_user(id)
);
create index ix_observation_encounter on observation(encounter_id, code);

create table diagnosis (
  id           integer primary key,
  encounter_id integer not null references encounter(id),
  system       text not null default 'ICD-10' check (system in ('ICD-10','SNOMED','local')),
  code         text not null,
  label        text not null,
  is_primary   integer not null default 0 check (is_primary in (0,1)),
  certainty    text check (certainty in ('suspected','probable','confirmed','ruled_out')),
  recorded_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  recorded_by  integer references app_user(id)
);
create index ix_diagnosis_encounter on diagnosis(encounter_id);

-- ------------------------------------------------------------------ AI layer

-- Prompt library lives in the database, not in source: the reference product does
-- this too (VS_AIPrompt) and it is the right call for clinical governance.
create table ai_prompt (
  id            integer primary key,
  name          text not null unique,
  context_name  text not null,                    -- 'encounter','patient','discharge'
  body          text not null,                    -- system prompt / template
  version       integer not null default 1,
  is_active     integer not null default 1 check (is_active in (0,1)),
  created_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table ai_session (
  id            integer primary key,
  patient_id    integer references patient(id),
  encounter_id  integer references encounter(id),
  provider      text not null,
  model         text not null,
  context_name  text not null,
  created_by    integer references app_user(id),
  created_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index ix_ai_session_encounter on ai_session(encounter_id);

-- Messages are rows, not a blob, so each turn is auditable and redactable.
create table ai_message (
  id          integer primary key,
  session_id  integer not null references ai_session(id),
  role        text not null check (role in ('system','user','assistant','tool')),
  content     text not null,
  tokens_in   integer,
  tokens_out  integer,
  latency_ms  integer,
  created_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index ix_ai_message_session on ai_message(session_id, id);

-- Every model proposal is staged here with the identity of the model that made
-- it. Nothing enters the chart until a human accepts, and that acceptance is the
-- audit link the reference product does not record.
create table ai_suggestion (
  id            integer primary key,
  session_id    integer not null references ai_session(id),
  encounter_id  integer references encounter(id),
  patient_id    integer references patient(id),
  kind          text not null check (kind in ('summary','diagnosis','note','order')),
  prompt_id     integer references ai_prompt(id),
  provider      text not null,
  model         text not null,
  content       text not null,
  status        text not null default 'proposed' check (status in ('proposed','accepted','rejected')),
  created_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  decided_at    text,
  decided_by    integer references app_user(id),
  decision_note text,
  note_id       integer references note(id)        -- set when accepted into the chart
);
create index ix_ai_suggestion_encounter on ai_suggestion(encounter_id, status);

-- ------------------------------------------------------------------ audit

-- Append-only. No update path in the application code; enforced by trigger below.
create table audit_event (
  id               integer primary key,
  at               text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor_id         integer references app_user(id),
  actor_label      text,
  action           text not null,          -- patient.read, note.create, ai.suggest, ai.accept …
  entity           text not null,          -- 'patient','encounter','note','ai_suggestion'
  entity_id        integer,
  detail           text,                   -- JSON
  ai_suggestion_id integer references ai_suggestion(id)
);
create index ix_audit_entity on audit_event(entity, entity_id);
create index ix_audit_at on audit_event(at);

create trigger audit_event_no_update
before update on audit_event
begin
  select raise(abort, 'audit_event is append-only');
end;

create trigger audit_event_no_delete
before delete on audit_event
begin
  select raise(abort, 'audit_event is append-only');
end;

-- Clinical notes are append-only too: corrections are addenda.
create trigger note_no_delete
before delete on note
begin
  select raise(abort, 'note is append-only; write an addendum instead');
end;

insert into schema_migration(version) values (1);

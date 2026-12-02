-- VH schema v6 — clinical catalogues and patient documents.
--
-- The catalogues are mechanism, not content: the reference product ships a 10.8 MB ICD-10
-- compilation and 169 lab tests, which are its licensed data and are NOT copied here. VH ships a
-- small hand-authored starter set and an importer for an operator-supplied file.

create table diagnosis_catalogue (
  code        text primary key,                  -- ICD-10 code, e.g. 'R07.9'
  system      text not null default 'ICD-10' check (system in ('ICD-10','SNOMED','local')),
  label       text not null,
  chapter     text,
  is_active   integer not null default 1 check (is_active in (0,1)),
  created_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index ix_dx_catalogue_label on diagnosis_catalogue(label);

create table test_catalogue (
  code           text primary key,               -- LOINC or local code
  label          text not null,
  unit           text,
  ref_low        real,
  ref_high       real,
  ref_text       text,
  specimen       text,
  kind           text not null default 'lab' check (kind in ('lab','imaging','procedure')),
  turnaround_hrs integer,
  is_active      integer not null default 1 check (is_active in (0,1)),
  created_at     text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index ix_test_catalogue_label on test_catalogue(label);

-- Documents: metadata in SQLite, bytes on disk content-addressed by SHA-256.
-- The filename is a hash, never patient data, so a stray directory listing leaks nothing.
create table patient_document (
  id           integer primary key,
  patient_id   integer not null references patient(id),
  encounter_id integer references encounter(id),
  title        text not null,
  kind         text not null check (kind in ('referral','consent','imaging','lab_report','discharge','other')),
  mime         text not null,
  bytes        integer not null,
  sha256       text not null,
  stored_name  text not null,
  uploaded_by  integer references app_user(id),
  created_at   text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at   text
);
create index ix_document_patient on patient_document(patient_id, created_at desc);
create unique index ux_document_hash on patient_document(sha256, patient_id) where deleted_at is null;

create trigger patient_document_no_delete
before delete on patient_document
begin
  select raise(abort, 'patient_document rows are retained; soft-delete instead');
end;

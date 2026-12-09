-- v41 — the clinical record: problem list, consultations with locking, imaging study metadata.
--
-- Reference evidence: the chart is reached through Medical_PatientChart_Access and has no problem-list permission of
-- its own — problems are a panel of the chart, which is how they are treated here. Consultations carry
-- Create/Edit/Delete **and UnlockConsultation** (`Medical_MedicalRecords_UnlockConsultation`), so a consultation is
-- locked once finished and reopening it is a privileged act. Imaging carries Access/Create/Edit/Delete and
-- Edit_CompletedImaging/Edit_Requests; the reference stores image data separately, and this system records the study
-- metadata and the report but deliberately holds no pixel data.

create table if not exists patient_problem (
  id integer primary key autoincrement,
  patient_id integer not null references patient(id),
  encounter_id integer references encounter(id),
  code text,
  description text not null,
  onset_on text,
  status text not null default 'active' check (status in ('active', 'resolved')),
  resolved_on text,
  resolved_by integer references app_user(id),
  note text,
  actor_id integer not null references app_user(id),
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
create index if not exists patient_problem_patient on patient_problem (patient_id, status);

create table if not exists consultation (
  id integer primary key autoincrement,
  encounter_id integer not null references encounter(id),
  clinician_id integer not null references app_user(id),
  started_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  closed_at text,
  summary text,
  plan text,
  locked integer not null default 0 check (locked in (0, 1)),
  locked_at text,
  locked_by integer references app_user(id),
  unlocked_at text,
  unlocked_by integer references app_user(id),
  unlock_reason text
);
create index if not exists consultation_encounter on consultation (encounter_id, started_at);

-- Imaging: the study as the modality and the report describe it. No pixel data is stored.
create table if not exists imaging_study (
  id integer primary key autoincrement,
  order_id integer not null references clinical_order(id),
  modality text not null,
  body_site text,
  study_instance_uid text,
  series_count integer,
  instance_count integer,
  viewer_url text,
  status text not null default 'scheduled' check (status in ('scheduled', 'acquired', 'reported', 'cancelled')),
  acquired_at text,
  created_by integer not null references app_user(id),
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
create index if not exists imaging_study_order on imaging_study (order_id);

-- Documents are filed in folders and superseded rather than overwritten, which is what the reference's document
-- management implies (it edits completed laboratory documents, not the uploads themselves).
alter table patient_document add column folder text;
alter table patient_document add column version integer not null default 1;
alter table patient_document add column supersedes_id integer references patient_document(id);

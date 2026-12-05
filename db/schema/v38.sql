-- v38 — Medical A: nursing notes and handover, pharmacist verification, the controlled-drug register,
-- and tariffs for encounter billing.
--
-- Reference evidence: VS_Note/VS_NoteFolder (nursing records live as notes, not their own module);
-- VS_DrugPrescription (DAW and NS flags, refills) with no verification column of its own, so the check the
-- reference leaves to workflow is made explicit here; VS_PatientTestSpecimen (SpecimenNo, SpecimenSourceID,
-- Status) with VS_PatientCanceledTestRequest for the cancelled case — a specimen is received or rejected, and a
-- rejection is a recorded event, never an edit; VS_PriceList/VS_PriceListMember/VS_Item.DefaultSalePrice.

-- Templates: the reference files notes into folders; a folder with a skeleton body is what a nurse actually uses.
create table if not exists nursing_note_template (
  code text primary key,
  name text not null,
  body text not null,
  active integer not null default 1
);

insert or ignore into nursing_note_template (code, name, body) values
  ('shift-assessment', 'Shift assessment',
   'General: ' || char(10) || 'Pain: ' || char(10) || 'Mobility: ' || char(10) || 'Skin: ' || char(10) || 'Diet/fluids: ' || char(10) || 'Output: '),
  ('wound-care', 'Wound care',
   'Site: ' || char(10) || 'Size: ' || char(10) || 'Appearance: ' || char(10) || 'Dressing: ' || char(10) || 'Tolerance: '),
  ('handover-summary', 'Handover summary',
   'Situation: ' || char(10) || 'Background: ' || char(10) || 'Assessment: ' || char(10) || 'Recommendation: ');

create table if not exists nursing_note (
  id integer primary key autoincrement,
  encounter_id integer not null references encounter(id),
  patient_id integer not null references patient(id),
  template_code text references nursing_note_template(code),
  shift text not null check (shift in ('day', 'evening', 'night')),
  body text not null,
  author_id integer not null references app_user(id),
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
create index if not exists nursing_note_encounter on nursing_note (encounter_id, created_at);

-- A nursing note is part of the clinical record: written once, corrected by a new note, never rewritten.
create trigger if not exists nursing_note_no_update before update on nursing_note
begin select raise(abort, 'nursing notes are append-only'); end;
create trigger if not exists nursing_note_no_delete before delete on nursing_note
begin select raise(abort, 'nursing notes are append-only'); end;

-- Shift handover: what the outgoing nurse tells the incoming one. Also a record of a moment.
create table if not exists handover (
  id integer primary key autoincrement,
  ward_id integer references ward(id),
  shift text not null check (shift in ('day', 'evening', 'night')),
  summary text not null,
  open_items text,
  author_id integer not null references app_user(id),
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
create trigger if not exists handover_no_update before update on handover
begin select raise(abort, 'handover is append-only'); end;
create trigger if not exists handover_no_delete before delete on handover
begin select raise(abort, 'handover is append-only'); end;

-- Pharmacist verification. The reference records the prescription and leaves the check to workflow; making it a
-- column means a controlled drug cannot leave the pharmacy without a named person having checked it.
alter table prescription add column verified_by integer references app_user(id);
alter table prescription add column verified_at text;
alter table prescription add column verification_note text;

-- The controlled-drug register the reference keeps on paper: every dispensed unit, who dispensed it, the balance
-- struck afterwards, and the witness. Append-only, because a register that can be edited proves nothing.
create table if not exists controlled_drug_register (
  id integer primary key autoincrement,
  prescription_id integer not null references prescription(id),
  drug_code text not null references drug_catalogue(code),
  units integer not null check (units > 0),
  balance_after integer not null,
  witness_id integer references app_user(id),
  note text,
  actor_id integer not null references app_user(id),
  at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
create index if not exists controlled_register_drug on controlled_drug_register (drug_code, at);
create trigger if not exists controlled_register_no_update before update on controlled_drug_register
begin select raise(abort, 'the controlled-drug register is append-only'); end;
create trigger if not exists controlled_register_no_delete before delete on controlled_drug_register
begin select raise(abort, 'the controlled-drug register is append-only'); end;

-- Specimen worklist: the reference's specimen screen is a list filtered by status and source.
create index if not exists specimen_status_idx on specimen (status, collected_at);

-- The reference records where the specimen came from (`SpecimenSourceID`), not just which tube it went into.
alter table specimen add column source text;

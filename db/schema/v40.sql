-- v40 — Medical B: patient materials (the reference's bill of materials issued to a patient) and the
-- treatment-plan code workflow.
--
-- Reference evidence: VS_BillOfMaterials + VS_BillOfMaterialsLine (a final item and its component lines, each with a
-- quantity), VS_PatientTreatment (code, cost, IsBillable/IsInvoiced, BillOfMaterialsID) — materials reach a patient as
-- issued components that are billed against a tariff; VS_TreatmentPlanTemplate + VS_TreatmentPlanTemplateEntry (name,
-- description, DaysAfterPlanStart, StartTime) and VS_ProcedureCode (code + description) — a plan is a timetable of
-- coded steps, and the workflow is completing or dismissing each step.

create table if not exists bill_of_materials (
  code text primary key,
  name text not null,
  final_item_code text references drug_catalogue(code),
  note text,
  active integer not null default 1
);

create table if not exists bom_line (
  id integer primary key autoincrement,
  bom_code text not null references bill_of_materials(code),
  item_code text not null references drug_catalogue(code),
  qty integer not null check (qty > 0),
  unique (bom_code, item_code)
);

-- What was handed to the patient, from stock, with the cost it carried and whether it has been returned.
create table if not exists patient_material (
  id integer primary key autoincrement,
  encounter_id integer not null references encounter(id),
  bom_code text references bill_of_materials(code),
  item_code text not null references drug_catalogue(code),
  qty integer not null check (qty > 0),
  unit_cost_cents integer not null check (unit_cost_cents >= 0),
  charged_cents integer not null default 0 check (charged_cents >= 0),
  status text not null default 'issued' check (status in ('issued', 'returned')),
  return_reason text,
  actor_id integer not null references app_user(id),
  at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  returned_at text
);
create index if not exists patient_material_encounter on patient_material (encounter_id, at);

create table if not exists treatment_plan_template (
  code text primary key,
  name text not null,
  note text,
  active integer not null default 1
);

-- A step is a code with a day offset from the plan start: that is the reference's DaysAfterPlanStart + StartTime.
create table if not exists treatment_plan_entry (
  id integer primary key autoincrement,
  template_code text not null references treatment_plan_template(code),
  code text not null,
  name text not null,
  days_after_start integer not null default 0 check (days_after_start >= 0),
  start_time text
);

create table if not exists patient_treatment_plan (
  id integer primary key autoincrement,
  encounter_id integer not null references encounter(id),
  template_code text not null references treatment_plan_template(code),
  status text not null default 'active' check (status in ('active', 'completed', 'dismissed')),
  created_by integer not null references app_user(id),
  started_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  closed_at text,
  closed_by integer references app_user(id)
);
create index if not exists patient_plan_encounter on patient_treatment_plan (encounter_id, started_at);

create table if not exists patient_treatment_entry (
  id integer primary key autoincrement,
  plan_id integer not null references patient_treatment_plan(id),
  code text not null,
  name text not null,
  due_on text not null,
  status text not null default 'pending' check (status in ('pending', 'done', 'dismissed')),
  completed_at text,
  completed_by integer references app_user(id),
  note text
);
create index if not exists patient_plan_entry_plan on patient_treatment_entry (plan_id, due_on);

-- Which lots paid for an issued material: a return has to put the units back where they came from.
create table if not exists patient_material_batch (
  id integer primary key autoincrement,
  material_id integer not null references patient_material(id),
  batch_id integer not null references stock_batch(id),
  qty integer not null check (qty > 0)
);

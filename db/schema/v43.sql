-- v43 — inpatient billing, non-billable drugs, and the administration module.

-- HM7-16: a drug may be supplied without being charged (ward stock, samples). The reference expresses this as
-- Medical_NotBillableDrugs_* alongside billable drugs; here it is a property of the catalogue entry so a
-- prescription of a non-billable drug still moves stock and, when controlled, the register — but never money.
alter table drug_catalogue add column billable integer not null default 1 check (billable in (0, 1));

-- HM7-17: the reference bed carries AdmissionDayItemID, the item billed for each day of stay. The tariff is named
-- by price code so a bed can be repriced without touching historical charges (each charge keeps its unit price).
alter table bed add column admission_day_code text references price_item(code);

alter table admission add column admission_order text;
alter table admission add column treatment_text text;

-- One charge row per admission, written on discharge: the guard that a bed-day charge is posted exactly once is
-- the unique admission_id, not a flag on the admission.
create table admission_charge (
  id integer primary key,
  admission_id integer not null unique references admission(id),
  bed_id integer not null references bed(id),
  code text not null,
  days integer not null check (days > 0),
  unit_cents integer not null check (unit_cents >= 0),
  amount_cents integer not null check (amount_cents >= 0),
  invoice_id integer references invoice(id),
  created_at text not null
);

-- HM7-18: the administration module. External medics are the outside clinicians a hospital refers to; report
-- templates are the institution's own documents. Both are registry data, not clinical records.
create table external_medic (
  id integer primary key,
  name text not null,
  organisation text,
  speciality text,
  phone text,
  email text,
  active integer not null default 1 check (active in (0, 1)),
  created_at text not null,
  created_by integer references app_user(id)
);
create unique index external_medic_name on external_medic(name);

-- the reporting module already owns `report_template` (v30, dataset-driven prints); these are the institution's
-- own document templates, so the table is namespaced to avoid overloading that name.
create table admin_report_template (
  id integer primary key,
  code text not null unique,
  title text not null,
  kind text not null check (kind in ('clinical', 'financial', 'operational')),
  body text not null,
  version integer not null default 1,
  active integer not null default 1 check (active in (0, 1)),
  created_at text not null,
  created_by integer references app_user(id)
);

-- A template is superseded, never overwritten: the previous body stays readable as a version row.
create table admin_report_template_version (
  id integer primary key,
  template_id integer not null references admin_report_template(id),
  version integer not null,
  body text not null,
  at text not null,
  actor_id integer references app_user(id),
  unique (template_id, version)
);

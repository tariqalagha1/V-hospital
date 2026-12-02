-- VH schema v28 — explicit medication units, per-dispense batch allocations, and a billing unit.
--
-- Three different quantities had been conflated: the clinical dose ("500 mg"), the quantity dispensed
-- (a count), and what the pharmacy actually holds (tablets, millilitres, vials). A vial of a liquid was
-- dispensable as if it were one tablet. This adds the vocabulary that separates them, and a place to
-- record which lots paid for which dispense — the thing a recall has to be answered from.

alter table drug_catalogue add column dispense_unit text
  check (dispense_unit is null or dispense_unit in
    ('TABLET','CAPSULE','ML','VIAL','AMPOULE','SACHET','TUBE','SUPPOSITORY','DOSE','UNIT'));
alter table drug_catalogue add column inventory_unit text
  check (inventory_unit is null or inventory_unit in
    ('TABLET','CAPSULE','ML','VIAL','AMPOULE','SACHET','TUBE','SUPPOSITORY','DOSE','UNIT','PACK'));
alter table drug_catalogue add column units_per_pack integer
  check (units_per_pack is null or units_per_pack > 0);
alter table drug_catalogue add column billing_unit text;

-- a prescription records the unit it was written in, so a later catalogue edit cannot relabel history
alter table prescription add column dispense_unit text;

-- which lots paid for which dispense: one dispense may draw on several lots (FEFO), and a recall needs
-- to walk from a lot to the patients who received it without reconstructing it from movements
create table if not exists dispense_batch (
  id          integer primary key autoincrement,
  dispense_id integer not null references prescription_dispense(id),
  batch_id    integer references stock_batch(id),
  drug_code   text,
  lot         text,
  expires_on  text,
  qty         integer not null check (qty > 0),
  created_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index if not exists ix_dispense_batch_dispense on dispense_batch(dispense_id);
create index if not exists ix_dispense_batch_lot on dispense_batch(drug_code, lot);

create trigger if not exists dispense_batch_no_update
before update on dispense_batch
begin
  select raise(abort, 'dispense_batch is append-only');
end;

create trigger if not exists dispense_batch_no_delete
before delete on dispense_batch
begin
  select raise(abort, 'dispense_batch is append-only');
end;

-- backfill the unit from the pharmaceutical form, so existing rows become explicit rather than null
update drug_catalogue set dispense_unit = case
    when form is null then 'UNIT'
    when lower(form) like '%tablet%' then 'TABLET'
    when lower(form) like '%capsule%' then 'CAPSULE'
    when lower(form) like '%syrup%' or lower(form) like '%suspension%' or lower(form) like '%solution%'
      or lower(form) like '%oral liquid%' then 'ML'
    when lower(form) like '%vial%' then 'VIAL'
    when lower(form) like '%ampoule%' then 'AMPOULE'
    when lower(form) like '%sachet%' or lower(form) like '%powder%' then 'SACHET'
    when lower(form) like '%cream%' or lower(form) like '%ointment%' or lower(form) like '%gel%' then 'TUBE'
    when lower(form) like '%suppositor%' then 'SUPPOSITORY'
    when lower(form) like '%inject%' then 'AMPOULE'
    else 'UNIT'
  end
 where dispense_unit is null;

update drug_catalogue set inventory_unit = dispense_unit where inventory_unit is null;
update drug_catalogue set units_per_pack = 1 where units_per_pack is null;
update drug_catalogue set billing_unit = dispense_unit where billing_unit is null;

update prescription
   set dispense_unit = (select d.dispense_unit from drug_catalogue d where d.code = prescription.drug_code)
 where dispense_unit is null;

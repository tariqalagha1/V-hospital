-- v49 — how much of an issued material has come back.
--
-- A return used to set status='returned' and reduce the charge, which was fine for a whole-row correction and wrong for a
-- partial one: nothing recorded how many units had already come back, so a second partial return could credit the charge
-- twice. The count lives on the row because the issue is the row's identity.

alter table patient_material add column returned_units integer not null default 0;

-- VH schema v9 — make the diagnosis uniqueness rule enforceable.
--
-- addDiagnosis() checked for a duplicate and then inserted. Under concurrent writers in separate
-- processes both checks can pass before either insert lands, which produced two identical
-- diagnoses on one encounter during the v8 load run. A check without a constraint is a race.
--
-- Rows already duplicated by that race are folded to their earliest occurrence: the pre-v9 code
-- could only create exact duplicates (same encounter, same code), so nothing clinically distinct is
-- lost, and the audit trail still shows both create events.

delete from diagnosis
where id not in (
  select min(id) from diagnosis group by encounter_id, code
);

create unique index if not exists ux_diagnosis_encounter_code
  on diagnosis(encounter_id, code);

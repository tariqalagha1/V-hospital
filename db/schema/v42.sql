-- v42 — a staff permission profile.
--
-- The role column's vocabulary is fixed by a CHECK constraint, and SQLite cannot widen a CHECK without rebuilding a
-- table that a dozen foreign keys point at. Rather than risk that, the *permission profile* is separated from the
-- legacy role label: `staff_profile` names the profile that governs authorisation, and the account keeps its original
-- role value. A pharmacist therefore holds pharmacist permissions — verification and dispensing — without inheriting a
-- physician's prescribing rights, which a wider role CHECK would have allowed in practice.

create table if not exists staff_profile (
  user_id integer primary key references app_user(id),
  profile text not null check (profile in ('physician','nurse','lab','pharmacist','registrar','billing','admin')),
  set_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

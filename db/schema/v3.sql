-- VH schema v3 — password rotation, and the orders → specimen → result loop.
--
-- The orders loop is where role boundaries get sharp: a nurse may collect a specimen,
-- a lab tech may enter and finalise a result, a physician may order and cancel.
-- Results are append-only revisions: an amended result supersedes, never overwrites.

alter table app_user add column must_change_password integer not null default 0;
alter table app_user add column password_changed_at  text;

/* ---------------------------------------------------------------- orders */

create table clinical_order (
  id            integer primary key,
  encounter_id  integer not null references encounter(id),
  ordered_by    integer not null references app_user(id),
  kind          text not null check (kind in ('lab','imaging','medication','procedure')),
  code          text not null,                  -- LOINC / local code
  label         text not null,
  priority      text not null default 'routine' check (priority in ('routine','urgent','stat')),
  status        text not null default 'ordered'
                check (status in ('ordered','collected','in_progress','resulted','cancelled')),
  clinical_note text,
  ordered_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  cancelled_at  text,
  cancelled_by  integer references app_user(id),
  cancel_reason text
);
create index ix_order_encounter on clinical_order(encounter_id, ordered_at desc);
create index ix_order_status on clinical_order(status, priority);

create table specimen (
  id            integer primary key,
  order_id      integer not null references clinical_order(id),
  accession     text not null unique,
  container     text,                            -- 'EDTA', 'serum', 'urine' …
  collected_by  integer not null references app_user(id),
  collected_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  status        text not null default 'collected' check (status in ('collected','received','rejected')),
  reject_reason text
);
create index ix_specimen_order on specimen(order_id);

create table result (
  id            integer primary key,
  order_id      integer not null references clinical_order(id),
  reported_by   integer not null references app_user(id),
  reported_at   text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  value_num     real,
  value_text    text,
  unit          text,
  ref_range     text,
  flag          text check (flag in ('normal','low','high','critical')),
  comment       text,
  status        text not null default 'draft' check (status in ('draft','final','amended')),
  supersedes_id integer references result(id)
);
create index ix_result_order on result(order_id, reported_at desc);

-- A result revision is never deleted; amendments point at what they replace.
create trigger result_no_delete
before delete on result
begin
  select raise(abort, 'result rows are append-only; amend with a superseding row');
end;

-- Cancelling an order is a decision, not a state edit: record who and why.
create trigger order_cancel_requires_actor
before update of status on clinical_order
when new.status = 'cancelled' and (new.cancelled_by is null or new.cancel_reason is null)
begin
  select raise(abort, 'cancelling an order requires cancelled_by and cancel_reason');
end;

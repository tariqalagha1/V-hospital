-- VH schema v8 — billing: invoices, lines, payments.
--
-- Money is INTEGER CENTS everywhere. Floats lose pennies and "the totals do not add up" is the
-- one bug a finance department never forgives.
--
-- Concurrency contract (this is what the stress suite attacks):
--   * invoice.version is optimistic concurrency. Every mutating call carries the version it read
--     and the UPDATE is guarded by `where id = ? and version = ?`; 0 rows changed = 409 stale.
--   * invoice_sequence is bumped with a single upsert…returning, so numbering survives parallel
--     writers in several processes without a duplicate or a gap-filling read-modify-write.
--   * payments are guarded by `paid_cents + ? <= total_cents` in the WHERE clause, so two
--     simultaneous payments can never jointly overpay an invoice.

create table invoice (
  id          integer primary key,
  number      text not null unique,
  patient_id  integer not null references patient(id),
  encounter_id integer references encounter(id),
  status      text not null default 'open' check (status in ('open','paid','void')),
  currency    text not null default 'USD',
  total_cents integer not null default 0 check (total_cents >= 0),
  paid_cents  integer not null default 0 check (paid_cents >= 0),
  version     integer not null default 1,
  created_by  integer not null references app_user(id),
  created_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  voided_by   integer references app_user(id),
  void_reason text,
  check (paid_cents <= total_cents)
);
create index ix_invoice_patient on invoice(patient_id, id desc);
create index ix_invoice_encounter on invoice(encounter_id);

create table invoice_sequence (
  day text primary key,
  seq integer not null
);

create table invoice_line (
  id           integer primary key,
  invoice_id   integer not null references invoice(id),
  kind         text not null check (kind in ('order','drug','service')),
  ref_id       integer,
  description  text not null,
  qty          integer not null default 1 check (qty > 0),
  unit_cents   integer not null check (unit_cents >= 0),
  amount_cents integer not null check (amount_cents >= 0),
  created_at   text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index ix_line_invoice on invoice_line(invoice_id);

create table payment (
  id           integer primary key,
  invoice_id   integer not null references invoice(id),
  amount_cents integer not null check (amount_cents > 0),
  method       text not null check (method in ('cash','card','transfer','insurance')),
  taken_by     integer not null references app_user(id),
  received_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  note         text
);
create index ix_payment_invoice on payment(invoice_id);

create trigger payment_no_update
before update on payment
begin
  select raise(abort, 'payments are append-only; reverse with a new entry');
end;

create trigger payment_no_delete
before delete on payment
begin
  select raise(abort, 'payments are append-only; reverse with a new entry');
end;

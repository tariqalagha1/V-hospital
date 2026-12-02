-- VH schema v12 — the rest of the financial lifecycle.
--
-- Rules that hold for everything below:
--   * money is integer cents, never a float
--   * corrections are new rows, never edits: payments, adjustments and credit notes are append-only
--     and trigger-protected
--   * a balance is always re-derived (sum of payments − sum of adjustments − credit notes), never
--     trusted from the client
--   * every guard that matters lives in a WHERE clause or a CHECK, not only in JavaScript

/* ---------------------------------------------------------------- cashier shifts */

create table cashier_shift (
  id                  integer primary key,
  cashier_id          integer not null references app_user(id),
  opened_at           text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  closed_at           text,
  opening_float_cents integer not null default 0 check (opening_float_cents >= 0),
  expected_cents      integer,
  counted_cents       integer check (counted_cents is null or counted_cents >= 0),
  variance_cents      integer,
  status              text not null default 'open' check (status in ('open', 'closed')),
  note                text
);

-- one open shift per cashier: a second drawer cannot be open for the same person
create unique index ux_shift_one_open on cashier_shift(cashier_id) where status = 'open';
create index ix_shift_cashier on cashier_shift(cashier_id, opened_at);

/* ---------------------------------------------------------------- payment attribution */

alter table payment add column idempotency_key text;
alter table payment add column shift_id integer references cashier_shift(id);

-- A retried POST with the same key must not take money twice. The unique index is the guard; the
-- application turns the constraint violation into "here is the payment you already made".
create unique index ux_payment_idempotency
  on payment(invoice_id, idempotency_key) where idempotency_key is not null;

/* ---------------------------------------------------------------- reversals and refunds */

create table payment_adjustment (
  id           integer primary key,
  payment_id   integer not null references payment(id),
  invoice_id   integer not null references invoice(id),
  kind         text not null check (kind in ('reversal', 'refund')),
  amount_cents integer not null check (amount_cents > 0),
  method       text check (method in ('cash', 'card', 'transfer', 'insurance')),
  reason       text not null,
  actor_id     integer not null references app_user(id),
  at           text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create index ix_adjustment_payment on payment_adjustment(payment_id);
create index ix_adjustment_invoice on payment_adjustment(invoice_id, at);

create trigger payment_adjustment_no_update
before update on payment_adjustment
begin
  select raise(abort, 'payment adjustments are append-only; post a correcting entry');
end;

create trigger payment_adjustment_no_delete
before delete on payment_adjustment
begin
  select raise(abort, 'payment adjustments are append-only; post a correcting entry');
end;

/* ---------------------------------------------------------------- credit notes */

create table credit_note_sequence (
  day text primary key,
  seq integer not null
);

create table credit_note (
  id           integer primary key,
  number       text not null unique,
  invoice_id   integer not null references invoice(id),
  amount_cents integer not null check (amount_cents > 0),
  reason       text not null,
  created_by   integer not null references app_user(id),
  created_at   text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create index ix_credit_note_invoice on credit_note(invoice_id);

create trigger credit_note_no_update
before update on credit_note
begin
  select raise(abort, 'credit notes are append-only; issue a new one');
end;

create trigger credit_note_no_delete
before delete on credit_note
begin
  select raise(abort, 'credit notes are append-only; issue a new one');
end;

/* ---------------------------------------------------------------- price lists and tariffs */

create table price_item (
  id          integer primary key,
  code        text not null unique,
  description text not null,
  kind        text not null check (kind in ('service', 'drug', 'order')),
  unit_cents  integer not null check (unit_cents >= 0),
  active      integer not null default 1,
  created_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create index ix_price_item_active on price_item(active, code);

alter table invoice_line add column price_code text references price_item(code);
alter table invoice_line add column discount_cents integer not null default 0 check (discount_cents >= 0);

/* ---------------------------------------------------------------- insurance */

create table patient_insurance (
  id         integer primary key,
  patient_id integer not null references patient(id),
  payer      text not null,
  policy_no  text not null,
  cover_pct  integer not null check (cover_pct between 0 and 100),
  active     integer not null default 1,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  unique (patient_id, payer, policy_no)
);

alter table invoice add column payer_name       text;
alter table invoice add column payer_cover_pct  integer not null default 0 check (payer_cover_pct between 0 and 100);
alter table invoice add column payer_due_cents  integer not null default 0 check (payer_due_cents >= 0);
alter table invoice add column patient_due_cents integer not null default 0 check (patient_due_cents >= 0);
alter table invoice add column credited_cents   integer not null default 0 check (credited_cents >= 0);
alter table invoice add column refunded_cents   integer not null default 0 check (refunded_cents >= 0);

-- credit notes cannot exceed the invoice, and the customer cannot be credited more than they owe
create trigger invoice_credit_within_total
before update of credited_cents on invoice
when new.credited_cents > new.total_cents
begin
  select raise(abort, 'a credit note cannot exceed the invoice total');
end;

create trigger invoice_credit_not_below_paid
before update of credited_cents on invoice
when new.credited_cents > 0 and new.total_cents - new.credited_cents < 0
begin
  select raise(abort, 'credit note leaves the invoice below zero');
end;

/* ---------------------------------------------------------------- opening balances */

insert into price_item(code, description, kind, unit_cents) values
  ('ED-CONSULT', 'ED consultation', 'service', 15000),
  ('ED-OBS-1H', 'ED observation, per hour', 'service', 4500),
  ('LAB-CBC', 'Complete blood count', 'order', 3500),
  ('LAB-BMP', 'Basic metabolic panel', 'order', 4200),
  ('IMG-CXR', 'Chest radiograph', 'order', 8000),
  ('PROC-SUTURE', 'Wound suturing', 'service', 12000),
  ('DRUG-DISPENSE', 'Pharmacy dispensing fee', 'drug', 500)
on conflict(code) do nothing;

-- VH schema v27 — supplier invoices, three-way matching and accounts payable.
--
-- A supplier invoice is only bookable against a purchase order and the goods actually received, so the
-- tables record what was claimed (invoice), what was ordered (po_line) and what arrived
-- (goods_receipt_line). Matching is stored per line with its verdict, because "matched" is a decision
-- that has to be auditable, not recomputed differently tomorrow.
--
-- Payments are append-only and allocated against invoices, which is what makes partial payment
-- meaningful and prevents a second payment for the same money.

create table if not exists supplier_invoice (
  id             integer primary key autoincrement,
  supplier_id    integer not null references supplier(id),
  po_id          integer references purchase_order(id),
  number         text not null,                    -- the supplier's own invoice number
  invoice_date   text not null,
  due_date       text,
  currency       text not null default 'SAR',
  total_cents    integer not null check (total_cents >= 0),
  status         text not null default 'received'
                   check (status in ('received', 'matched', 'disputed', 'approved', 'paid', 'cancelled')),
  match_state    text not null default 'unmatched'
                   check (match_state in ('unmatched', 'matched', 'variance')),
  variance_cents integer not null default 0,
  note           text,
  created_by     integer references app_user(id),
  created_at     text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  -- the same supplier cannot invoice the same number twice
  unique (supplier_id, number),
  check (due_date is null or due_date >= invoice_date),
  check (status <> 'cancelled' or note is not null)
);
create index if not exists ix_supplier_invoice_supplier on supplier_invoice(supplier_id, invoice_date desc);
create index if not exists ix_supplier_invoice_po on supplier_invoice(po_id);

create table if not exists supplier_invoice_line (
  id             integer primary key autoincrement,
  invoice_id     integer not null references supplier_invoice(id) on delete cascade,
  po_line_id     integer references po_line(id),
  item_code      text,
  description    text,
  qty_invoiced   integer not null check (qty_invoiced > 0),
  unit_cost_cents integer not null check (unit_cost_cents >= 0),
  amount_cents   integer not null check (amount_cents >= 0),
  -- three-way comparison, recorded at the moment of matching
  qty_ordered    integer,
  qty_received   integer,
  match_verdict  text check (match_verdict in ('matched', 'qty_variance', 'price_variance', 'no_receipt', 'unmatched')),
  match_note     text
);
create index if not exists ix_supplier_invoice_line on supplier_invoice_line(invoice_id);

create table if not exists supplier_payment (
  id            integer primary key autoincrement,
  supplier_id   integer not null references supplier(id),
  account_id    integer not null references bank_account(id),
  amount_cents  integer not null check (amount_cents > 0),
  reference     text,
  paid_at       text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor_id      integer references app_user(id),
  -- an idempotency key stops a retried request paying twice
  idempotency_key text unique
);
create index if not exists ix_supplier_payment_supplier on supplier_payment(supplier_id, paid_at desc);

create table if not exists supplier_payment_allocation (
  id          integer primary key autoincrement,
  payment_id  integer not null references supplier_payment(id) on delete cascade,
  invoice_id  integer not null references supplier_invoice(id),
  amount_cents integer not null check (amount_cents > 0),
  unique (payment_id, invoice_id)
);
create index if not exists ix_allocation_invoice on supplier_payment_allocation(invoice_id);

create trigger if not exists supplier_payment_no_update
before update on supplier_payment
begin
  select raise(abort, 'supplier_payment is append-only');
end;

create trigger if not exists supplier_payment_no_delete
before delete on supplier_payment
begin
  select raise(abort, 'supplier_payment is append-only');
end;

create trigger if not exists supplier_allocation_no_update
before update on supplier_payment_allocation
begin
  select raise(abort, 'supplier_payment_allocation is append-only');
end;

create trigger if not exists supplier_allocation_no_delete
before delete on supplier_payment_allocation
begin
  select raise(abort, 'supplier_payment_allocation is append-only');
end;

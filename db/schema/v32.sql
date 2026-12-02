-- VH schema v32 — supplier returns, linked to the receipt line and the batch it came from.
--
-- A return that names only a drug and a quantity is unauditable: nobody can say which delivery it came out of, and
-- nothing stops the same units being returned twice. So the return line points at the goods-receipt line (which
-- already carries lot and expiry) and at the batch that receipt created, and the quantity is capped against what
-- that receipt line still has outstanding.
--
-- The credit is recorded as a value with its own state rather than posted straight to an invoice: there is no
-- general ledger yet, and pretending an invoice was reduced would be a second book of accounts.

alter table goods_receipt_line add column batch_id integer references stock_batch(id);

create table if not exists supplier_return (
  id             integer primary key autoincrement,
  reference      text not null unique,
  po_id          integer not null references purchase_order(id),
  receipt_id     integer not null references goods_receipt(id),
  supplier_id    integer not null references supplier(id),
  reason         text not null,
  credit_cents   integer not null default 0 check (credit_cents >= 0),
  credit_state   text not null default 'open' check (credit_state in ('open', 'applied', 'waived')),
  idempotency_key text unique,
  created_by     integer references app_user(id),
  created_at     text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index if not exists ix_supplier_return_po on supplier_return(po_id);

create table if not exists supplier_return_line (
  id                integer primary key autoincrement,
  return_id         integer not null references supplier_return(id) on delete cascade,
  receipt_line_id   integer not null references goods_receipt_line(id),
  batch_id          integer references stock_batch(id),
  drug_code         text not null,
  qty               integer not null check (qty > 0),
  unit_cost_cents   integer not null default 0 check (unit_cost_cents >= 0),
  unique (return_id, receipt_line_id)
);

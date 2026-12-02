-- VH schema v20 — suppliers, purchase orders and goods receipts.
-- Receiving is the only path that adds stock, and it cannot exceed what was ordered: the guard is a
-- CHECK on the line plus a conditional update, so two receivers cannot both over-receive.

create table if not exists supplier (
  id          integer primary key autoincrement,
  code        text not null unique,
  name        text not null,
  contact     text,
  terms_days  integer not null default 30 check (terms_days between 0 and 365),
  is_active   integer not null default 1 check (is_active in (0, 1)),
  created_at  text not null
);

create table if not exists purchase_order (
  id          integer primary key autoincrement,
  number      text not null unique,
  supplier_id integer not null references supplier(id),
  status      text not null default 'draft'
              check (status in ('draft', 'ordered', 'partially_received', 'received', 'cancelled')),
  expected_at text,
  note        text,
  created_at  text not null,
  created_by  integer references app_user(id),
  ordered_at  text,
  version     integer not null default 1
);

create index if not exists ix_po_supplier on purchase_order(supplier_id, status);

create table if not exists po_line (
  id              integer primary key autoincrement,
  po_id           integer not null references purchase_order(id) on delete cascade,
  line_no         integer not null,
  item_code       text not null,
  description     text,
  qty_ordered     integer not null check (qty_ordered > 0),
  qty_received    integer not null default 0 check (qty_received >= 0),
  unit_cost_cents integer not null check (unit_cost_cents >= 0),
  unique (po_id, line_no),
  check (qty_received <= qty_ordered)
);

create table if not exists goods_receipt (
  id          integer primary key autoincrement,
  po_id       integer not null references purchase_order(id),
  note        text,
  received_at text not null,
  received_by integer references app_user(id)
);

create table if not exists goods_receipt_line (
  id           integer primary key autoincrement,
  receipt_id   integer not null references goods_receipt(id) on delete cascade,
  po_line_id   integer not null references po_line(id),
  qty          integer not null check (qty > 0),
  lot          text,
  expiry       text
);

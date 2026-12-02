-- VH schema v11 — pharmacy stock: items, batches, movements, reservations.
--
-- Stock is deducted inside the same transaction as the dispense row, guarded by
-- `on_hand >= ?` in the UPDATE's WHERE clause, so concurrent dispensing cannot drive a balance
-- negative or double-deduct. stock_movement is the append-only ledger: on_hand must always equal
-- the sum of its rows, which is what the integrity check asserts.

alter table prescription_dispense add column units integer;

create table stock_item (
  id integer primary key,
  drug_code text not null unique references drug_catalogue(code),
  on_hand integer not null default 0 check (on_hand >= 0),
  reorder_level integer not null default 0,
  updated_at text not null
);

create table stock_batch (
  id integer primary key,
  drug_code text not null references drug_catalogue(code),
  lot text not null,
  expires_on text not null,
  qty integer not null default 0 check (qty >= 0),
  unique (drug_code, lot)
);

create index ix_stock_batch_fefo on stock_batch(drug_code, expires_on);

create table stock_movement (
  id integer primary key,
  drug_code text not null references drug_catalogue(code),
  batch_id integer references stock_batch(id),
  kind text not null check (kind in ('receipt', 'dispense', 'return', 'adjustment', 'expiry')),
  qty integer not null,              -- signed: positive adds, negative removes
  reference text,
  actor_id integer references app_user(id),
  reason text,
  at text not null
);

create index ix_stock_movement_drug on stock_movement(drug_code, id);

create trigger trg_stock_movement_append_only_update
before update on stock_movement
begin
  select raise(abort, 'stock_movement is append-only: post a correcting movement');
end;

create trigger trg_stock_movement_append_only_delete
before delete on stock_movement
begin
  select raise(abort, 'stock_movement is append-only: post a correcting movement');
end;

-- A reservation holds units for a prescription before it is dispensed, so two pharmacists working
-- off the same pick list cannot both take the last box.
create table stock_reservation (
  id integer primary key,
  prescription_id integer not null unique references prescription(id),
  drug_code text not null references drug_catalogue(code),
  units integer not null check (units > 0),
  created_at text not null,
  released_at text
);

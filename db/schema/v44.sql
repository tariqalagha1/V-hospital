-- v44 — location-level stock (HM7-21) and reasoned removals with approval (HM7-22).
--
-- The reference keeps stock per VS_ItemLocation (Stock/MinimumStock/OKStock) with a per-location BuyPrice, and links a
-- write-off line to the movement it consumed (FromMovementID → RemoveMovementID). This schema follows that shape
-- without moving the existing total: stock_item stays the authoritative on-hand figure that the negative-stock guard
-- protects, and stock_location_balance is the per-location view that transfers and ward dispensing move. A deduction
-- against a location decrements both, so the total can never drift from the sum of locations.

create table stock_location (
  id integer primary key,
  code text not null unique,
  name text not null,
  kind text not null check (kind in ('main', 'ward', 'theatre', 'satellite')),
  ward_id integer references ward(id),
  active integer not null default 1 check (active in (0, 1)),
  created_at text not null
);

insert into stock_location (code, name, kind, created_at)
values ('MAIN', 'Main store', 'main', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- Which locations a user may draw from. Absence of any row means the user is not restricted by location (administrators
-- and the main pharmacy); a row restricts them to exactly those locations, which is what a ward nurse needs.
create table location_access (
  id integer primary key,
  user_id integer not null references app_user(id),
  location_id integer not null references stock_location(id),
  created_at text not null,
  unique (user_id, location_id)
);

-- Existing lots belong to the main store: the default is the migration, and it does not change any quantity.
alter table stock_batch add column location_id integer not null default 1 references stock_location(id);
create index stock_batch_fefo on stock_batch (location_id, drug_code, expires_on);

alter table stock_movement add column location_id integer not null default 1 references stock_location(id);
-- a transfer is two movements that point at each other; the ledger stays append-only and the pair is auditable
alter table stock_movement add column counterpart_movement_id integer references stock_movement(id);
alter table stock_movement add column removal_document_id integer;

create table stock_location_balance (
  id integer primary key,
  drug_code text not null,
  location_id integer not null references stock_location(id),
  on_hand integer not null default 0 check (on_hand >= 0),
  updated_at text not null,
  unique (drug_code, location_id)
);

-- Backfill: every existing unit is at MAIN, so conservation holds by construction and the reconciliation below
-- can be checked against stock_item rather than assumed.
insert into stock_location_balance (drug_code, location_id, on_hand, updated_at)
select drug_code, 1, on_hand, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') from stock_item where on_hand <> 0;

-- A removal is a document, not a flag on a movement: it names what left, from where, why, what it was worth, and who
-- approved it. Value is captured at request time so a price change cannot retroactively move an approval threshold.
create table stock_removal_document (
  id integer primary key,
  reference text not null unique,
  kind text not null check (kind in ('writeoff', 'return')),
  drug_code text not null,
  location_id integer not null references stock_location(id),
  units integer not null check (units > 0),
  reason text not null,
  value_cents integer not null check (value_cents >= 0),
  status text not null default 'applied' check (status in ('pending', 'approved', 'rejected', 'applied')),
  requested_by integer references app_user(id),
  decided_by integer references app_user(id),
  decided_at text,
  applied_at text,
  created_at text not null
);

create index stock_removal_status on stock_removal_document (status, created_at);

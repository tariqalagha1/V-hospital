-- VH schema v31 — stock take (count reconciliation) and lot cost.
--
-- The missing original capability was not "an adjustment button" (adjust() already exists) but a *count
-- document*: a snapshot of the expected balance per item, the counted figure, the variance, and a posting step
-- that moves stock once and cannot be replayed. Without it, a physical count is an unexplained adjustment and no
-- auditor can see which count produced which movement.
--
-- Cost is added to the lot because a take is usually followed by "what is this worth" — and because valuing stock
-- from a price list rather than a purchase cost is how an inventory report stops matching the accounts.

alter table stock_batch add column unit_cost_cents integer check (unit_cost_cents is null or unit_cost_cents >= 0);

create table if not exists stock_take (
  id          integer primary key autoincrement,
  reference   text not null unique,
  status      text not null default 'counting' check (status in ('counting', 'posted', 'cancelled')),
  note        text,
  counted_by  integer references app_user(id),
  posted_by   integer references app_user(id),
  created_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  posted_at   text
);

create table if not exists stock_take_line (
  id              integer primary key autoincrement,
  take_id         integer not null references stock_take(id),
  drug_code       text not null references drug_catalogue(code),
  expected_units  integer not null check (expected_units >= 0),
  counted_units   integer check (counted_units is null or counted_units >= 0),
  unit_cost_cents integer check (unit_cost_cents is null or unit_cost_cents >= 0),
  variance_units  integer generated always as (case when counted_units is null then null else counted_units - expected_units end) virtual,
  unique (take_id, drug_code)
);
create index if not exists ix_stock_take_line_take on stock_take_line(take_id);

-- A posted take is history: its counts and variances must never be edited into agreement after the fact.
create trigger if not exists trg_stock_take_line_posted_guard
before update on stock_take_line
when (select status from stock_take where id = old.take_id) = 'posted'
begin
  select raise(abort, 'a posted stock take is immutable');
end;

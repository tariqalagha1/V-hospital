-- v45 — the lot stays one row; its quantity is held per location.
--
-- v44 gave stock_batch a location column, which collides with UNIQUE(drug_code, lot): the same lot number exists in the
-- main store and, after a transfer, on the ward. A lot is an identity (number, expiry, acquisition cost); where the
-- units physically sit is a separate fact. Splitting the quantity keeps FEFO meaningful without rewriting lot history.

create table stock_batch_location (
  id integer primary key,
  batch_id integer not null references stock_batch(id),
  location_id integer not null references stock_location(id),
  qty integer not null default 0 check (qty >= 0),
  updated_at text not null,
  unique (batch_id, location_id)
);

-- MAIN is implicit: a lot's quantity at the main store is its total minus whatever sits at other locations. Storing a
-- MAIN row would mean every existing writer (receive, dispense, return, adjust, write-off) had to maintain two numbers,
-- and the first one that forgot would silently break conservation.

create index stock_batch_location_fefo on stock_batch_location (location_id, batch_id);

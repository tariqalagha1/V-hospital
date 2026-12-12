-- v46 — the movement ledger learns about transfers and write-offs.
--
-- v44 recorded transfer and write-off movements that the original CHECK never allowed. Widening a CHECK in SQLite means
-- rebuilding the table, so it is done once, with the rows copied verbatim: no quantity is recalculated here.

create table stock_movement_new (
  id integer primary key,
  drug_code text not null,
  batch_id integer references stock_batch(id),
  kind text not null check (kind in ('receipt', 'dispense', 'return', 'adjustment', 'expiry',
                                     'transfer_out', 'transfer_in', 'writeoff')),
  qty integer not null,
  reference text,
  actor_id integer references app_user(id),
  reason text,
  at text not null,
  location_id integer not null default 1 references stock_location(id),
  counterpart_movement_id integer references stock_movement_new(id),
  removal_document_id integer
);

insert into stock_movement_new (id, drug_code, batch_id, kind, qty, reference, actor_id, reason, at,
                                location_id, counterpart_movement_id, removal_document_id)
select id, drug_code, batch_id, kind, qty, reference, actor_id, reason, at,
       coalesce(location_id, 1), counterpart_movement_id, removal_document_id
from stock_movement;

drop table stock_movement;
alter table stock_movement_new rename to stock_movement;
create index stock_movement_drug on stock_movement (drug_code, at);

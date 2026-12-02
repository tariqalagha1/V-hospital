-- VH schema v29 — return allocations.
--
-- A restocked return has to go back to the lots the dispense drew from, otherwise a recall answered from
-- dispense_batch describes stock that is no longer there. This records how much of each allocation was
-- returned, so a second return cannot exceed what was handed out and the trail stays explainable.

create table if not exists return_allocation (
  id               integer primary key autoincrement,
  dispense_batch_id integer not null references dispense_batch(id),
  dispense_id      integer not null references prescription_dispense(id),
  units            integer not null check (units > 0),
  created_at       text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index if not exists ix_return_allocation_batch on return_allocation(dispense_batch_id);
create index if not exists ix_return_allocation_dispense on return_allocation(dispense_id);

create trigger if not exists return_allocation_no_update
before update on return_allocation
begin
  select raise(abort, 'return_allocation is append-only');
end;

create trigger if not exists return_allocation_no_delete
before delete on return_allocation
begin
  select raise(abort, 'return_allocation is append-only');
end;

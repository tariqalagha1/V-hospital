-- VH schema v25 — returns linked to the dispensing transaction.
--
-- A return is not a stock adjustment with a note: it names the exact dispense row it came from, so the
-- quantity returned can never exceed what was handed out, and the disposition decides whether the units
-- go back on sale (restock) or are held (quarantine) or destroyed. Append-only, like every other trail.

create table if not exists prescription_return (
  id          integer primary key autoincrement,
  dispense_id integer not null references prescription_dispense(id),
  units       integer not null check (units > 0),
  disposition text not null default 'restock' check (disposition in ('restock', 'quarantine', 'destroy')),
  reason      text not null,
  actor_id    integer references app_user(id),
  at          text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index if not exists ix_prescription_return on prescription_return(dispense_id);

create trigger if not exists prescription_return_no_update
before update on prescription_return
begin
  select raise(abort, 'prescription_return is append-only');
end;

create trigger if not exists prescription_return_no_delete
before delete on prescription_return
begin
  select raise(abort, 'prescription_return is append-only');
end;

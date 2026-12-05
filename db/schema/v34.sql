-- Stock-take counting history.
--
-- A resync must never silently replace a physical count with the system balance: the count somebody walked the
-- shelves to record is evidence, and the fact that stock moved underneath it is a fact worth keeping. Every
-- re-baseline writes the figures it replaced here, and the drifted line is returned to *uncounted* so the sheet
-- cannot be posted until a human has counted it again.

create table stock_take_line_history (
  id integer primary key autoincrement,
  take_id integer not null references stock_take(id),
  line_id integer not null references stock_take_line(id),
  drug_code text not null,
  expected_units integer not null,
  counted_units integer,
  new_expected_units integer not null,
  reason text not null,
  changed_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor_id integer references app_user(id)
);
create index stock_take_line_history_take on stock_take_line_history(take_id);

create trigger stock_take_line_history_no_update before update on stock_take_line_history
begin select raise(abort, 'stock-take history is append-only'); end;
create trigger stock_take_line_history_no_delete before delete on stock_take_line_history
begin select raise(abort, 'stock-take history is append-only'); end;

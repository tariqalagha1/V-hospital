-- S1-11 (F-11): price-override approval workflow for above-threshold overrides.

create table if not exists price_override_request (
  id integer primary key,
  invoice_id integer not null references invoice(id),
  line_id integer references invoice_line(id),
  kind text not null check (kind in ('add_line', 'update_line')),
  payload_json text not null,
  exposure_cents integer not null check (exposure_cents >= 0),
  threshold_cents integer not null check (threshold_cents >= 0),
  reason text,
  requested_by integer not null references app_user(id),
  requested_at text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  decided_by integer references app_user(id),
  decided_at text,
  decision_note text
);

create index if not exists price_override_request_invoice on price_override_request(invoice_id);
create index if not exists price_override_request_status on price_override_request(status);

create trigger if not exists price_override_request_decided_immutable
before update on price_override_request
when old.status <> 'pending'
begin
  select raise(abort, 'price override requests are immutable once decided');
end;

create trigger if not exists price_override_request_nodelete
before delete on price_override_request
begin
  select raise(abort, 'price override requests are append-only');
end;

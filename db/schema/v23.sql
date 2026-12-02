-- VH schema v23 — optical retail.
--
-- A prescription is the clinical record (per eye, with axis and pupillary distance); an order is the
-- commercial record (what was sold, what it costs, where it is in the workshop). They are separate
-- because a prescription outlives many pairs of glasses and an order can be remade without touching it.
--
-- Frames, lenses and contact lenses are priced through the existing `price_item` catalogue (kind
-- 'order'), so tariffs and invoices stay in one place; nothing here duplicates billing or stock.

create table if not exists optical_prescription (
  id            integer primary key autoincrement,
  patient_id    integer not null references patient(id),
  prescriber_id integer references app_user(id),
  encounter_id  integer references encounter(id),
  prescribed_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  notes         text,
  created_by    integer references app_user(id),
  created_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index if not exists ix_optical_rx_patient on optical_prescription(patient_id, prescribed_at desc);

create table if not exists optical_rx_eye (
  id              integer primary key autoincrement,
  prescription_id integer not null references optical_prescription(id) on delete cascade,
  eye             text not null check (eye in ('right', 'left')),
  sphere          real,                       -- dioptres; negative is myopia
  cylinder        real,
  axis            integer check (axis is null or (axis between 1 and 180)),
  add_power       real,
  prism           real,
  pd_mm           real check (pd_mm is null or pd_mm > 0),   -- pupillary distance
  unique (prescription_id, eye),
  -- a cylinder without an axis is an unusable prescription: the laboratory cannot grind it
  check (cylinder is null or cylinder = 0 or axis is not null)
);
create index if not exists ix_optical_rx_eye on optical_rx_eye(prescription_id);

create table if not exists optical_order (
  id              integer primary key autoincrement,
  patient_id      integer not null references patient(id),
  prescription_id integer references optical_prescription(id),
  kind            text not null default 'spectacles' check (kind in ('spectacles', 'contact_lens', 'repair')),
  frame_code      text references price_item(code),
  lens_code       text references price_item(code),
  lens_option     text,                        -- single vision, bifocal, progressive, photochromic…
  quantity        integer not null default 1 check (quantity > 0),
  status          text not null default 'ordered'
                    check (status in ('ordered', 'in_workshop', 'ready', 'dispensed', 'cancelled')),
  total_cents     integer not null default 0 check (total_cents >= 0),
  invoice_id      integer references invoice(id),
  deposit_cents   integer not null default 0 check (deposit_cents >= 0),
  created_by      integer references app_user(id),
  created_at      text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ready_at        text,
  dispensed_at    text,
  dispensed_by    integer references app_user(id),
  cancel_reason   text,
  check (status <> 'dispensed' or (dispensed_at is not null and dispensed_by is not null)),
  check (status <> 'cancelled' or cancel_reason is not null)
);
create index if not exists ix_optical_order_patient on optical_order(patient_id, created_at desc);
create index if not exists ix_optical_order_status on optical_order(status);

-- append-only workshop trail: who moved the job, and when
create table if not exists optical_order_event (
  id         integer primary key autoincrement,
  order_id   integer not null references optical_order(id) on delete cascade,
  at         text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  action     text not null check (action in ('created', 'workshop', 'ready', 'dispensed', 'cancelled', 'invoiced', 'note')),
  actor_id   integer references app_user(id),
  detail     text
);
create index if not exists ix_optical_order_event on optical_order_event(order_id, id);

create trigger if not exists optical_order_event_no_update
before update on optical_order_event
begin
  select raise(abort, 'optical_order_event is append-only');
end;

create trigger if not exists optical_order_event_no_delete
before delete on optical_order_event
begin
  select raise(abort, 'optical_order_event is append-only');
end;

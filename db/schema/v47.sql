-- v47 — what a nurse may ask for, and who may say yes.
--
-- A nurse-initiated prescription is not a prescription until a physician authorises it: the request row is the audit
-- trail of the ask, and the clinical_order row is the clinical fact. Keeping them separate means a rejected request
-- still shows that it was made, by whom, and why it was turned down, and it can never be dispensed by accident.

create table if not exists nurse_prescription (
  id integer primary key autoincrement,
  encounter_id integer not null references encounter(id),
  drug_code text not null references drug_catalogue(code),
  dose text not null,
  route text,
  frequency text,
  note text,
  requested_by integer not null references app_user(id),
  requested_at text not null,
  status text not null default 'pending' check (status in ('pending', 'authorised', 'rejected')),
  decided_by integer references app_user(id),
  decided_at text,
  decision_note text,
  order_id integer references clinical_order(id),
  check ((status = 'pending') = (decided_at is null))
);

create unique index if not exists ux_nurse_prescription_order on nurse_prescription(order_id) where order_id is not null;
create index if not exists ix_nurse_prescription_status on nurse_prescription(status, requested_at desc);

-- A ward move is a request until a bed is actually committed: the request can be refused without touching a bed, and an
-- approved request goes through the same transfer service the ward board uses, so the bed state cannot drift.
create table if not exists transfer_request (
  id integer primary key autoincrement,
  admission_id integer not null references admission(id),
  from_bed_id integer not null references bed(id),
  to_bed_id integer not null references bed(id),
  reason text,
  requested_by integer not null references app_user(id),
  requested_at text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  decided_by integer references app_user(id),
  decided_at text,
  decision_note text,
  check ((status = 'pending') = (decided_at is null))
);

create index if not exists ix_transfer_request_status on transfer_request(status, requested_at desc);

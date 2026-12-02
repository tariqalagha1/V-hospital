-- VH schema v5 — HL7 v2 inbound.
--
-- One row per received message, keyed by MSH-10 (message control id), which is how HL7
-- senders implement retries: a duplicate control id must be accepted (ACK) but not
-- re-applied. The raw message is kept for reconciliation; the parsed outcome is recorded.

alter table clinical_order add column external_ref text;      -- ORC-2 / OBR-2 placer order number
create unique index ix_order_external on clinical_order(external_ref) where external_ref is not null;

create table hl7_inbound (
  id             integer primary key,
  control_id     text not null unique,          -- MSH-10
  message_type   text not null,                 -- MSH-9.1, e.g. ADT
  trigger_event  text,                          -- MSH-9.2, e.g. A08
  version        text,                          -- MSH-12
  sending_app    text,                          -- MSH-3
  sending_fac   text,                           -- MSH-4
  status         text not null check (status in ('processed','rejected','duplicate')),
  error          text,
  duplicates     integer not null default 0,
  patient_id     integer references patient(id),
  order_id       integer references clinical_order(id),
  result_id      integer references result(id),
  raw            text not null,
  received_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at   text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index ix_hl7_status on hl7_inbound(status, received_at desc);

-- Non-login interface account: attributed for actions taken by the HL7 channel.
-- is_active = 0 means authenticate() refuses it; no password hash exists either.
insert into app_user(username, display_name, role, is_active)
values ('system.hl7', 'HL7 interface', 'lab', 0);

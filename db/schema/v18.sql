-- VH schema v18 — specimen trail and radiology reports.
--
-- Orders, specimens and results already exist, so this migration adds only what is missing: an
-- append-only specimen processing trail, and a structured imaging report.

create table if not exists specimen_event (
  id         integer primary key autoincrement,
  specimen_id integer not null references specimen(id),
  kind       text not null check (kind in ('collected', 'received', 'rejected', 'processed', 'cancelled')),
  note       text,
  at         text not null,
  actor_id   integer references app_user(id)
);

create index if not exists ix_specimen_event on specimen_event(specimen_id, id);

create trigger if not exists specimen_event_no_update
before update on specimen_event
begin select raise(abort, 'specimen_event is append-only'); end;

create trigger if not exists specimen_event_no_delete
before delete on specimen_event
begin select raise(abort, 'specimen_event is append-only'); end;

create table if not exists radiology_report (
  id           integer primary key autoincrement,
  order_id     integer not null references clinical_order(id),
  findings     text,
  impression   text not null,
  severity     text not null default 'routine' check (severity in ('routine', 'urgent', 'critical')),
  status       text not null default 'draft' check (status in ('draft', 'final', 'addendum')),
  document_id  integer references patient_document(id),
  reported_by  integer references app_user(id),
  reported_at  text not null,
  supersedes_id integer references radiology_report(id),
  version      integer not null default 1
);

create unique index if not exists ux_radiology_report_order
  on radiology_report(order_id) where status = 'draft';
create index if not exists ix_radiology_report on radiology_report(order_id, id);

-- Critical limits are explicit data, not a derived guess: without these the result is graded
-- low/high only and no critical alert is ever raised.
alter table test_catalogue add column critical_low real;
alter table test_catalogue add column critical_high real;

-- The result vocabulary is fixed at normal|low|high|critical; the direction of a critical value is
-- carried separately instead of inventing new flag values.
alter table result add column flag_detail text;

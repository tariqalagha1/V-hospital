-- VH schema v19 — forms and medical templates.
--
-- A template is versioned: editing a template creates a new version row, and a completed response keeps
-- the version it was filled against, so a form already signed never changes meaning.

create table if not exists form_template (
  id          integer primary key autoincrement,
  code        text not null,
  name        text not null,
  version     integer not null default 1,
  kind        text not null default 'clinical' check (kind in ('clinical', 'consent', 'questionnaire', 'administrative')),
  is_active   integer not null default 1 check (is_active in (0, 1)),
  created_at  text not null,
  unique (code, version)
);

create table if not exists form_field (
  id          integer primary key autoincrement,
  template_id integer not null references form_template(id) on delete cascade,
  key         text not null,
  label       text not null,
  type        text not null default 'text' check (type in ('text', 'number', 'boolean', 'date', 'select', 'longtext')),
  required    integer not null default 0 check (required in (0, 1)),
  options     text,
  position    integer not null default 0,
  unique (template_id, key)
);

create table if not exists form_response (
  id           integer primary key autoincrement,
  template_id  integer not null references form_template(id),
  patient_id   integer not null references patient(id),
  encounter_id integer references encounter(id),
  data         text not null default '{}',
  status       text not null default 'draft' check (status in ('draft', 'completed', 'void')),
  completed_at text,
  completed_by integer references app_user(id),
  created_at   text not null,
  created_by   integer references app_user(id),
  version      integer not null default 1,
  check ((status = 'completed') = (completed_at is not null))
);

create index if not exists ix_form_response on form_response(patient_id, template_id, status);

create table if not exists form_response_event (
  id          integer primary key autoincrement,
  response_id integer not null references form_response(id),
  kind        text not null,
  note        text,
  at          text not null,
  actor_id    integer references app_user(id)
);

create trigger if not exists form_response_event_no_update
before update on form_response_event
begin select raise(abort, 'form_response_event is append-only'); end;

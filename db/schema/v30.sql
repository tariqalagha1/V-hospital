-- VH schema v30 — report templates, their runs, and the folders they live in.
--
-- HM7 stores its 86 report templates as RTF/Crystal blobs with a name, a category, an owner and separate
-- read/write role ids (VS_ReportTemplate). A blob is not something this reconstruction can reproduce
-- honestly, but the *operational* shape is: a named, categorised, role-guarded definition that a user
-- authors, previews, prints and reuses. So the definition here is data the server can execute against a
-- whitelisted dataset — never free SQL, because a report designer that accepts SQL is a query console
-- on the patient record.

create table if not exists report_folder (
  id          integer primary key autoincrement,
  name        text not null unique,
  created_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists report_template (
  id            integer primary key autoincrement,
  name          text not null,
  folder_id     integer references report_folder(id),
  dataset       text not null,                 -- one key from the server's dataset whitelist
  columns_json  text not null,                 -- '[{"key":"mrn","label":"MRN"}]'
  filters_json  text not null default '[]',    -- '[{"key":"status","op":"eq","value":"open"}]'
  sort_json     text not null default '[]',    -- '[{"key":"issued_on","dir":"desc"}]'
  layout_json   text not null default '{}',    -- title, subtitle, paper, orientation, footer
  read_roles    text not null default '',      -- comma-separated role names, empty = anyone with report.read
  write_roles   text not null default '',      -- empty = anyone with report.manage
  version       integer not null default 1,
  created_by    integer references app_user(id),
  created_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create unique index if not exists ux_report_template_name on report_template(name);

-- Append-only by trigger: a run is a record of what was rendered, for whom, with which parameters.
create table if not exists report_run (
  id           integer primary key autoincrement,
  template_id  integer not null references report_template(id),
  params_json  text not null default '{}',
  row_count    integer not null,
  format       text not null check (format in ('preview','csv','print')),
  actor_id     integer references app_user(id),
  created_at   text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index if not exists ix_report_run_template on report_run(template_id);

create trigger if not exists trg_report_run_no_update
before update on report_run
begin
  select raise(abort, 'report_run is append-only');
end;

create trigger if not exists trg_report_run_no_delete
before delete on report_run
begin
  select raise(abort, 'report_run is append-only');
end;

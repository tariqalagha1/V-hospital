-- v50 — biometric enrolment, consent, and the templates behind them.
--
-- A fingerprint template is identifying data: it is stored encrypted (AES-256-GCM, purpose 'biometric'), never returned by
-- any endpoint, and never used on its own to grant access. Consent is a row, not a checkbox in a form: enrolment is
-- refused without an active grant, and withdrawing consent revokes every template on the next write.

create table if not exists biometric_consent (
  id integer primary key autoincrement,
  subject_kind text not null check (subject_kind in ('patient', 'staff')),
  subject_id integer not null,
  granted_by integer not null references app_user(id),
  granted_at text not null,
  note text,
  withdrawn_at text,
  withdrawn_by integer references app_user(id),
  withdraw_reason text
);

create unique index if not exists ux_biometric_consent_active
  on biometric_consent(subject_kind, subject_id) where withdrawn_at is null;

create table if not exists biometric_enrollment (
  id integer primary key autoincrement,
  subject_kind text not null check (subject_kind in ('patient', 'staff')),
  subject_id integer not null,
  consent_id integer not null references biometric_consent(id),
  algorithm text not null default 'SIM-MINUTIAE-V1',
  template_enc text not null,
  template_sha256 text not null,
  quality integer,
  status text not null default 'active' check (status in ('active', 'revoked')),
  enrolled_by integer not null references app_user(id),
  enrolled_at text not null,
  revoked_at text,
  revoked_by integer references app_user(id),
  revoke_reason text,
  check ((status = 'revoked') = (revoked_at is not null))
);

create unique index if not exists ux_biometric_active_subject
  on biometric_enrollment(subject_kind, subject_id) where status = 'active';
create index if not exists ix_biometric_status on biometric_enrollment(status, subject_kind);

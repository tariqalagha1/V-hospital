-- VH schema v4 — second factor (TOTP) and single-use recovery codes.

alter table app_user add column totp_secret      text;
alter table app_user add column totp_confirmed_at text;
alter table app_user add column totp_last_step   integer;   -- replay guard

create table mfa_recovery_code (
  id         integer primary key,
  user_id    integer not null references app_user(id),
  code_hash  text not null,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  used_at    text,
  unique (user_id, code_hash)
);
create index ix_recovery_user on mfa_recovery_code(user_id, used_at);

-- A password alone yields only a short-lived challenge, never a session.
create table mfa_challenge (
  id          integer primary key,
  token_hash  text not null unique,
  user_id     integer not null references app_user(id),
  created_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at  text not null,
  attempts    integer not null default 0,
  consumed_at text,
  ip          text,
  user_agent  text
);
create index ix_challenge_user on mfa_challenge(user_id, consumed_at);

create trigger mfa_challenge_no_delete
before delete on mfa_challenge
begin
  select raise(abort, 'mfa_challenge rows are retained; consume instead of delete');
end;

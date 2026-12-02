-- VH schema v2 — authentication, sessions, and the removal of trust in client-supplied identity.
--
-- Before v2 every write took `actorId` from the request body, which meant any caller
-- could sign a clinical decision as anyone. From v2 the actor is derived from a server-side
-- session and the body field is ignored.

alter table app_user add column password_hash  text;
alter table app_user add column password_salt  text;
alter table app_user add column password_algo  text default 'scrypt';
alter table app_user add column failed_attempts integer not null default 0;
alter table app_user add column locked_until  text;
alter table app_user add column last_login_at text;
alter table app_user add column disabled_at   text;

-- Opaque bearer token, stored only as a SHA-256 digest: a database read cannot mint a session.
create table auth_session (
  id          integer primary key,
  token_hash  text not null unique,
  user_id     integer not null references app_user(id),
  created_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at  text not null,
  revoked_at  text,
  revoke_reason text,
  ip          text,
  user_agent  text
);
create index ix_auth_session_user on auth_session(user_id);
create index ix_auth_session_expiry on auth_session(expires_at);

-- Sessions may be revoked but never deleted: "who was signed in when" is part of the record.
create trigger auth_session_no_delete
before delete on auth_session
begin
  select raise(abort, 'auth_session rows are retained; revoke instead of delete');
end;

-- v52 — session retention: allow cleanup of expired/revoked rows while active sessions stay undeletable.
--
-- v2's trigger blocked every delete to preserve "who was signed in when". That kept expired rows forever.
-- The history of sign-in/out lives in audit_event; auth_session rows may now be purged once expired or revoked,
-- while a live session row still cannot be deleted.

drop trigger if exists auth_session_no_delete;

create trigger auth_session_no_delete
before delete on auth_session
when old.revoked_at is null and old.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
begin
  select raise(abort, 'auth_session rows are retained while active; revoke or let them expire');
end;

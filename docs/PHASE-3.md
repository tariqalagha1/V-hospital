# Phase 3 — authentication, authorisation, and a non-spoofable actor

The gap this closes: in phase 2 the actor id came from the request body, so any caller could
sign a clinical note or an AI acceptance as anyone. Every audit row was therefore decorative.

## Gate status

| # | Gate | State | Evidence |
|---|---|---|---|
| 1–2 | Reference app installed, readable copy | **PASS** | `docs/EVIDENCE.md` |
| 3 | REA evidence ledger | **PASS** | 244-table DDL in `docs/evidence/` |
| 4 | AI core | **PASS** | `ai/test/self-test.mjs` — 19/19 |
| 5 | Provider CLI | **PASS** | `node ai/bin/vh.mjs` |
| 6 | Clinical slice | **PASS** | `test/api-test.mjs` — 16/16 (now authenticated) |
| 7 | Authentication + authorisation | **PASS** | `test/auth-test.mjs` — 16/16; two roles verified in the browser |

**51/51 assertions** across the three suites.

## Threat model, as implemented

| Threat | Control | Verified by |
|---|---|---|
| Password theft from the DB | scrypt, 64-byte digest, 16-byte per-user salt; no plaintext anywhere | `the database holds no plaintext password` |
| Password guessing | lockout at 5 failures for 15 min, correct password still refused while locked | `five failures lock the account…` |
| Account enumeration | identical message and status for unknown user vs wrong password | `unknown username looks identical…` |
| Session theft from the DB | 256-bit token, stored only as SHA-256; DB read cannot mint a session | `session token is never stored in plaintext` |
| XSS cookie theft | `HttpOnly`, `SameSite=Lax`, `Path=/` | `successful login issues an HttpOnly…` |
| Stale sessions | 8 h expiry, `last_seen_at` refreshed per request, distinct `session_expired` | `an expired session reports session_expired` |
| Forged/replayed cookie | unknown token → 401; revoked → 401 `session_revoked` | `a forged token grants nothing` |
| Authoring as someone else | actor **always** from the session; body `actorId` ignored | `a body-supplied actorId cannot forge authorship` |
| Nurse signing clinical text | `ai.decide` is physician-only; draft stays `proposed` | `nurse can draft but cannot sign` |
| Registrar writing clinical data | `note.create`/`ai.suggest` denied, read allowed | `registrar can read the chart but not write` |
| Silent privilege abuse | every denial appends `auth.denied` with the real actor | `denied attempts are audited with the acting user` |
| History rewriting | `auth_session` cannot be deleted, only revoked; `note`/`audit_event` append-only | `sessions are retained, not deleted` |
| Reconnaissance before sign-in | `/api/health` withholds counts without a session | `public health leaks no counts before sign-in` |

## Roles

| role | permissions |
|---|---|
| physician | patient.search, patient.read, note.create, ai.suggest, **ai.decide**, audit.read |
| nurse | patient.search, patient.read, note.create, ai.suggest |
| registrar | patient.search, patient.read |
| billing | patient.search, patient.read, audit.read |
| admin | patient.search, patient.read, audit.read, user.manage |

The table is code (`server/auth.mjs`), not rows. It is small enough to read in one sitting,
which is the property that matters for a security policy; a data-driven model would be the
next step once roles become configurable per installation.

## Schema v2

```sql
alter table app_user add column password_hash, password_salt, password_algo,
  failed_attempts, locked_until, last_login_at, disabled_at;
create table auth_session(id, token_hash unique, user_id, created_at, last_seen_at,
  expires_at, revoked_at, revoke_reason, ip, user_agent);
create trigger auth_session_no_delete …   -- revoke, never delete
```

## Two bugs this phase caught in its own code

1. **Locked accounts answered 401.** The shared `fail()` helper hard-coded 401, so the lockout
   branch reported "invalid credentials" and then the *correct* password also returned 401
   instead of 423. A client cannot distinguish "wrong password" from "account locked", which
   makes support impossible and hides attacks.
2. **Expired sessions passed the guard as a role-less user.** `resolveSession` returns
   `{error: 'expired'}` rather than `null`; `requireUser` only tested for falsiness, so a dead
   session became an object with no `role`, and every permission check returned 403 instead of
   401. Found by asserting the *error code*, not just the status.

Both are the kind of defect that only shows up when the test asserts semantics rather than
"something failed".

## Demo credentials

Generated per database by the seed, never defaulted in source:

```
data/dev-credentials.txt     # username<TAB>role<TAB>password, mode 0600
```

The sign-in screen lists the usernames (dev only, `VH_DEV=1`); it never shows passwords.

## Known gaps

* **No CSRF tokens.** `SameSite=Lax` plus JSON-only bodies covers the realistic cases, but a
  form-encoded cross-site POST is not structurally excluded. Add double-submit tokens before
  any internet-facing deployment.
* **Lockout is per-account, not per-IP.** An attacker can spread attempts across accounts.
  Needs a second, per-source limiter.
* **No MFA, no password change/reset flow, no forced rotation.** `must_change_password` was
  considered and left out rather than half-built.
* **Cookie is not `Secure`** — correct for `http://127.0.0.1`, wrong the moment TLS lands.
* **No audit viewer.** `audit.read` exists and the API serves it; there is no screen for it yet.

## Next phase proposal

1. **Orders and results** — `order`, `specimen`, `result`: the busiest real-world loop and the
   first place where role boundaries bite harder (a nurse may collect a specimen; only a
   physician or lab tech may result it).
2. **Audit viewer** for `audit.read` roles, with filters by patient/encounter and by AI model.
3. **Electron shell** — preload bridge, vault passphrase moved to `safeStorage`, packaged app.
4. **Arabic RTL** — the mission is bilingual and the shell is still English-only.

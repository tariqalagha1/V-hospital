# Phase 4 — every gap closed, the orders loop, and a production path

Two jobs in one phase: close the nine gaps listed at the end of phase 3, then add the next
clinical module and make the thing deployable.

## Gap closure — the phase-3 list, one by one

| Gap (phase 3) | Closed by | Proof |
|---|---|---|
| No CSRF tokens | double-submit cookie + `x-csrf-token` header on every mutating call | `csrf_missing`, `csrf_mismatch`, and "succeeds with the issued token" |
| Lockout only per-account | per-IP throttle: 10 attempts / 15 min → `429` even for a valid password | `per-IP throttling kicks in after repeated failures` |
| No password change/reset | `POST /api/auth/password` (kills all sessions) + admin reset with `must_change_password` | two rotation tests, including the gate holding |
| Cookie never `Secure` | `VH_COOKIE_SECURE`, defaulted **on** in production; verified `Secure; HttpOnly` | production run |
| No audit viewer | "Audit" button → filterable table (newest 200) for `audit.read` roles | browser: 4 rows with actor/action/entity/JSON detail |
| No MFA | **not closed** — deliberately deferred, see `PRODUCTION.md` gap table | — |
| No orders/results | the next section | 18 assertions |
| No production entry point | `start.mjs` + `server/config.mjs` validation | refuses with exit 78 on unsafe config |
| No backup procedure | `scripts/backup.mjs` (VACUUM INTO + integrity check + hash manifest) | `integrity: ok`, `schemaVersion: 3` |

### Three decisions worth stating

1. **The `must_change_password` gate lives in `requirePermission`, not in the UI.** A reset
   account can call `/api/auth/me`, `/api/auth/password` and `/api/auth/logout` and nothing else.
2. **404, not 403, for `/api/auth/dev-accounts` in production.** The route should not advertise
   that demo accounts ever existed.
3. **Seed data is disabled in production.** `createServer` seeds only when not in production, so
   a fresh production database has zero patients until `scripts/create-user.mjs` runs.

## Orders → specimen → result

```
ordered ──collect──▶ collected ──result(draft)──▶ in_progress ──result(final)──▶ resulted
   │                                                                                │
   └────────────── cancel (physician, reason required) ──────────────────────────────┘
                                                          (refused once resulted)
```

| Role | May |
|---|---|
| physician | order, cancel, collect, enter a result, finalise |
| nurse | collect specimens (not order, not result) |
| lab | enter and finalise results (not collect, not order) |
| registrar / billing / admin | read only |

State is enforced server-side, and two things are enforced by the **database** so a future
code path cannot skip them:

* `result` rows cannot be deleted (append-only revisions; an amendment supersedes).
* cancelling an order without `cancelled_by` **and** `cancel_reason` aborts.

Critical results are computed server-side (`criticalResults`) and surfaced as a banner on the
encounter, so every client agrees on what "critical" means.

## Production surface

* `server/config.mjs` — one validated config object; refuses unsafe combinations.
* `server/log.mjs` — JSON lines, one per request: method, path, status, ms, actor. No bodies,
  no query strings, no names.
* Security headers on every response (CSP with `frame-ancestors 'none'`, `nosniff`,
  `X-Frame-Options: DENY`, `no-referrer`, `Permissions-Policy`, COOP).
* `/api/ready` for probes; graceful `SIGTERM` → stop, checkpoint WAL, close DB, exit 0.
* `scripts/create-user.mjs` — bootstrap accounts, password printed once, never on the command line.
* `docs/PRODUCTION.md` — runbook, env table, reverse-proxy snippet, restore procedure, gap list.

## Verified end to end

```
npm test
  ai/test/self-test.mjs      19/19
  test/auth-test.mjs         24/24
  test/orders-test.mjs       18/18
  test/api-test.mjs          16/16
```

Browser (1440×1000, real Chromium):
* orders card renders ABG (`ordered · urgent`) and FBC (`collected` + accession
  `ACC-20261125-6188`), with role-appropriate actions;
* a lab-entered critical FBC shows the banner `Critical result · Full blood count 3.1 10^9/L`;
* the audit modal lists `result.finalize / T. Yilmaz / result#2` with the JSON detail;
* the new-order form is usable at 780 px (label field 211 px after the flex fix).

Production run (`NODE_ENV=production`, port 4999, fresh DB):
`{"ready":true,"migration":3}` · login `200` with `Secure; HttpOnly` · chart `403
password_change_required` · password change `200` · re-login `200` · `0 patients (none seeded)`.

## Bugs this phase found in its own work

1. **A wrong "current password" logged the user out.** The error handler cleared the session
   cookie on *any* 401; the change-password route legitimately returns 401 for a bad current
   password. Now only dead-session codes clear the cookie.
2. **The `lab` role was rejected by a CHECK constraint** written in v1. Caught by the seed
   failing on a fresh database. Since nothing had shipped, v1 was corrected rather than layering
   a table rebuild on top; the migration file says so.
3. **`1fr` collapsed the order-name field to 0 px** in the 780 px chart column. Replaced with a
   wrapping flex row; the field now measures 211 px.
4. Six of my own test bugs (helper overwriting an explicit CSRF header, `app.db.close()` after
   the server closed it, `billing` used as a role that the seed never creates, a log-noise flag
   that was passed to the wrong place).

## What phase 5 should be

1. **MFA (TOTP)** — the one security gap left, and it changes the login flow, so do it before
   more screens depend on the session shape.
2. **HL7 v2 inbound (MLLP)** — admissions and results from ward systems; the schema already has
   the `clinical_order`/`result` shape to receive them.
3. **Electron shell** with the vault passphrase moved to `safeStorage`.
4. **Arabic RTL** — the mission is bilingual; every new screen from here on should be built with
   logical CSS properties so RTL is a switch, not a rewrite.

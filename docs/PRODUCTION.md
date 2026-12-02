# Running VH in production

Everything below is verified on this workstation with the commands shown. The stack has **no
runtime dependencies** — Node 22+ is the only prerequisite, so a deployment is a file copy.

## 1. Configure

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `NODE_ENV` | yes | — | `production` enables the safety checks below |
| `VH_DB` | yes | `data/vh.prod.db` | SQLite file; put it on local disk, not a network share |
| `VH_KEY_PASSPHRASE` | **yes** | — | wraps the provider-key vault; without it startup is refused |
| `VH_COOKIE_SECURE` | yes (defaults on) | `1` in production | must stay on behind TLS |
| `PORT` / `VH_HOST` | no | `8080` / `127.0.0.1` | bind address for the app server |
| `VH_TRUST_PROXY` | no | `0` | set to `1` only behind a reverse proxy you control |
| `VH_PROVIDER` / `VH_MODEL` | no | `deepseek` | which AI provider the assistant uses |
| `VH_LOG_LEVEL` | no | `info` | `debug`…`error`, JSON lines to stdout |

Startup **refuses** to run when: `VH_KEY_PASSPHRASE` is missing, `VH_COOKIE_SECURE=0`, `VH_DEV`
is set, or the port is invalid. That behaviour is deliberate and tested (`refusal exit=78`).

## 2. First run

```bash
# production never seeds demo data — create the first account explicitly
node scripts/create-user.mjs --username admin --name "System Administrator" --role admin
# ^ prints a generated password ONCE; the account must change it at first sign-in

NODE_ENV=production VH_DB=/srv/vh/vh.db VH_KEY_PASSPHRASE='…' node start.mjs
```

Nothing else seeds the database: a fresh production install has **zero patients** (verified:
`chart after: 200 0 patients (none seeded)`).

## 3. TLS

Terminate TLS in front of the process (nginx, Caddy, IIS ARR) and keep the app on loopback:

```
server {
  listen 443 ssl;
  server_name vh.example.org;
  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }
}
```

Then set `VH_TRUST_PROXY=1` so the per-IP throttle sees real client addresses. Without TLS,
leave `VH_COOKIE_SECURE=0` **only** for loopback testing.

## 4. Backups

```bash
node scripts/backup.mjs --keep 14
```

`VACUUM INTO` produces a transactionally consistent copy while the server runs; the script then
re-opens the copy, runs `pragma integrity_check` on it, records a SHA-256 manifest and a JSON
sidecar, and prunes old copies it created. Verified output: `integrity: ok`, `schemaVersion: 3`.

Restore is a file copy into `VH_DB` while the server is stopped. The WAL is checkpointed on
graceful shutdown, so stop the service first.

## 5. Operations

* **Signals**: `SIGTERM`/`SIGINT` → stop accepting, checkpoint WAL, close the DB, exit 0.
* **Readiness**: `GET /api/ready` → `{ready:true, migration:3}`; use it for the load-balancer
  probe and for post-deploy checks.
* **Logs**: one JSON line per request with method, path, status, duration and actor id. No query
  strings, no request bodies, no patient names. Failures ≥500 log a 4-line stack excerpt.
* **Audit**: `audit_event` is append-only at the database level; the "Audit" button in the UI
  shows the newest 200 rows to any role with `audit.read`.

## 6. What is still missing before real clinical use

| Gap | Why it blocks | Suggested next step |
|---|---|---|
| No MFA | a stolen password is a full session | TOTP enrolment + recovery codes |
| No password reset by email | admin reset only, via CLI or the admin account | SMTP + signed single-use tokens |
| No CSRF on login itself | login is the only unauthenticated POST; bounded by rate limit | add a pre-session token if a proxy starts caching |
| Per-IP throttle is in-process | a multi-instance deployment multiplies the limit | move the counter to Redis or the DB |
| No HL7/DICOM endpoints | required to talk to ward and imaging systems | MLLP listener + DICOM C-STORE |
| No encryption at rest | the SQLite file is readable by anyone with the disk | SQLCipher or OS-level volume encryption |
| No i18n/RTL | the mission is Arabic + English | `dir="rtl"` layout and locale files |

Those are the honest blockers. None of them is hidden behind a "production-ready" label here.

# SERVER-001 — VH Server Edition master blueprint (S0)

**Mission:** VH-SERVER-INIT-001, phase S0 (inspection, architectural investigation, blueprint documentation only)
**Date:** 2026-12-15
**Baseline inspected:** `master` at `8b7c3291965ede8a78cd5a4cf37d1a45d76b206d`; product code identical to benchmark `658c38f`
**Machine-readable companions:**
- `docs/server-sv-matrix.json` — SV-01…SV-22 classification, evidence, required changes, acceptance criteria, stage
- `docs/baseline/server-s0-baseline.json` — repository, schema, test, gate, performance, packaging and HM7 facts captured during this pass

**S0 changes made:** documentation only (three files above). No application code, schema, migration, database row, configuration, packaging or git state was changed. No service was exposed. No dependency was installed.

---

## 0. S0 verdict

**Verdict: PASS (blueprint complete).**

The existing VH codebase is a single, coherent Node application whose business core (schema, services, authorization, transactions, audit, API router, web UI) is already server-shaped and shared with the Electron desktop shell. It can carry a Server Edition without a second application or a new framework. What is missing is almost entirely the *operational shell around the core*: production launch mode, TLS/network policy, department/hospital scoping, a job runner, a server-grade document/backup story, monitoring, service supervision, packaging and independent verification at networked scale.

Three baseline facts must be read before planning S1:

1. **The acceptance gate is currently FAILED at HEAD.** Queue 13: 12 marked `verified` are `REJECTED` because their recorded evidence build `2e8e62635502eba7` differs from the current tree hash `69225667831d69f2` (114 files). Cause: the shipped-hash walker hashes `.mjs/.js/.cjs/.sql/.html/.css/.json` across the tree, and commit `8b7c329` changed `scripts/mission-25.mjs` (test-instrument `--ramp` option) plus recorded TEST-005 evidence. Product code did not change. `B08` is also open. The baseline suite is green: **53/53 suites, 638/638 assertions** (`docs/baseline/test-results.json`, run 2026-12-14).
2. **Development database `data/vh.db` is at schema v42 (129 tables); the source tree is at v51 (fresh migrate: 142 tables, 76 triggers, 126 indexes).** Migrations are forward-only and run at startup. Any server going live must not start on that stale file without an explicit snapshot and migration run.
3. **The deployed Windows package `F:\VH-portable-test` is a desktop development-mode build.** `desktop/main.cjs` spawns the bundled Node runtime running `dev.mjs` with `VH_COOKIE_SECURE=0`, and `resources\app\data\` contains `dev.vault` and `dev-credentials.txt`. It is a local desktop deliverable, not a server distribution and must never be exposed to a network.

**Readiness for S1: conditional GO.** After the security-sequencing amendment (§18), S1 means **Shared-core security remediation** (all INHERITED-CORE findings on P0 controls — see §18.4 and `docs/VH-SEC-BASELINE-001.md`) and no server networking may start before S1 is verified complete. S1 can begin once the owner confirms the decisions in §16.2 — chiefly the hospital isolation model for S2 (recommended: one database and one server instance per hospital), the TLS termination model for S3, the server package target(s), how the stale evidence/gate-hash policy is handled, and the S1 scope boundary.

---

## 1. Actual architecture inventory (deliverable 1)

### 1.1 Repository baseline

| Item | Fact | Evidence |
|---|---|---|
| Path | `C:\Users\tariq\Documents\VH` | working tree |
| Branch | `master` | `git branch` |
| HEAD | `8b7c3291965ede8a78cd5a4cf37d1a45d76b206d` | `git rev-parse HEAD` |
| Working tree | clean (0 porcelain lines) | `git status --porcelain` |
| Remotes | none | `git remote -v` |
| Benchmark commit | `658c38f` is an ancestor of HEAD | `git merge-base --is-ancestor` |
| Commits since benchmark | `182fb7b` (TEST-005 record), `8b7c329` (harness `--ramp`) | `git log 658c38f..HEAD` |
| Files changed since `658c38f` | `docs/baseline/pressure-100{,-verify}.json`, `docs/baseline/pressure-100.md`, `scripts/mission-25.mjs` | `git diff --stat 658c38f HEAD` |
| Product code changed since `658c38f` | **none** (`server/`, `db/`, `web/`, `desktop/` untouched) | same |

### 1.2 Technology and versions

| Layer | Technology | Evidence |
|---|---|---|
| Runtime | Node `>=22.5` (`package.json engines`); measured host Node `v22.23.5` | `package.json`, `docs/baseline/pressure-100.json` |
| Runtime dependencies | **zero** — `node:sqlite`, `node:http`, `node:net`, `node:crypto`, `global fetch` only | `AGENTS.md`, `package.json` |
| Database | SQLite through `node:sqlite` `DatabaseSync`, WAL, `foreign_keys=ON`, `busy_timeout=5000` | `db/lib.mjs` |
| Frontend | Vanilla ES modules + CSS, served by the same HTTP server, CSP `script-src 'self'` | `web/index.html`, `web/app.js` (1,740 lines), `web/departments.js` (2,368 lines), `web/boot.js` |
| Desktop shell | Electron `31.7.7`; `electron-builder 24.13.3` (devDependencies only) | `package.json`, `desktop/main.cjs` |
| Server modules | 45 `.mjs` files, 12,296 lines; router `server/index.mjs` 2,661 lines / 145 KB | tree count |
| Schema | 51 migrations `db/schema/v1.sql`…`v51.sql`; fresh DB = 142 tables, 76 triggers, 126 indexes | temp DB migrated read-only |
| Package version | `0.4.0-h`, main `desktop/main.cjs` | `package.json` |

### 1.3 Entry points and process management

| Entry | Purpose | Notes |
|---|---|---|
| `dev.mjs` | Development launcher on `127.0.0.1:4173` | Starts AI mock provider, creates `data/dev.vault`, seeds demo DB, writes `data/dev-credentials.txt`, calls `createServer({ exposeDevAccounts: true, allowInsecureConfig: true })`, optional MLLP via `VH_MLLP_PORT` |
| `start.mjs` | Production server entry | `createServer()` (asserts config), disk-encryption preflight via `diskEncryptionStatus`/`evaluateDiskPolicy` (exits 78 if unsafe), HTTP listen on `config.host:config.port`, optional MLLP listener, SIGINT/SIGTERM graceful stop (10 s hard timeout), `uncaughtException` logs and exits 1 |
| `scripts/serve.mjs` | Bare launcher for load tests | No mock, no credential rewriting; several instances can share one DB file for lock testing |
| `server/index.mjs` direct run | Self-start when run as main script (or `VH_SERVE=1`) | Minimal listen + signal handling |
| `desktop/main.cjs` | Electron shell process owner | Picks free loopback port from 4173, resolves data dir (`VH_DATA_DIR` or `%LOCALAPPDATA%\VH Hospital Manager\data`), spawns bundled Node (`resources/node/node.exe` when packaged, else `VH_NODE`/`node`) with `dev.mjs`, `VH_COOKIE_SECURE=0`, `VH_DB`, `VH_DOCUMENTS_DIR`; `BrowserWindow` sandboxed (`nodeIntegration:false`, `contextIsolation:true`, `sandbox:true`, `webviewTag:false`), preload exposes only `vhShell` version strings; blocks navigation outside loopback; single-instance lock; optional `VH_CAPTURE`/`VH_VERIFY` harness hooks |

**Key finding:** the production entry (`start.mjs`) is **not** what the Electron package runs. The packaged desktop deliberately runs `dev.mjs`. A Server Edition must make deployment mode explicit rather than inheriting the desktop's defaults.

### 1.4 Server module map

| Domain | Modules |
|---|---|
| Router / HTTP | `server/index.mjs`, `errors.mjs`, `failpoint.mjs`, `config.mjs`, `log.mjs`, `diskcheck.mjs` |
| Auth / identity | `auth.mjs`, `mfa.mjs`, `secrets.mjs`, `administration.mjs` |
| Patient / clinical | `patients.mjs`, `clinical.mjs`, `orders.mjs`, `nursing.mjs`, `wards.mjs`, `nurse-requests.mjs`, `checkins.mjs`, `treatmentplans.mjs`, `materials.mjs`, `biometrics.mjs` |
| Laboratory / imaging | `lab.mjs`, `catalogue.mjs` |
| Pharmacy / stock | `pharmacy.mjs`, `stock.mjs`, `stock-locations.mjs`, `stocktake.mjs`, `returns.mjs`, `procurement.mjs` |
| Billing / finance | `billing.mjs`, `finance.mjs`, `banking.mjs`, `payables.mjs`, `credits.mjs`, `gl.mjs`, `gl-sync.mjs`, `gl-recon.mjs`, `company.mjs`, `insurance.mjs`, `optical.mjs` |
| Communication / work | `comms.mjs`, `tasks.mjs`, `scheduling.mjs`, `reports.mjs`, `forms.mjs` |
| Integration | `hl7/parser.mjs`, `hl7/ingest.mjs`, `mllp.mjs`, `ai.mjs` |
| Data | `db/lib.mjs`, `db/tx.mjs`, `db/seed.mjs`, `db/schema/v1..v51.sql` |
| Files/documents | `catalogue.mjs` (`saveDocument`/`readDocument`), default `data/documents` or `VH_DOCUMENTS_DIR` |

The router exposes **111 distinct literal `/api/...` path checks plus regex-parameterised routes**, all in one request handler that resolves `const actor = requirePermission(db, req, '<perm>')` per route. API traffic is the only server-to-world interface besides optional MLLP and static files from `web/`.

### 1.5 Database initialisation and connection lifecycle

- `openDb(file)` in `db/lib.mjs` creates one `DatabaseSync` connection per process, sets `journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`.
- `migrate(db)` creates `schema_migration`, reads every `vN.sql` not yet applied, and runs each file in its own `begin`/`commit` inside a try/rollback. v1 inserts its own row; later files get a row inserted by the migrator. Migration runs automatically inside `createServer()`.
- `withTx(db, fn)` in `db/tx.mjs` is the only transaction boundary: `begin immediate`, commit, rollback on throw; re-entrant through `SAVEPOINT` using a per-connection depth WeakMap. Every mutation and its audit row are written inside the same transaction.
- Seeding: `createServer` calls `seed(db)` unless `production` is true or `seedDb: false`. Production starts with zero patients.
- Shutdown: `createServer().close()` stops HTTP, runs `pragma wal_checkpoint(TRUNCATE)`, closes DB. `start.mjs` signal handler closes HTTP and exits after 10 s; `dev.mjs` calls `app.close()` then `app.db.close()`.
- `server/index.mjs` returns `{ server, db, credentials, config, log, close }` so tests and harnesses embed the server in-process (pressure harness does exactly this).

### 1.6 Configuration and environment handling

`server/config.mjs` `loadConfig(env)` validates once at startup:

| Variable | Default | Meaning |
|---|---|---|
| `NODE_ENV` | — | `production` activates safety checks |
| `PORT` | `8080` prod / `4173` dev | Listen port |
| `VH_HOST` | `127.0.0.1` | Bind address |
| `VH_DB` | `data/vh.prod.db` prod / `data/vh.db` dev | SQLite file |
| `VH_KEY_PASSPHRASE` | required in production | Encrypts vault/TOTP/biometric secrets |
| `VH_COOKIE_SECURE` | on in production | Secure cookie flag |
| `VH_TRUST_PROXY` | off | Trust `X-Forwarded-For` from a controlled reverse proxy |
| `VH_SESSION_TTL_MS` | 8 h | Absolute session lifetime |
| `VH_LOG_LEVEL` | `info` prod / `debug` dev | Logger threshold |
| `VH_DEV` | on outside production | Exposes development sign-in helpers |
| `VH_ALLOW_UNENCRYPTED_DISK` | off | Override for disk-encryption policy (logged as override) |
| `VH_MLLP_PORT` / `VH_MLLP_HOST` | unset / `127.0.0.1` | Optional HL7 MLLP listener |
| `VH_DOCUMENTS_DIR` | `data/documents` under repo root | Document blob directory (set by Electron; not read by `config.mjs` but read in `catalogue.mjs`) |
| `VH_VAULT` / `VH_PROVIDER` / `VH_MODEL` / `VH_BASE_URLS` | provider defaults | AI assistant configuration |

Production refusal conditions: missing `VH_KEY_PASSPHRASE`, `VH_COOKIE_SECURE=0`, `VH_DEV` set, invalid port, trust-proxy without secure cookie. `start.mjs` additionally refuses to serve when volume encryption cannot be proven (`on` required; `unknown` is unsafe) unless explicitly overridden.

### 1.7 Logging, health and observability present

- `server/log.mjs`: JSON-lines to stdout/stderr; one `http` line per request (`method`, `path` without query, `status`, `ms`, `actor`); errors ≥500 also logged in the handler with 4-line stack excerpt.
- `GET /api/ready` (unauthenticated): `{ready, db, migration}`; 503 on DB error.
- `GET /api/health`: `ok`, AI provider metadata, and row counts only when authenticated.
- Startup disk-encryption policy log line.
- No metrics endpoint, no file sink/rotation, no alerting, no background sampler. `VH_LOG_DIR` is passed by Electron but the logger ignores it; Electron captures the child's stdout/stderr into `logs/vh-electron.log`.

### 1.8 Test infrastructure and regression registry

- Suite registry `scripts/suite-registry.mjs`: **53 suites** across AI, auth, MFA, security, orders, HL7, parity-c4, pharmacy, billing, finance, stock, scheduling, zone, insurance, wards, nursing, lab, forms, registration, tasks, comms, reports, stocktake, returns, credits, general ledger, gl sync, company, medical A–K, optical, dispensing, banking, payables, procurement, exports, deposits, credits, revenue integrity, api, atomicity, harness verdict, etc.
- Runner `scripts/run-tests.mjs` (`npm run test:report`) runs each suite with `node`, parses `N/N passed` variants, records `docs/baseline/test-results.json`, treats unparsed/missing suites as failures and checks registry integrity. Latest recorded run: **2026-12-14, 53/53 suites, 638/638 assertions, allGreen true**.
- Note: `package.json` `"test"` is an older hardcoded chain of 22 suites and does not match the registry — the aggregator is the authority.
- `scripts/acceptance-gate.mjs` (`npm run gate`): computes shipped build hash (114 files), validates queue `docs/requirements.json` (13 ids, 12 verified, 0 waived, 1 open = B08), requires green suite in `test-results.json`, evidence `docs/evidence/<ID>.json` with matching build hash, recorded harness scenario present in `desktop/verify.cjs`, and baseline integrity. Current result: **GATE FAILED** — B08 open and 12 evidence files stale (build mismatch described in §0).
- Packaged verification: `desktop/verify.cjs` with 28 named scenarios driven inside the Electron window; `scripts/reverify-all.mjs` runs 22 scenario passes against `F:\VH-portable-test` and re-stamps requirement evidence (`FIN-01/02`, `MED-01..03`, `GUI-01..06`, `B07`, `HM7-03…36`). Evidence directory holds 42 files.
- Transactional failure injection: `server/failpoint.mjs` + `test/atomicity-test.mjs` (13 injected-failure scenarios). Load harness `scripts/mission-25.mjs` with invariant verifier `scripts/verify-stress.mjs`.

### 1.9 Existing documentation and its true state

| Document | Status |
|---|---|
| `AGENTS.md` | Current standing contract: zero runtime dependencies, security never weakened, `withTx` for all mutations, money in integer cents, append-only trails, evidence-not-assertion gate rules |
| `docs/PRODUCTION.md` | Current-ish deployment guide: env vars, first-run create-user, reverse-proxy TLS example, backup command, readiness, gaps table. Written when schema was v3 (`migration: 3` example) |
| `docs/SECRETS.md` | Current secrets inventory (passwords, sessions, CSRF, TOTP plaintext note, recovery codes, MFA challenges, AI vault, passphrase, demo creds, OS volume key) |
| `docs/ADR-001-database.md` | SQLite-vs-PostgreSQL decision with measured capacity; status "proposed" (owner approval required before any migration) |
| `docs/PERF.md` | PERF-01 budgets and async scrypt fix |
| `docs/parity.json`, `docs/PARITY.md`, `docs/parity-score.json` | Consistent: **42.5% weighted parity (28.5/67)** — MATCHED 5, ENHANCED 6, PARTIAL 35, MISSING 21, UNVERIFIED 0, BLOCKED 0 |
| `docs/original-requirements.json` | 59 executable HM7 backlog rows: in_progress 33, open 25, accepted 1 |
| `docs/requirements.json` | Mandatory corrective queue, 13 ids; B08 open; evidence currently stale |
| `docs/TASK-STATE.md` | **Stale**: header says schema v27 / 29 suites / parity 27.61%; tail contains newer notes but header never updated. Do not use its summary table as baseline |
| `docs/PRODUCT-STATUS.md` | **Stale**: says schema v29 / 32 suites / build `31ac4defdfa8341c`; useful narrative but numbers superseded |
| `docs/MASTER-PLAN.md` | Frozen at 2026-11-28 / schema v11; historical phase ledger only |
| `docs/CERTIFICATION.md` | CBC-01 capacity thresholds and corrected P10 verdict (40 workers certified) |
| `docs/BACKUP-RECOVERY-REGISTER.md` | Early restore drill log (P8–P11-00); gaps recorded: backups unencrypted, no off-host copy, RTO unmeasured |
| `docs/hm7/RECON-001-ORIGINAL-SPECIFICATION.md` | Latest REA/RE construction record (13 Dec, baseline `1724249`); 11 assemblies inventoried, forms grammar and 86 report templates recovered, runtime capture blocked |
| `docs/evidence/`, `docs/baseline/` | Stamped harness evidence and measurement files; baseline JSONs for capacity, pressure, stress, restore, perf |

**Documentation drift is itself a material finding:** two headline docs understate the tree by 22–24 schema versions and 21–24 suites. Any planning input must come from the live tree and `docs/baseline/test-results.json` until those docs are corrected.

### 1.10 Packaging and deployed state

- Build config in `package.json`: `electron-builder --win dir --publish never` → `F:\VH-dist\win-unpacked`; portable/NSIS installer configured but code-signing fails (`winCodeSign` symbolic-link privilege error), so the unpacked directory is the delivery vehicle.
- `extraResources` bundles Node from `F:/VH-runtime/node` to `resources/node`.
- Deployed copy `F:\VH-portable-test` contains `resources/app/` with `ai`, `db`, `desktop`, `scripts`, `dev.mjs`, `package.json`, `README.md` (observed listing head) and a `resources/app/data/` folder containing `dev.vault` and `dev-credentials.txt` written by `dev.mjs` (its `cwd` is the app root). No server package or Linux artifact exists.

---

## 2. Current baseline and evidence references (deliverable 2)

| Baseline dimension | Value | Evidence artifact |
|---|---|---|
| Git baseline | `master` @ `8b7c329`, clean, no remote; `658c38f` ancestor; only 4 harness/doc files differ | `docs/baseline/server-s0-baseline.json` |
| Functional regression | 53/53 suites, 638/638 assertions green (2026-12-14) | `docs/baseline/test-results.json` |
| Requirement gate | FAILED: 12 verified stale (build `2e8e6263` vs current `69225667`), B08 open | gate stdout captured in baseline JSON |
| Schema | source v51; fresh 142 tables / 76 triggers / 126 indexes; dev DB at v42 / 129 tables | baseline JSON |
| Packaged graphical evidence | 12 requirement evidence files stamped to build `2e8e6263`; 42 evidence files total; 28 harness scenarios, 22 re-stamp runs | `docs/evidence/*.json`, `desktop/verify.cjs`, `scripts/reverify-all.mjs` |
| Parity | 42.5% (28.5/67) | `docs/parity-score.json`, `docs/PARITY.md` |
| Original backlog | 59 rows (33 in_progress, 25 open, 1 accepted) | `docs/original-requirements.json` |
| Load / TEST-005 | 100 sessions × 60 min loopback, 60,027 actions, 0 faults, P95 181 ms, 23/23 invariants | `docs/baseline/pressure-100.{md,json}`, `pressure-100-verify.json` |
| Capacity P10 | 40 workers certified; 80/160 degraded; 320 not certified (31 client failures); flat ~83–87 req/s | `docs/ADR-001-database.md`, `docs/CERTIFICATION.md`, `capacity-*.json` |
| Restore | Early drills only (P8, P11-00) | `docs/BACKUP-RECOVERY-REGISTER.md`, `restore-verification*.json` |
| HM7 evidence | 11 assemblies, forms grammar, 86 report templates; runtime capture blocked | `docs/hm7/*`, `docs/evidence/hm7-*.json` |

---

## 3. SV-01 … SV-22 gap matrix (deliverable 3)

Status vocabulary: **EXISTING**, **PARTIAL**, **MISSING**, **UNVERIFIED**, **BLOCKED**. Full machine-readable records (existing implementation, evidence, source files, symbols, required changes, dependencies, security/data-integrity implication, measurable acceptance criteria, stage) are in `docs/server-sv-matrix.json`.

### 3.1 Summary

| ID | Domain | Status | Stage | Headline gap |
|---|---|---|---|---|
| SV-01 | Existing architecture discovery | **EXISTING** | S0 | none; blueprint awaiting owner review |
| SV-02 | Independent headless server runtime | **PARTIAL** | S1 | `start.mjs` works but no service wrapper/mode separation; packaged path uses `dev.mjs` |
| SV-03 | Shared desktop/server architecture | **PARTIAL** | S1 | one core exists, but deployment mode implicit; no remote-client mode or production desktop mode |
| SV-04 | Secure network connectivity | **PARTIAL** | S2 | HTTP in-process; TLS proxy contract untested; no HSTS/firewall/MLLP hardening |
| SV-05 | Central identity and sessions | **PARTIAL** | S2 | local users, MFA, hashed sessions exist; no rotation/idle timeout/admin revoke/persistent throttle; TOTP plaintext |
| SV-06 | Role, department, resource authorization | **PARTIAL** | S3 | role permissions enforced per route; no department/patient-level scope, break-glass or full matrix test |
| SV-07 | Application and API security | **PARTIAL** | S2 | strong per-route controls; no SAST/SCA/DAST/fuzz, no schema validation layer, dev artifacts in packaged build |
| SV-08 | Database transactions and concurrency | **PARTIAL** | S1 | strong proven core; no single-writer lock, retry/telemetry, pre-migration snapshot, checkpoint policy |
| SV-09 | Hospital isolation and tenant boundaries | **MISSING** | S3 | zero hospital/tenant columns; no instance identity guard; model decision needed |
| SV-10 | Central document and image storage | **PARTIAL** | S4 | content-addressed local disk works; not in backups, no quotas/scanning/central abstraction; no pixel/DICOM |
| SV-11 | Real-time department communication | **PARTIAL** | S4 | threads/messages with polling only; no push/real-time transport, alerts or attachments |
| SV-12 | Reliable background jobs | **MISSING** | S4 | no scheduler/queue/worker; GL sync, backups, cleanup depend on external callers |
| SV-13 | External medical integrations | **PARTIAL** | S7 | HL7 v2 inbound MLLP only (plaintext, unauthenticated); no DICOM store, outbound HL7, analyzers, FHIR |
| SV-14 | Workstations, printing and devices | **PARTIAL** | S7 | browser print/CSV and simulated biometrics only; no device bridge, scanners/labels/barcodes/certified reader |
| SV-15 | Hospital and server administration | **PARTIAL** | S5 | CLI user creation + scattered admin endpoints; no admin console, server status, first-run UI or backup control |
| SV-16 | Monitoring, logs, metrics and alerts | **PARTIAL** | S5 | JSON request logs + ready/health; no metrics, rotation, alerting or job/backup visibility |
| SV-17 | Backup, restoration and DR | **PARTIAL** | S6 | VACUUM INTO + verify + manifest works; documents omitted, unencrypted, unscheduled, no current restore drill; owner set D7 RPO ≤ 1 h / RTO ≤ 4 h (unmeasured) |
| SV-18 | Installation, migration and updates | **PARTIAL** | S6 | 51 transactional forward migrations; no server install, service, update/rollback, clean-machine evidence; dev DB stale |
| SV-19 | Performance and scalability | **PARTIAL** | S8 | TEST-005 proves 100 loopback sessions in-process; 200-employee in-process probe at `4d10441` fails at 200 (9.07% transport faults, P95 7.7 s, 23/23 invariants); full networked/browser TEST-006 still pending |
| SV-20 | Security certification | **MISSING** | S8 | internal suites only; no ASVS record, continuous checks, fuzzing or independent penetration test |
| SV-21 | Operational reliability and resilience | **PARTIAL** | S5 | graceful stop/atomicity/WAL exist; no supervisor, lock, crash drill, maintenance mode or runbook execution |
| SV-22 | Final server distribution | **MISSING** | S8 | only a Windows desktop Electron build (dev-mode); no server package, Linux artifact, signing or release pipeline |

### 3.2 Domain detail

Each block states: **Status** · existing evidence · required changes · dependencies · security/data-integrity implication · acceptance · stage. (`docs/server-sv-matrix.json` carries the same data plus source files and symbols.)

**SV-01 Existing architecture discovery — EXISTING**
- Evidence: this blueprint, baseline JSON, git/tree/schema/test/gate inspection.
- Required: owner review. Documentation debt in `TASK-STATE.md`/`PRODUCT-STATUS.md` noted; no code change.
- Acceptance: SV-01…SV-22 evidence-backed; baseline reproducible.

**SV-02 Independent headless server runtime — PARTIAL**
- Existing: `start.mjs` headless, production assertions, disk-encryption preflight, signals, optional MLLP; `scripts/serve.mjs`.
- Required: explicit deployment mode; OS service (Windows Service + systemd), service account, auto-start; production data-dir contract; startup self-check that works for non-elevated service accounts; version/build endpoint; remove `dev.mjs` from every non-dev path.
- Depends: SV-18, SV-21, SV-03.
- Security: packaged desktop currently runs dev-mode (mock AI, exposeDevAccounts, insecure cookie). Disk check returns "unknown" without elevation → production refuses start; service account must be handled deliberately.
- Acceptance: headless start from clean machine under service account; `dev-accounts` and `dev-login` 404; graceful stop + identical restart; service auto-restart after kill.
- Stage: S1.

**SV-03 Shared desktop/server architecture — PARTIAL**
- Existing: same router, services, schema, UI; Electron spawns the same server; zero runtime deps.
- Required: deployment mode in config (`local-desktop` / `server-headless` / `remote-client`); production desktop mode; remote-client Electron policy (server URL, CSP, navigation guard); separate manifests; cross-mode smoke tests. Services untouched.
- Depends: SV-02, SV-04.
- Security: prevent desktop dev entry running against real patient data; single source of truth preserved.
- Acceptance: same service suite in both modes; identical audit rows for scripted journey in desktop-local vs server+browser; no duplicated business logic.
- Stage: S1.

**SV-04 Secure network connectivity — PARTIAL**
- Existing: configurable bind/port; documented reverse-proxy TLS contract; secure cookie; trustProxy; CSP/XFO/nosniff/COOP/referrer/permissions headers; app never listens publicly by default.
- Required: owner decision TLS option (recommended: mandatory reverse proxy, documented contract) + certificate renewal + HSTS at edge; bind/firewall matrix; request timeout/size at edge; MLLP TLS/source restriction; network negative tests.
- Depends: SV-02, SV-20.
- Security: all app traffic is plaintext HTTP in-process; confidentiality rests on an external proxy not yet specified or tested. MLLP accepts unauthenticated plaintext on loopback.
- Acceptance: HTTPS-only access with valid cert/HSTS; cookies Secure; spoofed XFF rejected; firewall/port matrix; MLLP allowlisted; evidence recorded.
- Stage: S2.

**SV-05 Central identity and sessions — PARTIAL**
- Existing: `app_user`, scrypt N=16384, 12-char minimum, `auth_session` SHA-256 token hashes, 8 h TTL, revoke on logout/change/reset, TOTP + 10 recovery codes, 5-attempt/15-min per-IP throttle, must-change-password, admin reset, CLI create-user; tests 24/24 + 18/18.
- Required: directory integration decision (local vs LDAP/AD/SSO); session rotation, idle timeout, admin session list/revoke, expired-session cleanup; persistent lockout; encrypt TOTP secrets; MFA policy by role; password policy/self-service reset decision; hospital/instance identity.
- Depends: SV-06, SV-09, SV-15.
- Security: local identity only; throttle is in-memory per process; TOTP stored plaintext base32; dev-login bypass exists when `exposeDevAccounts` true.
- Acceptance: suite coverage in server mode; no plaintext secrets; admin revoke; automatic expiry cleanup; brute-force resistance beyond single-process memory counter.
- Stage: S2.

**SV-06 Role, department and resource authorization — PARTIAL**
- Existing: 7-role `ROLE_PERMISSIONS` + `staff_profile.profile`, per-route `requirePermission`, thread membership, stock location access, report `read_roles`; suites assert allow/deny on touched routes.
- Required: hospital/department entity and scope; data/versioned role definitions with explicit default; patient/resource-level authorization with break-glass + reason + audit; admin UI for user/role/department; consolidated role × route authorization matrix suite.
- Depends: SV-05, SV-09.
- Security: any `patient.read` holder can open any patient; no department/care-team boundary; denial auditing is not uniform.
- Acceptance: matrix suite covers every route with allow & deny; cross-department denial proven; break-glass audited; no client-supplied actor identity.
- Stage: S3.

**SV-07 Application and API security — PARTIAL**
- Existing: security headers + CSP, double-submit CSRF on all but 3 pre-session routes, parameterised SQL, body limits, upload MIME allowlist/2 MB/SHA-256 verify, append-only triggers, integer cents, AES-256-GCM vault, disk preflight, internal security suite.
- Required: adopt ASVS matrix; continuous SAST/secret-scan/SCA/DAST/API/business-logic/authz/fuzz; uniform input schema validation; CSP/header review for remote-client mode; remove dev credentials/routes from distributed artifacts; upload malware-scan decision, quotas, content-disposition; denial/admin audit coverage; supply-chain review (Electron 31, bundled Node).
- Depends: SV-20, SV-04.
- Security: no automated static/dynamic verification; packaged desktop currently ships dev credentials + dev vault and dev-mode server config; no malware scan on documents.
- Acceptance: ASVS evidence per item; SAST/secret/SCA green; DAST baseline no highs; fuzz targets stable; artifacts free of dev material.
- Stage: S2.

**SV-08 Database transactions and concurrency — PARTIAL**
- Existing: `withTx` BEGIN IMMEDIATE + SAVEPOINT, audit in same tx, SQL guards (`on_hand >= ?`, paid guard, unique idempotency, optimistic version), append-only triggers, WAL + FK + 5 s busy timeout, failpoint atomicity suite, TEST-005 100 sessions 0 faults/23 invariants, unique constraints on races.
- Required: enforce/document single-writer ownership (local disk only, lock file, no SMB share); busy-timeout retry/backoff policy and lock/busy telemetry; transaction-duration guard and read-only heavy queries outside write tx; WAL checkpoint monitoring + maintenance window; pre-migration snapshot; crash recovery test in service mode; new concurrency tests per mutation.
- Depends: SV-09, SV-17, SV-19.
- Security: strong core; migrations run automatically with no snapshot; multi-process access neither supported nor blocked; remote clients must never touch the DB file.
- Acceptance: startup enforces single-writer/local-disk; lock metrics present; kill -9 under writes → restart → 23/23 invariants; migration refuses without verified snapshot.
- Stage: S1.

**SV-09 Hospital isolation and future tenant boundaries — MISSING**
- Existing: single hospital only; zero tenant/hospital columns in 142 tables; facility profile file; global sequences; no isolation test.
- Required: owner decision — recommended one database + one instance per hospital; explicit hospital/instance ID in config, `/api/health`, audit and backup naming; startup refusal on mismatch; isolation test proving two instances share nothing; ADR; only revisit tenant columns with an engine review if multi-hospital single-DB is ever required.
- Depends: SV-05, SV-06, SV-08.
- Security: a future multi-hospital insert into one DB would mix records with no boundary; documents/backups also unscoped.
- Acceptance: documented model + config/instance identity; startup mismatch refusal; two-instance isolation test; ADR approved.
- Stage: S3.

**SV-10 Central document and image storage — PARTIAL**
- Existing: content-addressed blobs on server-local disk (`VH_DOCUMENTS_DIR`, SHA-256 + ext), `patient_document` metadata, MIME allowlist pdf/jpg/png/txt, 2 MB cap, atomic write 0600, SHA-256 check on read (integrity_failure), duplicate detection, soft delete, audit; imaging metadata + structured reports only.
- Required: include document directory in backup with manifest/hash restore check; storage abstraction with server-owned root, quotas, retention, orphan sweep, disk monitor; streaming/multipart for larger files; malware-scan decision; versioning/folders if policy requires; DICOM decision under SV-13.
- Depends: SV-17, SV-07, SV-12.
- Security: attachments lost on DB-only restore (row present, file 410); no malware scan; no quota; blobs rely on volume encryption.
- Acceptance: backup+restore drill verifies document hashes; orphan/missing audit zero; quota/limit codes; API-only access from browser and desktop.
- Stage: S4.

**SV-11 Real-time department communication — PARTIAL**
- Existing: threads, participants with last-read high-water, append-only messages, membership auth, unread totals, close/admin, audit, UI polling; suite 13/13.
- Required: dependency-free live delivery (SSE + polling fallback; WebSocket only with justification), tested multi-tab/multi-client; operational notifications (critical result/order/stock) with delivery semantics; attachments option; retention policy.
- Depends: SV-12, SV-10.
- Security: membership must be enforced per stream; avoid leaking thread existence; critical-result alerting today is pull-only.
- Acceptance: two sessions receive message without refresh within budget; non-participant gets 403 everywhere; unread correct after reconnect; concurrent-stream load test within budget.
- Stage: S4.

**SV-12 Reliable background jobs — MISSING**
- Existing: none; GL sync manual `POST /api/gl/sync` driven by harness timer; backups manual; reports synchronous; session cleanup/alerts absent.
- Required: durable in-server single-leader job runner (job/run table with idempotency key, lease, attempts, status, audit); jobs for GL sync cadence, session/expiry cleanup, WAL checkpoint/backup schedule, stock expiry alerts, notification dispatch; retry/backoff/dead-letter + alert; graceful shutdown lease release/resume; status on health/metrics.
- Depends: SV-08, SV-16, SV-17.
- Security: GL recognition and backups silently lag without an external caller; job runner must not double-post money (idempotency).
- Acceptance: exactly-once per due job proven with duplicate trigger; GL sync/backup/cleanup run on schedule with no external script; failures visible/retried/audited; interactive P95 unaffected.
- Stage: S4.

**SV-13 External medical integrations — PARTIAL**
- Existing: HL7 v2 inbound MLLP (opt-in, loopback default) ADT A01/A04/A08, ORM O01, ORU R01; strict validation, ACK/NACK, MSH-10 duplicate protection, audit, `system.hl7` user; parser; starter catalogues; AI provider vault integration. No DICOM/FHIR/outbound HL7/analyzer.
- Required: MLLP security (TLS or restricted network, allowlist, credentials decision, connection audit); outbound HL7 if required; DICOM store/worklist/viewer decision; analyzer interface and catalogue content; insurance claim export verification; integration sandbox/replay/monitoring.
- Depends: SV-04, SV-10, SV-12.
- Security: inbound HL7 unauthenticated plaintext; imaging metadata only.
- Acceptance: contract tests per message incl. rejects/duplicates; MLLP allowlisted transport; DICOM synthetic store/retrieve hash-verified; integration events audited/monitored.
- Stage: S7.

**SV-14 Workstations, printing and devices — PARTIAL**
- Existing: browser/Electron UI; `@media print` + CSV export; printable report templates; document picker upload; biometrics service with simulated adapter explicitly uncertified; no barcode/label/scanner/bridge.
- Required: device matrix (supported/simulated/unsupported); bridge contract only where browser cannot reach hardware (label/barcode printers, scanners, biometric reader) with scoped device credentials and server-side authz/audit; print layouts for prescription/invoice/report/label tested on paper sizes; remote-client printing path; shared-workstation session behaviour; scanner import workflow; hardware certification plan.
- Depends: SV-03, SV-10, SV-13.
- Security: bridge must not bypass server authorization or create a second data path; biometric templates stay encrypted server-side; simulated ≠ certified.
- Acceptance: documented matrix with evidence; remote-browser print of four document types; bridge auth/audit tests if built; no hardware certification claim without device test record.
- Stage: S7.

**SV-15 Hospital and server administration — PARTIAL**
- Existing: create-user CLI, user list + password reset endpoint, self-service MFA, facility profile (timezone), audit viewer, external medics, report templates, tariffs, company, GL mappings/periods, wards/beds, stock locations, work hours/holidays; no server admin console.
- Required: admin UI/API for user lifecycle (create/disable/role/MFA reset/revoke sessions), department/ward/facility setup, backup/restore status; server status (version/build, health, disk, jobs, maintenance mode); browser first-run admin bootstrap; startup config validation report; audit query/filter/export.
- Depends: SV-05, SV-06, SV-16, SV-18.
- Security: admin lifecycle relies on CLI/files; server operations invisible to admins; new admin actions need explicit permissions and audit.
- Acceptance: full onboarding/reset/department/health workflow from browser with audit; clean-machine first admin without file editing; admin actions permissioned and audited.
- Stage: S5.

**SV-16 Monitoring, logs, metrics and alerts — PARTIAL**
- Existing: JSON-lines logger, per-request line (method/path/status/ms/actor), error stacks, `/api/ready`, `/api/health`, startup disk policy log, external CPU profiles during pressure runs.
- Required: metrics endpoint (counters, latency histogram, RSS/heap, DB/WAL size, sessions, job status, lock/busy, backup age) in zero-dependency JSON or Prometheus text; file sink + rotation/retention for service mode; request-id correlation; alert thresholds + notification for disk/backup/job/5xx/lockout/override/service-down; liveness vs readiness; log permission/retention/no-PHI check; runbook/dashboards.
- Depends: SV-12, SV-17, SV-21.
- Security: silent failures today (disk full, backup failure, job failure, auth bursts); `VH_LOG_DIR` ignored by logger.
- Acceptance: defined metrics served and documented; staged failure drill fires alerts; logs rotate, restricted, PHI-free; readiness fails/recover with DB.
- Stage: S5.

**SV-17 Backup, restoration and disaster recovery — PARTIAL**
- Existing: `scripts/backup.mjs` VACUUM INTO consistent snapshot, integrity_check on copy, SHA-256 manifest + JSON sidecar with counts/schema version, prune `--keep`; documented stop-copy-verify restore; `verify-restore.mjs`, `checkpoint-verify.mjs`; early drills P8–P11-00.
- Required: include documents + config in backup/manifest/verify; encrypt or protected destination; scheduling/off-host via job runner; retention and RPO/RTO definition + measurement; automated isolated restore drill; evidence distinguishing archive integrity from operational restoration; WAL/PITL limits documented; pre-migration full backup; large-volume restore test.
- Depends: SV-10, SV-12, SV-18, SV-21.
- Security: PHI unencrypted in backups; documents absent; no schedule/off-host; current evidence predates schema v51 and server mode.
- Acceptance: nightly scheduled encrypted backup with DB+documents hashes; isolated restore drill passes integrity/counts/document hashes/smoke; RPO/RTO measured; migration-boundary restore tested.
- Stage: S6.

**SV-18 Installation, migration and updates — PARTIAL**
- Existing: 51 forward-only transactional migrations tracked in `schema_migration`; idempotent startup migrate; production no-seed + create-user; file-copy deployment; Electron unpacked build + bundled Node path.
- Required: server distribution/install for Windows + Linux (service, data dirs, service account, scripts); remove external `F:/VH-runtime` dependency; installer/signing decision; update mechanism + version identity + refuse older binary against newer schema; pre-migration snapshot/dry-run; clean-machine install/upgrade/rollback evidence on both OS families; bring dev DB to v51 as separate maintenance.
- Depends: SV-02, SV-17, SV-22.
- Security: auto-migration without snapshot; per-file commit means a later failing migration leaves an intermediate version; dev DB drift proves version tracking risk; package ships desktop dev-mode app.
- Acceptance: clean VM install both OS; upgrade from previous release snapshot idempotent; rollback restores pre-upgrade DB and serves; version visible via health/admin; installer/signed or explicitly accepted limitation.
- Stage: S6.

**SV-19 Performance and scalability — PARTIAL**
- Existing: mission harness with role journeys, warmup, shared DB, invariants; TEST-005 (100×10/min×60 min) 60,027 actions, 0 transport faults, P50 8.5/P95 180.8/P99 350.2 ms, RSS 262 MB, 20,867 balanced journals, 23/23 invariants, 57.7% idle; P10 capacity 40/80/160/320; PERF-01 budgets pass.
- Required: TEST-006 — 200 concurrent **browser** sessions against separately hosted server over real network + TLS/proxy, latency/interruption, sustained/spike/endurance, seeded large historical DB, document transfer, financial reporting, mixed adversarial traffic, restart/recovery mid-run; preserve P95 < 500 ms and zero transport failures target + invariants; capacity plan per hardware class; backup/migration/GL-sync impact under historical volume; production SLO metrics.
- Depends: SV-08, SV-04, SV-12, SV-20.
- Security/data integrity: TEST-005 certifies in-process loopback backend only, not networked/browser/200-user/large-DB operation; invariants held at all measured levels.
- Acceptance: TEST-006 recorded in docs/baseline with explicit pass/fail; 23/23 invariants after restart/recovery; endurance flat; capacity statement bounded to measured hardware/topology.
- Stage: S8.

**SV-20 Security certification — MISSING**
- Existing: internal suites (secret scan, config gates, auth/MFA, role assertions); no threat model before this document, no SAST/SCA/DAST, no fuzzing, no ASVS record, no external pen test.
- Required: adopt ASVS 4.0.3 applicability matrix with per-item evidence per stage; continuous SAST/secret/SCA/DAST/API/business-logic/authorization/fuzz checks in every stage gate; maintained threat model; independent penetration test on isolated environment with written scope; finding register/retest; dependency/vulnerability response policy; no certification claim without external evidence.
- Depends: SV-04, SV-06, SV-07, SV-19.
- Security: no external assurance today.
- Acceptance: no unverified High/L2 applicable ASVS items in release scope; continuous checks green; external pen test highs/criticals closed and retested; threat model/test plan versioned.
- Stage: S8.

**SV-21 Operational reliability and resilience — PARTIAL**
- Existing: SIGTERM/INT graceful stop + 10 s timeout; `close()` WAL truncate checkpoint + DB close; uncaught exception exit 1; unhandled rejection log; production/disk refusals; WAL crash recovery; failpoint atomicity; pressure invariants; Electron single-instance lock (desktop only).
- Required: supervised service with restart limits + least-privilege account; liveness/readiness wired to service manager/proxy; maintenance/drain mode; crash drill kill -9 under load; disk-full behaviour; server single-instance lock against DB; startup config report + fail-closed; runbook (start/stop/restore/cert renewal/disk expansion/timezone/key rotation); state single-process limitation honestly.
- Depends: SV-02, SV-08, SV-16, SV-17.
- Security: no supervisor → crash stays down; non-elevated disk check refusal looks like crash loop under a service account; kill -9 recovery unproven in server mode; two server processes not locked out.
- Acceptance: auto-restart + healthy; stop drains ≤ 10 s; kill -9 under load → 23/23 invariants, no lost acked writes; second process refuses same DB; runbook executed with timings.
- Stage: S5.

**SV-22 Final server distribution — MISSING**
- Existing: Windows desktop Electron unpacked build only (`F:\VH-dist\win-unpacked` → `F:\VH-portable-test`), bundled Node from external `F:\VH-runtime\node`, portable target configured, installer blocked by winCodeSign; no server/Linux package, no version endpoint.
- Required: server package contents per OS (app tree, bundled Node, service unit, config template, backup/restore scripts, docs), versioned artifacts + checksums (+ signing if available), post-install verification (config, readiness, encryption policy, admin bootstrap), remote-client desktop mode or documented browser-only client, ensure no dev files/vault in artifacts, versioning/support matrix, upgrade/rollback tied to SV-18, final clean-machine acceptance with TEST-006.
- Depends: SV-02, SV-18, SV-19, SV-20.
- Security: current artifact contains dev credentials/vault and runs dev mode; never reuse as server distribution.
- Acceptance: versioned artifacts for both OS with checksums/contents; clean-machine install passes post-install and TEST-006 smoke; no dev files; release notes + verified rollback.
- Stage: S8.

---

## 4. Representative workflows traced through the stack (mission D)

Every write goes: browser `fetch` (cookie `vh_session`, header `x-csrf-token`) → `server/index.mjs` route → `requireCsrf` → `requirePermission(db, req, '<perm>')` (session resolved from `auth_session` hash, role/profile → permissions) → domain service → `withTx(db, ...)` → SQL guarded writes + `audit(db, {...})` inside the same transaction → JSON response with explicit error codes (`401` unauthenticated, `403` not permitted, `404`, `409` business conflict, `422`). Money is integer cents computed server-side.

| Workflow | Route → service → tables/audit | Dependencies and reuse notes |
|---|---|---|
| Authentication / session lifecycle | `POST /api/auth/login` → `auth.login` (rate check, `verifyPassword` async scrypt, lockout) → `auth_session`, `audit_event`; MFA branch returns challenge → `POST /api/auth/mfa/verify` → `completeMfaLogin` (challenge table, recovery codes) → session + CSRF cookies; `GET /api/auth/me` → `resolveSession` (expiry/revocation/last_seen); `POST /api/auth/logout` revokes; password change/reset revoke sessions and clear secrets | Pure server; cookies `HttpOnly`/`SameSite=Lax`/`Secure` per config. Electron just loads the same page. Reusable unchanged; needs session rotation/idle timeout/cleanup adapter in S2 |
| Patient registration and clinical record | `POST /api/patients` → permission `patient.create` → `patients.registerPatient` (server-side MRN from register series, duplicate name+DOB refused with existing MRN unless `patient.override` + reason) → `patient`, `audit_event`; `POST /api/encounters`, notes `/api/encounters/:id/notes` (AI suggestions staged in `ai_suggestion`, accepted by named human into `note`), `GET /api/patients/:id/chart` → `clinical.chartFor` merged timeline | No Electron/local-path dependency. Reusable unchanged. Department/patient scoping needed in S3 |
| Laboratory | `POST /api/encounters/:id/orders` → `orders.createOrder` (catalogue-derived code/label/kind); `POST /api/orders/:id/collect` → `collectSpecimen` (accession sequence, specimen row, append-only `specimen_event`); `POST /api/orders/:id/results` → `addResult` (draft/final/amended revisions, explicit critical low/high, flags); worklist `labWorklist` | Reusable. Analyser/HL7 outbound and DICOM absent (S7) |
| Pharmacy and dispensing | `POST /api/encounters/:id/prescriptions` → `pharmacy.prescribe` (drug catalogue unit, allergy name+class screening, major interaction refused, moderate warned+audited); `POST /api/prescriptions/:id/dispense` → `dispense` (FEFO across non-expired batches, `prescription_dispense`, append-only `dispense_batch` allocations, `stock_movement`, prescription units CHECK, billing reconcile of drug line keyed on dispense id inside the same tx); returns `/api/prescriptions/dispenses/:id/return` (append-only return linked to dispense, disposition restock/quarantine/destroy, allocation back to original lots); `/api/prescriptions/:id/verify` (pharmacy.verify) | No local dependency. Reusable unchanged. Controlled-drug and expiry protections proven by suites |
| Admission and bed assignment | `POST /api/admissions` → `wards.admit` (bed availability, unique occupancy, `admission`, `bed` state, `audit_event`); `/transfer` (free bed target); `/discharge`; nurse requests `/api/nurse-requests/*` → decision permission (`admit.approve`, `prescribe`) then existing service | Reusable. No external dependency. Baseline TEST-005 exercises ward/bed journeys |
| Invoice, payment, financial posting | `POST /api/encounters/:id/invoice` or `POST /api/invoices` → `billing.createInvoice` (`invoice_sequence`, `invoice`, `invoice_line`, `audit_event`); line add/update/remove with `expectedVersion`; `POST /api/invoices/:id/payments` → `takePayment` (idempotency key unique; identical replay returns same payment, differing payload 409; paid guard in SQL; `payment` + `audit_event` + optional shift); `POST /api/payments/:id/refund` → `finance.adjustPayment`; credit notes `POST /api/invoices/:id/credit-notes`; bank deposition `POST /api/bank/deposits` → `banking.depositPatientPayment` tagged to payment (one event, one deposit); ledger posting `POST /api/gl/sync` → `gl-sync.syncLedger` → `postJournal` (`gl_journal`/`gl_journal_line`, event keys idempotent, append-only triggers, balanced journals) | No Electron dependency. **GL sync has no server-side schedule** — the harness/operator drives it (S4 job). Reusable services; job runner + monitoring added |
| Inventory movements | `POST /api/stock/receipt` → `stock.receive` (batch, lot, expiry, cost optional; `stock_movement`), `adjust`, `transfer` via `stock-locations.transfer` (per-location balances, MAIN as remainder), stock-take open/record/post (append-only after post), supplier returns linked to receipt line/batch, credits | Reusable; batch expiry and location invariants covered by medical-G..I suites |
| Document storage and retrieval | `POST /api/patients/:id/documents` → `catalogue.saveDocument` (base64 body, MIME allowlist, 2 MB cap, SHA-256 name, atomic tmp+rename 0600, duplicate check per patient, `patient_document`, audit) ; `GET /api/documents/:id` → `readDocument` (re-hash verify, audit) ; `DELETE` soft delete | Default directory is `repoRoot/data/documents` unless `VH_DOCUMENTS_DIR`; Electron sets LOCALAPPDATA documents dir. **Server must set it explicitly; backups must include it** (S4) |
| Background processing | None in product. GL sync is called by `scripts/mission-25.mjs` timer and by operators; backups are manual `scripts/backup.mjs`; reports synchronous | Absent by design today → SV-12. No Electron dependency |
| Reporting / printing | `POST /api/reports/templates/:id/run` → `reports.runReport` (stored definition, dataset whitelist, validated column/filter/sort keys, `report_run` append-only), `GET …/export.csv`, print via browser `@media print`; operational reports view in `web/departments.js` | Reusable. Printing relies on client browser; remote-client path needs testing (S7) |

**Local/OS dependencies found:** default DB and document paths derive from `repoRoot/data`; `diskcheck.mjs` shells out to `powershell Get-BitLockerVolume` (Windows) or `lsblk`/`findmnt` (Linux) and treats unreadable status as unsafe; Electron spawns `resources/node/node.exe` and sets `VH_COOKIE_SECURE=0`; MLLP binds loopback by default; AI vault path defaults to `%APPDATA%\VH\keys.vault`; seed data and `dev-credentials.txt` written only in non-production (`dev.mjs`).

**Reuse unchanged:** all domain services (`server/*.mjs` business logic), schema/migrations, `withTx`, auth/permission primitives, router structure, reports engine, GL/banking/stock/clinical modules, session/CSRF, backup VACUUM INTO core, gate/evidence methodology, web UI shell.
**Deployment-specific adapters required:** config/deployment mode, data-dir & storage paths, central document backup/inclusion, job scheduler, TLS/proxy edge contract, OS service wrapper/supervisor, instance/hospital identity guard, department scope layer, device/print bridge where needed, MLLP transport hardening, remote-client Electron mode, artifact packaging.

---

## 5. Proposed server architecture (deliverable 4) and diagrams (deliverable 6)

```
                          ┌──────────────────────────────┐
   TB1 Hospital LAN/WAN   │  Browser workstation (Chromium/Edge/Firefox) │
   or VPN                └──────────────┬───────────────┘
                                         │ HTTPS 443 (TLS terminated at edge)
                          ┌──────────────▼───────────────┐
   TB2 Network edge       │ Reverse proxy (nginx/Caddy/IIS) │  HSTS, cert renewal, optional source allowlist
                          │  /api, /, CSV downloads       │
                          └──────────────┬───────────────┘
                                         │ HTTP 127.0.0.1:8080 (loopback only), X-Forwarded-For trusted
   TB3 Server process     ┌──────────────▼───────────────────────────────────────────┐
   boundary               │ VH server process (Node 22+, start.mjs, service account)  │
                          │  router → auth/RBAC → domain services → withTx → audit    │
                          │  job runner (SV-12)  metrics/log file (SV-16)             │
                          │  MLLP listener 127.0.0.1:2575 (optional, network-restricted)│
                          └───────┬──────────────────────┬──────────────────┬────────┘
                                  │ single writer        │ blob files        │ secrets
                    TB4 Storage   ▼                      ▼                   ▼
                     SQLite file (WAL)          documents dir (SHA-256)   vault/env passphrase
                     local encrypted disk       local encrypted disk      OS-protected file
                          │
                          │ VACUUM INTO + file copy (TB5 Backup)
                          ▼
                    protected backup destination (encrypted, off-host copy)
```

Optional connected clients:

```
  Desktop client (remote) ──HTTPS──► edge proxy ──► VH server        (Electron shell as client-only; no local DB)
  Local desktop mode      ──loopback in-machine──► VH server core    (same process family, desktop config, production mode)
  Workstation device      ──USB/COM/HID──► local bridge agent (SV-14) ──HTTPS scoped credential──► VH server API
```

**Trust boundaries:** TB1 client network (untrusted device/browser), TB2 edge proxy (TLS termination, header trust), TB3 server process (authorization, business rules, audit), TB4 storage (DB/blobs/secrets on server disk), TB5 backup store (PHI archive, must be protected), TB6 integration zone (MLLP/analyser network), TB7 internal department/tenant boundary (currently absent — SV-09/SV-06).

### 5.1 Target deployment shape (Windows and Linux)

- **One VH server instance per hospital database** (recommended): Node runtime + app tree + service unit (Windows Service via wrapper or NSSM-equivalent native service / Linux systemd unit), dedicated least-privilege service account, data root containing `vh.db` (local encrypted volume), `documents/`, `logs/`, `config` (facility profile/timezone, port, TLS/proxy expectations, instance id), backup staging. Only loopback HTTP to the proxy; MLLP bound to a restricted interface when enabled.
- **Headless startup:** `start.mjs` in `server-headless` mode; Electron is never part of the server process. Desktop local mode runs the same core under desktop config; remote desktop client is a shell loading the server HTTPS origin.
- **Windows/Linux compatibility:** application code is platform-neutral Node; platform-specific logic is limited to `diskcheck.mjs` (BitLocker/LUKS) and path handling. Linux needs validation of `diskcheck` (`lsblk`/`findmnt` exist on target distro, service account readable), path separators, and service packaging. Windows service account usually lacks elevation → disk check result must be made provable without elevation or explicitly configured with owner-approved encryption policy (without weakening the rule).
- **Storage:** SQLite retained. Remote workstations only ever talk to the API; the SQLite file and document blobs are never shared over SMB/NFS. Document storage stays server-owned; a storage adapter seam is added for future object storage only if required.
- **Background jobs and notifications:** in-process job runner (single leader, SQLite-backed leases) and SSE/polling notification channel; no external message broker or new runtime dependency.
- **Hospital administration:** browser admin console for users/departments/facility/health/jobs/backups; instance identity visible.
- **Future hospital isolation:** explicit instance boundary now (DB, documents, logs, backups, config, instance id); tenant columns only if a future multi-hospital shared database is approved with an engine review.

---

## 6. Shared-core design (deliverable 5)

```
                ┌──────────────────── Shared application core ────────────────────┐
                │  db/schema + migrate   db/tx withTx   audit                     │
                │  auth/RBAC             domain services (clinical/finance/stock…) │
                │  API routes (server/index.mjs)   reports engine   web UI shell    │
                └───────────────┬───────────────────────────────┬──────────────────┘
                                │ deployment adapters (thin)     │
        ┌───────────────────────┼───────────────────┬───────────┴────────────┐
        ▼                       ▼                   ▼                        ▼
  local-desktop mode     server-headless      remote-client (Electron)   workstation bridge
  (dev/prod desktop      (service, TLS edge,  (shell + HTTPS to server,   (device agent, scoped
   config, loopback)      job runner, metrics) policy-guarded)             credential, API only)
```

Rules for the shared core:
1. **No fork.** Both deployment modes run the same `server/index.mjs` + domain modules + schema. Desktop-specific code remains only in `desktop/` (process spawning/window); server-specific code goes into narrow adapter modules (config mode, service wrapper, job runner, metrics/log sink, storage roots). Business logic, validation, permissions, audit and money rules are never duplicated.
2. **Configuration, not packaging, selects mode.** `VH_MODE=local-desktop|server-headless|remote-client` (or equivalent) determines defaults: seed/dev accounts off in any production mode, cookie security, data roots required, disk policy, job runner enabled, metrics enabled. Packaging may supply a defaults file but the server refuses unsafe combinations.
3. **Adapters at the edges only:** (a) storage paths/central documents, (b) background jobs, (c) TLS/network edge contract, (d) OS service supervision, (e) device bridge, (f) instance/hospital identity, (g) optional directory identity (only if owner requires it), (h) packaging/runtime bundling.
4. **Data ownership unchanged:** one SQLite connection owning writes in the server process; all clients through the API; document blobs server-owned.
5. **Contract tests across modes:** the same service suites and a scripted end-to-end journey must pass in `local-desktop` and `server-headless`+browser, producing equivalent database and audit outcomes.
6. **No new frameworks/database engine** in S1–S8 unless a measured requirement (e.g., TEST-006 failure not explainable by tuning) triggers an ADR; ADR-001 remains the gate for any PostgreSQL move.

Configuration matrix (proposed defaults, to be finalised in S1):

| Concern | local-desktop (prod) | server-headless | remote-client |
|---|---|---|---|
| Seed demo data | never | never | n/a |
| Dev accounts / dev-login | off | off | n/a |
| Cookie Secure | on when HTTPS; loopback local may be off with explicit config | **on** (TLS edge mandatory) | on |
| Data roots | `%LOCALAPPDATA%\VH Hospital Manager\data` | explicit `VH_DATA_ROOT`/`VH_DB`/`VH_DOCUMENTS_DIR` on local disk | none (client keeps no DB) |
| Disk encryption policy | enforce as configured | enforce; method provable for service account or owner override logged | n/a |
| Job runner | optional (single local user) | **on** | off |
| Metrics/log sink | file in data dir | file rotation + endpoint | n/a |
| MLLP listener | off by default | opt-in, restricted interface | off |
| UI origin | loopback | server HTTPS origin via proxy | configured server URL |

---

## 7. Threat model (deliverable 7)

**Method:** STRIDE over the target architecture in §5, grounded in the inspected code. Assets: patient identity and clinical records; prescriptions/dispensing/stock; invoices, payments, bank and GL entries; documents (blobs + metadata); audit trail; credentials/sessions/MFA secrets; AI provider keys; backups; server configuration and DB file; biometric templates.

**Actors:** unauthenticated internet/LAN client; authenticated staff by role (registrar, physician, nurse, pharmacist, lab, billing, admin); privileged admin/operator; malicious or careless insider; compromised workstation; device/bridge; external interface sender (HL7/MLLP); backup thief; automated scanner. **Entry points:** HTTPS API/static UI behind proxy; login/MFA; file upload/download; report run/CSV; MLLP port; local desktop loopback (in desktop installs); server OS/service account; DB/blob files on disk; backup destination; secrets/vault. **Privileged operations:** user creation/password reset/MFA disable, session revocation, department/role changes, ledger start/period close/mappings, invoice void/credit/refund, payment reversal, tariff changes, backup/restore, migration, config/encryption override.

| STRIDE | Threat / abuse case | Current controls (evidence) | Gap → required control (stage) |
|---|---|---|---|
| **S**poofing | Credential stuffing / password guessing | scrypt hashes, 12-char minimum, per-IP 5/15 min throttle, audit | Throttle in-memory per process; no lockout persistence or MFA enforcement policy → persistent limiter, session rotation, role-based MFA policy, optional AD/SSO decision (S2) |
| Spoofing | Session/token theft via XSS or shared workstation | `HttpOnly` cookie, `SameSite=Lax`, CSP `script-src 'self'`, hashed token at rest, 8 h TTL | No rotation, no idle timeout, no admin revoke list; CSP depends on no inline scripts; add idle timeout/revoke/cleanup (S2) |
| Spoofing | Forged client identity (`X-Forwarded-For`, body actor) | Identity only from session; `trustProxy` off by default; routes ignore client actor | Ensure proxy overwrites XFF and `VH_TRUST_PROXY` set only behind controlled proxy; test spoof (S2) |
| Spoofing | Unauthenticated HL7 sender injects patients/results | MSH-10 duplicate protection, strict validation, audit, `system.hl7` user | MLLP plaintext/no auth on loopback → network allowlist or TLS/mTLS, source audit (S7) |
| **T**ampering | Unauthorized modification of clinical/financial records | Append-only triggers on audit/history/ledger tables; void/credit/amend with reason; per-route permissions; optimistic versions; SQL guards | Department/patient-level scope missing (any `patient.read` sees all records); admin actions partly CLI → scope layer, break-glass audit, consolidated authorization tests (S3) |
| Tampering | Financial manipulation (backdated entries, duplicate posting, double payment) | Integer cents, server-derived totals, event-key idempotent GL posting, unique idempotency key with conflict on payload change, opening journal immutable, guards `paid + ? <= total`, append-only ledger | GL sync depends on external caller; no period/close UI review; add job runner + monitoring + admin controls (S4/S5); keep invariants 23/23 |
| Tampering | Audit trail alteration/deletion | `audit_event` append-only triggers; audit written in same tx | DB file access by OS account can drop triggers; backup/audit integrity statement; restrict service account and file ACL; consider periodic hash/archive digest (S1/S5/S6) |
| Tampering | Config/DB/blob modification on disk | Volume encryption policy enforced in production; file mode 0600 for documents; content hash verify on read | Service account privileges, backup encryption, file ACL hardening, tamper-evident startup check (S1/S6) |
| **R**epudiation | User denies action | Named actor from session, audit rows on clinical/financial mutations, login/MFA/dev events, doc read audit | Denial events not uniformly audited; admin/CLI actions not all audited; add denial audit and admin audit coverage (S2/S3) |
| Repudiation | Shared account or kiosk ambiguity | Per-user accounts, sessions include IP/UA | No device/session binding for shared workstations; policy decision + optional kiosk auto-lock (S7/S2) |
| **I**nformation disclosure | Cross-patient/department access | Per-route permission (`patient.read` etc.), thread membership, stock location access, report `read_roles` | No care-team/department boundary → patient record visible to every clinician; implement scope + tests (S3) |
| Info disclosure | Cross-hospital leakage | Single DB per hospital today; no role in a second hospital | No instance identity or tenant guard; define one-instance-per-hospital boundary and startup identity check; test isolation (S3) |
| Info disclosure | PHI in logs/errors | Logs contain method/path/status/ms/actor; no bodies/query strings; stacks server-side | Some error messages include messages (codes) — audit for PHI across routes; log retention/permissions; PHI review (S5) |
| Info disclosure | Backup theft / document exposure | VACUUM INTO integrity checked, SHA manifest | Backups unencrypted, off-host absent, documents not backed up; blobs rely on disk encryption → encrypted protected backup destination, include documents, ACLs (S6/S4) |
| Info disclosure | Secret leakage (provider keys, TOTP, passwords) | Vault AES-256-GCM, keys never logged/returned, redaction, TOTP shown once, dev credentials git-ignored | TOTP secret stored plaintext base32 → encrypt with existing `secrets.mjs`; packaged app ships dev vault/credentials → remove from artifacts (S1/S2) |
| Info disclosure | Transport interception | Cookie Secure behind TLS in production; reverse-proxy doc | In-process HTTP only; TLS/proxy not deployed or tested; MLLP plaintext → mandatory TLS edge contract + HSTS + tests (S2) |
| **D**enial of service | Request floods, large bodies, slow clients | Body caps (1 MB default, 16–64 KB routes), Node HTTP defaults | No per-route rate limits, no request timeout, no proxy limits; single-process availability → edge limits + server timeout/limits + supervisor restart + monitoring (S2/S5) |
| DoS | Disk exhaustion via uploads/logs/backups | 2 MB upload cap, log lines small | No disk quota/usage monitor; logs grow indefinitely; backups grow → quotas, rotation, disk alert, 507 handling (S4/S5/S16) |
| DoS | SQLite write contention from abuse/load | busy_timeout 5 s, single writer, pressure tests | No lock telemetry/retry policy; heavy reports inside server compete with writes → read-only/long-query budget, lock metrics, load tests (S1/S8) |
| **E**levation of privilege | Role escalation / admin functions reachable | Explicit role table, route permission checks, no superuser assumption (tests show admin lacks workflow perms), CSRF | Role table in code with no admin UI; dev-login route in dev mode; packaged build exposes dev mode → production mode enforcement, admin UI permissions, remove dev paths (S1/S2) |
| EoP | Path traversal via documents/static | Static path prefix check; documents stored content-addressed by hash with extension allowlist | Upload uses base64 JSON only; read path built from DB `stored_name`; add test for crafted filenames/mime and ensure no user path enters disk path; quotas (S2/S4) |
| EoP | SQL injection / report SQL injection | Parameterised SQL; report dataset whitelist in module, client names column/filter keys only; unknown key refused | Add injection-focused tests and fuzz on report params (S2/S8) |
| EoP | Service account compromise gives DB/file access | Disk encryption, least data files | No service account definition or ACLs yet → dedicated account, file permissions, encrypted disk, backup separation (S1/S6) |
| EoP | Bridge/device credential abused | None exists yet | If bridge built: scoped device credential, per-action server authz, audit, no local DB (S7) |

**Highest-priority security findings from inspection:** (1) packaged desktop artifact contains `dev-credentials.txt`/`dev.vault` and runs `dev.mjs` with dev accounts; (2) no department/patient-level authorization scope; (3) no hospital/instance identity boundary; (4) TOTP secrets plaintext at rest; (5) backups unencrypted and document store excluded; (6) no HTTPS/network hardening inside the product boundary; (7) no continuous SAST/DAST/pen-test evidence. None of these is design-breaking for Server Edition; all are scoped in S1–S8.

---

## 8. Security architecture and verification matrix (deliverable 8)

### 8.1 Control baseline by area

- **Passwords:** scrypt N=16384 r=8 p=1 with per-user salt, 12+ chars, generated passwords for CLI/reset, forced change on reset. Decision: OWASP recommends N=2^17 (cost 8× on this CPU) — keep and record the deliberate compromise (`docs/PERF.md`) until hardware review; never shorten.
- **Sessions:** 256-bit random token, only SHA-256 digest stored, `HttpOnly`/`SameSite=Lax`/`Secure` (production), 8 h absolute, revocation on logout/password change/reset, admin reset clears MFA. Add rotation on login, idle timeout, admin session list/revoke, expired-session cleanup job.
- **MFA:** TOTP RFC 6238 verified against RFC vectors, replay protection, 10 single-use recovery codes hashed, 5-attempt challenge; encrypt TOTP secret at rest; enforce policy for privileged roles in S2.
- **Authorization:** explicit permission table; every route resolves actor from session and checks permission; membership checks for threads; stock-location and report role checks. Add department/patient scope, break-glass, consolidated allow/deny matrix tests, denial auditing.
- **Input validation / injection:** parameterised SQL everywhere inspected; integer/domain checks; readBody size caps; report definitions whitelist SQL and keys; HL7 parser validates segments/version/control id. Add uniform schema validation layer and injection/fuzz tests.
- **XSS / CSRF:** CSP `default-src 'self'` with no inline scripts/styles; text rendered via `textContent`/DOM helpers; double-submit CSRF cookie + constant-time header compare on all mutating routes except login/MFA/dev-login; login is rate-limited and bounded. Review remote-client CSP/Origin policy; add XSS scan in DAST.
- **File upload / path traversal:** MIME allowlist (pdf/jpg/png/txt), 2 MB cap, content-addressed SHA-256 filename, no user-supplied path, read hash verified, mode 0600, duplicate check, audit; add malware-scan decision, quotas, crafted-upload tests.
- **Secrets management:** AI provider keys in AES-256-GCM vault, passphrase required in production, no keys in DB/logs/bodies, redaction tests, `docs/SECRETS.md` inventory; production refuses start without passphrase/cookie secure/dev off/disk encryption proof; encrypt TOTP/biometric secrets with same facility (biometrics already encrypted purpose `biometric`).
- **Audit integrity:** `audit_event` append-only triggers; `report_run` and history tables append-only; audit written inside the mutation transaction; audit viewer by permission. Add denial/admin audit coverage and protected log/backup retention.
- **Encryption and key management:** volume encryption (BitLocker/LUKS) preflight with explicit override; EFS fallback signal on Windows; secrets AES-256-GCM; backups not yet encrypted; key rotation not yet tooled (recorded gap). Define key/cert/passphrase rotation runbook.
- **Biometric information protection:** consent row required, encrypted templates (AES-256-GCM purpose `biometric`), never returned, identification returns candidate only with no session grant, revocation/withdrawal revokes templates; simulated adapter explicitly uncertified; hardware adapter requires certification and bridge analysis.
- **Dependency risks:** zero runtime npm deps; devDependencies Electron 31.7.7 + electron-builder 24.13.3 and bundled Node 22 runtime — track CVEs, pin versions, verify artifact hashes; no arbitrary packages without owner approval.
- **Server and network exposure:** default bind loopback; reverse-proxy TLS contract; no public exposure during S0; HSTS/firewall/MLLP restrictions in S2/S7; do not run dev-mode artifacts on any network.

### 8.2 OWASP ASVS 4.0.3 applicability matrix (baseline)

Level target: **L2** for internet/LAN-reachable server with PHI and money. Marked Applicable (A), Partial applicability (P), Not applicable (N). This is the checklist structure; status/evidence columns are filled as each stage completes (none claimed green yet beyond internal suites).

| ASVS chapter | Applicability | VH existing position | Principal work | Stage |
|---|---|---|---|---|
| V1 Architecture, design, threat modelling | A | This blueprint + STRIDE model; no prior threat model | Maintain per release; data-flow updates for every new component | S1–S8 |
| V2 Authentication | A | scrypt, policy checks, TOTP MFA, reset flow | Rotation, lockout persistence, MFA enforcement policy, directory decision | S2 |
| V3 Session management | A | Hashed tokens, TTL, revoke, Secure cookie | Idle timeout, admin revoke UI, cleanup job, rotation | S2 |
| V4 Access control | A | RBAC per route, membership checks | Department/patient scope, break-glass, consolidated matrix tests, deny audit | S3 |
| V5 Validation, sanitization, encoding | A | Parameterised SQL, body caps, CSP, DOM text rendering | Uniform schema validation, fuzz tests, CSP remote mode | S2 |
| V6 Cryptography | A | scrypt, AES-256-GCM vault, SHA-256 integrity | Encrypt TOTP secrets, backup encryption, key rotation runbook | S2/S6 |
| V7 Error handling and logging | A | Structured logs, no stack to client, audit | Log sink/rotation/retention, PHI review, denial audit | S5 |
| V8 Data protection | A | Volume encryption policy, minimal logs, document hash | Service-account ACLs, backup protection, data classification | S1/S6 |
| V9 Communications | A | TLS at external proxy documented, Secure cookies | Deployed TLS contract, HSTS, MLLP hardening, network tests | S2/S7 |
| V10 Malicious code | P | Zero runtime deps; uploads limited | Malware scan hook for documents; artifact integrity checksums | S4/S8 |
| V11 Business logic | A | Transactional invariants, idempotency, failpoints | Authorization/business-logic test matrices per stage; load mixed adversarial | S3/S8 |
| V12 Files and resources | A | Content-addressed store, MIME allowlist, 2 MB cap | Quotas, orphan sweep, download headers, crafted file tests | S4 |
| V13 API and web services | A | JSON REST, CSRF, per-route permission | Schema validation, rate limits, API security tests (OWASP API Top 10) | S2/S8 |
| V14 Configuration | A | Startup config refusals, explicit env vars | Mode separation, config report, no dev artifacts, service account | S1 |

### 8.3 Continuous security checks required in every implementation stage

| Check | Scope | When | Evidence |
|---|---|---|---|
| SAST | changed JS/CJS/SQL/HTML; parser/traversal/secret sinks | every stage gate | report in `docs/security/` or baseline JSON |
| Secret scanning | working tree + artifacts + docs | every stage gate | zero hits outside fixtures (existing `test/security-test.mjs` pattern scan extended) |
| SCA | devDependencies, bundled Node/Electron versions | every stage gate | advisory review record; no new runtime deps |
| DAST baseline | isolated staging instance (never operational data/network) | each stage that touches routes/auth/UI; full before release | scanner report (e.g., ZAP baseline) with finding register |
| API security tests | authn/authz, mass assignment, IDOR, rate limits, error leakage | each API change stage | suite assertions mapped to OWASP API Top 10 |
| Business-logic tests | money/stock/clinical invariants, idempotency, replay/conflict | every stage | existing 53-suite baseline + new server suites; 23/23 invariants |
| Authorization tests | role × route × resource allow/deny matrix | every stage with permission changes | dedicated matrix suite |
| Fuzzing | JSON body parsing, HL7 parser/MLLP framing, report dataset/filter params, document upload, query strings | S2 then continuous | crash-free run report with corpus kept out of repo secrets |
| Independent penetration test | full server surface on isolated environment | before production release (S8) | external report + retest evidence |

No invasive testing against operational environments; VH is not exposed publicly during S0–S7.

---

## 9. Database and storage architecture (deliverable 9)

**Current evidence:** `db/lib.mjs` (openDb/migrate), `db/tx.mjs` (withTx), `db/schema/v1..v51.sql`, `server/failpoint.mjs`, `test/atomicity-test.mjs`, pressure/capacity evidence, `scripts/backup.mjs`, `server/catalogue.mjs` documents.

- **Connection and process ownership:** one `DatabaseSync` connection per Node process; each mutation via `withTx`; one server process is intended owner. Server mode must enforce single ownership with a lock (file lock/instance file in data dir) and refusal if another live server owns the DB; DB must reside on local encrypted disk (never SMB/NFS — SQLite file locking over network shares is unsafe).
- **WAL and checkpoint:** `journal_mode=WAL`, `busy_timeout=5000`; `close()` runs `PRAGMA wal_checkpoint(TRUNCATE)`. Gaps: no periodic checkpoint policy or WAL-size monitoring; long-lived readers/writers can grow the WAL. Add metrics (DB size, WAL size), graceful shutdown verify checkpoint, backup/migration maintenance window, and a periodic passive checkpoint job if measurements show growth (TEST-005 DB grew 34 MB over 60 min; large historical datasets will make this material).
- **Transaction boundaries:** `BEGIN IMMEDIATE` outer, `SAVEPOINT` re-entrant; all derived values + audit inside the same transaction; failpoint suite proves rollback leaves no row/audit/moved balance/orphan blob. Server-specific: keep heavy read-only queries (reports, CSV exports, large chart timelines) outside write transactions; add max transaction time budget and timeout logging; ensure every new server mutation uses `withTx` and has an atomicity scenario.
- **Concurrent write behavior:** single-writer serialisation; optimistic versions (`expectedVersion`) and SQL guards (`on_hand >= ?`, `paid_cents + ? <= total_cents`) reject stale writes; unique constraints (diagnosis, payments idempotency) turn races into 409. Pressure harness 100 sessions at 1,000 actions/min: 0 transport faults, 4,813 correct 409s, 23/23 invariants. P10 capacity across 40–320 workers: invariants held everywhere; latency is the limiter (p95 1.59 s at 40 workers → 17.2 s at 320; ~83–87 req/s flat). Multi-process access to one file works mechanically (P10 capacity used 3 processes) but is not a supported server topology for the edition; keep single process per DB.
- **Locking and retry:** `busy_timeout=5000` is the only retry; `SQLITE_BUSY` counted as "busy" in harness (0 in TEST-005). Add explicit busy/lock counter metrics, retry/backoff at the tx boundary for transient busy only (never retry business conflicts), and alert thresholds.
- **Migration handling:** forward-only, one transaction per file, recorded in `schema_migration`; failure rolls back that file but earlier files remain committed (chain can stop at an intermediate version). Server mode must require a verified pre-migration snapshot (or refuse), print migration report at startup, and document rollback as restore-from-snapshot (no down migrations). Dev DB at v42 vs source v51 is the concrete drift risk and must be brought forward only through a backed-up maintenance step.
- **Crash recovery:** WAL recovery on reopen; SQLite guarantees atomic commit. Not yet drilled in server mode: kill -9 during concurrent writes, restart, `pragma integrity_check` + 23/23 invariants. Add to S1/S5 tests.
- **Financial idempotency:** payment unique idempotency key with replay vs 409 conflict; GL event keys (`gl_journal.source_kind/source_id/event_key`, unique indexes) prevent duplicate posting; opening journal immutable; reversal/credit named to original; banking deposit tagged to payment; period close locks. Keep all invariants; job runner must preserve event-key idempotency when scheduling GL sync.
- **Clinical and inventory integrity:** prescription units CHECKs, over-dispense refused, FEFO excludes expired, returns capped to dispense and restore original lots/location, lot totals equal item balance, no negative stock, no duplicate bed occupancy, appointment slot triggers, append-only specimen/audit trails. Any server change must keep `scripts/verify-stress.mjs` 23/23 green.
- **Backup consistency:** `VACUUM INTO` is transactionally consistent while server runs (WAL checkpointed into copy), copy re-opened and `integrity_check` + counts recorded, SHA-256 manifest; **document blob directory is not included** and there is no encryption/scheduling/off-host. Server edition: snapshot DB + document files (or snapshot both under maintenance window for strict consistency) into one manifest, record file hashes, verify restore; back up config and key-rotation procedure without exposing secrets in plaintext.
- **Document/database consistency:** metadata row committed in tx while blob is written before commit (temp+rename) and unlinked if the insert fails; read verifies SHA-256. Gaps: orphan blobs after crashes, missing blobs after DB-only restore (read returns 410), no versioning. Add orphan/missing audit job and include blobs in backup; treat integrity failure as incident.
- **Large historical dataset implications:** fresh synthetic DB in TEST-005 grew 34 MB in 60 min of heavy activity; real years of data will make DB/backup size, report queries, GL sync catch-up, index usage and VACUUM/checkpoint time material. Indexes added in v51 for GL sync show the pattern. Server plan: measure with a seeded historical dataset in TEST-006, bound report query results/pagination, schedule VACUUM/ANALYZE decisions explicitly, verify backup/restore duration and disk headroom (document thresholds), and only then consider PostgreSQL per ADR-001.
- **Server-specific protections to add (summary):** single-writer lock; local-disk check; pre-migration snapshot gate; WAL/DB size metrics and checkpoint policy; busy/lock telemetry + transient retry; kill -9 recovery test; transactional backup including documents and verified restore; storage quotas for documents/logs/backups; disk-space alert; no remote SQLite access (API only).

---

## 10. Workstation and integration architecture (deliverable 10)

| Capability | Current state | Server-edition requirement |
|---|---|---|
| Browser compatibility | Served as static ES modules + CSS with CSP `script-src 'self'`; tested in Electron Chromium 31 shell | Supported browser matrix (Chromium/Edge, Firefox ESR) verified over HTTPS; no inline scripts; responsive dept layout; session/cookie behaviour behind proxy |
| Remote client sessions | None (Electron loads loopback only) | Browser is primary client; optional Electron remote-client mode with server URL, strict navigation/window-open policy, no local server/DB |
| Prescription/invoice/report printing | Browser `@media print` + CSV export; printable report templates exist | Print layouts tested for each document from a remote browser; page sizes/margins; audit of reprints if policy requires; no local server printing |
| Barcode readers | None | HID keyboard-wedge input works in browser without bridge (input focus handling); verify in UI; no driver dependency |
| Label printers | None | Browser print CSS or local bridge where driver-specific label sizes cannot be achieved; document which printers are certified |
| Document scanners | File picker upload only | Scanner-to-folder/file picker acceptable; optional local bridge only if direct TWAIN/WIA capture required; uploads via API only |
| Biometric devices | Server-side service + adapter interface; shipped adapter simulated, explicitly **not certified**; templates encrypted with consent | Hardware adapter (e.g., ZKTeco) via local bridge or network SDK with device credentials, certified by physical device test; no session granted by identify; never claim simulated operation as certification |
| Laboratory analyzers | None | HL7 v2 / ASTM interface via MLLP or file drop with mapping to orders/results; sandbox + replay; catalogue content strategy |
| HL7 | Inbound MLLP ADT/ORM/ORU, opt-in, plaintext loopback default, strict validation/ACK/duplicates | Restricted interface or TLS/mTLS, source allowlist, connection audit, monitoring; outbound HL7 decision |
| DICOM | None; imaging studies store metadata + reports only | DICOM storage/service decision (pixel data storage, modality worklist, viewer) — significant scope; separate from metadata-only current state |
| Medical image storage | No pixel storage; only document blobs for pdf/jpg/png/txt up to 2 MB | If DICOM approved: server-side store with hashes/backups/retention; otherwise state imaging remains metadata/report-only with link URL |

**Local bridge rule:** a bridge exists only for hardware the browser cannot reach and it must (a) run on the workstation, (b) hold a scoped device credential issued by the server, (c) call only the API, (d) never cache PHI or hold a database, (e) be audited server-side per action, (f) be explicitly tested on the supported OS. Simulated/harness device operation is never presented as physical hardware certification (biometrics already labels this).

---

## 11. Operational and recovery architecture (deliverable 11)

| Concern | Target design | Current gap |
|---|---|---|
| Automatic server startup | Windows Service + Linux systemd unit, start on boot, restart on failure with backoff and restart limits; dedicated least-privilege account | none exists; service is a manual process |
| Service-account privileges | Read/write only data root + logs; read app tree; no admin rights; disk encryption provable or documented owner override; firewall managed separately | not defined; disk check may need elevation |
| Configuration validation | `loadConfig` refusal + human-readable startup report (mode, paths, encryption status, port, proxy trust, jobs, version/build); fail closed | exists partially; no report/version endpoint |
| Graceful shutdown | SIGTERM drains HTTP, stops accepting, finishes/releases job lease, checks WAL checkpoint, closes DB, exit 0 within 10 s; force exit 1 on hang | exists in start.mjs/close; job lease not applicable yet; explicit checkpoint verify only in `close()` path |
| Crash recovery and restart | WAL recovery on open; supervisor restart; kill -9 drill; startup integrity quick_check option and refusal on corruption | not drilled in server mode |
| Health checks | `/api/ready` (DB ping + migration) and `/api/health` (liveness/version) separated; proxy uses readiness; no heavy queries; timeout | exists basic; split/version/timeout/deprecation of row counts to auth only |
| Structured logging | JSON lines to rotating file in data root (permissions restricted) + stdout for service manager; request id, actor id, path without query, status, ms; no bodies/PHI; retention policy | logger writes stdout only; no rotation/retention |
| Operational metrics | JSON/Prometheus-text endpoint: request counts/latency histogram, 4xx/5xx, RSS/heap, DB/WAL bytes, sessions active, job status, lock/busy, backup age, disk free, uptime, build | none |
| Monitoring and alerts | Thresholds + notification (email/webhook/console log—no new runtime framework; a small notifier/runbook): disk <15%/5%, backup older than cadence, job failed, repeated 5xx, lockout bursts, encryption override active, service unreachable | none |
| Scheduled background processing | In-process durable job runner: GL sync cadence, session cleanup, WAL checkpoint/backup schedule, expiry alerts, notification dispatch; idempotent, retry/backoff, dead-letter visible | none (SV-12) |
| Backup scheduling/retention | Job-driven daily full (VACUUM INTO + documents + config manifest), retention policy (e.g., 14 daily/8 weekly configurable), prune only own files | manual script only, DB only, keep-N exists |
| Protected backup destinations | Encrypted archive or encrypted destination, off-host copy path, restricted ACL, integrity manifest per backup | unencrypted local dir |
| Actual isolated restoration | Scheduled/quarterly isolated restore drill (temp dir, integrity_check, counts match, document hashes, smoke API check) + pre-release restore test; evidence records operational restore, not just sha256 | early drills only, predate current schema |
| RPO / RTO | Owner decision D7: **RPO ≤ 1 h**, **RTO ≤ 4 h**; backups encrypted with documents included and one off-host copy; measure actual restore time at TEST-006 data volume and confirm in S6 | undefined/unmeasured |
| Secure installation | Clean-machine install script/package per OS, first-run admin bootstrap, no dev accounts/seeds, permissions on data/log dirs, firewall guidance, post-install verification | none for server; desktop unpacked only |
| Database migration | Pre-migration snapshot required, migration report, startup refuses/rollback plan documented, maintenance window with maintenance mode; dev DB brought to v51 via snapshot | auto-migrates without snapshot; dev DB at v42 |
| Updates and rollback | Versioned release artifact, release notes, stop → backup → replace app → migrate → verify → start; rollback = restore previous artifact + pre-migration snapshot; binary refuses schema newer than it knows | no update process; no version endpoint |
| Version identification | Build/version in `/api/health`, logs at startup, admin UI, artifact filename/checksum | only `package.json` version string; build hash in gate |
| Clean-machine installation | Windows Server/10+ and Linux (e.g., Ubuntu LTS/Debian/RHEL family) test records with install, bootstrap, HTTPS front, backup/restore and upgrade | no evidence |

**Archive integrity ≠ operational restoration:** `scripts/backup.mjs` proves the snapshot file opens and passes `integrity_check` with matching counts — that is *archive integrity*. Disaster recovery requires an actual restore performed into a clean location, serving requests, passing a workflow smoke test and matching document hashes. The register currently records the distinction for old snapshots only; every server release must carry a restore drill record. `scripts/checkpoint-verify.mjs` similarly prints an explicit note that restore capability is not proven.

---

## 12. Performance and security testing plan (deliverable 12)

### 12.1 Recovered TEST-005 evidence and its true scope

From `docs/baseline/pressure-100.md` / `.json` / `-verify.json` (build `658c38f`, unchanged product; host i3-4170 4 threads, 8 GB RAM, Win10 19045, Node 22.23.5):

- **Workload:** 100 concurrent virtual employees (authenticated sessions across 7 roles), 10 actions/employee/minute, 60 minutes → 60,027 actions (target 60,000), 55,214 successes, 4,813 correct `409` business refusals, **0 transport faults**.
- **Latency:** P50 8.5 ms, P95 **180.8 ms**, P99 350.2 ms, max 978.5 ms; P95 by quarter 123/158/165/163 ms (no drift); RSS peak 262 MB; DB +34.34 MB.
- **Integrity (23/23):** 8,633 invoices, 8,406 payments all posted; A/R 2,180,700 exact; revenue 10,586,700 exact; cash 9,406,000 exact; 20,867 balanced journals / 41,734 lines, `pragma quick_check` ok; ledger started before first action (201), 11 syncs at 10-minute cadence all 200, final pass posted 0; no negative stock, lot balance = item balance, no duplicate bed occupancy, 0 overpayments, no duplicate idempotency keys, no lost commits.
- **Profile:** 57.7 % idle; remaining samples in GL posting/getJournal/withTx/GC; no new defect surfaced; **no optimisation was applied for this run**.

**What TEST-005 does not certify (must be stated wherever it is quoted):** it ran the server and harness in **one Node process over 127.0.0.1 loopback HTTP**; clients were synthetic authenticated sessions inside the harness, not independent browsers on hospital workstations; there was no TLS terminator, reverse proxy, LAN/WAN latency, packet loss, or interruption; the database was freshly created and synthetic, not a large historical hospital database; GL sync cadence was driven by the harness, not a server scheduler; document transfer and financial reporting workloads were not exercised at scale; only 100 users ran, not 200. **TEST-006 has not been run in its full networked/browser form.** A 200-employee in-process capacity-ceiling probe was recorded after the S0 baseline at commit `4d10441` (`docs/baseline/pressure-200.md`, titled TEST-006): 200 virtual employees, 61 min, 60 s ramp, 118,300 offered, 95,755 succeeded, 11,814 correct 409s, 10,731 transport faults (9.07%), P95 7.692 s, RSS 351.5 MB, single process CPU-bound (idle 5.4%), integrity 23/23 — **not certified at 200 users; 100-user/1,000-per-minute is the last fully clean point**. That probe is on build `658c38f` via the in-process harness, not independent browsers/network/TLS; see §19.1.

### 12.2 Extended server verification plan (TEST-006 and later)

Preserve `scripts/mission-25.mjs` and `scripts/verify-stress.mjs` as the invariant oracle (23/23); add server-topology runners without weakening them. Provisional targets retained: **ordinary API P95 < 500 ms and zero transport failures at the certified workload**, all clinical/accounting/inventory invariants preserved.

| Dimension | Plan |
|---|---|
| 100 and 200 concurrent users | Run at 100 and 200 authenticated sessions, real journeys per role with think time (not back-to-back floods), separately hosted server over the network; report success/faults/latency distributions and per-role breakdowns |
| Independent browser clients | At least a representative share of clients as real Chromium/Firefox browsers over HTTPS (Playwright/CDP or manual scripted sessions) to include rendering, cookies, CSRF, SSE, printing | 
| Network latency and interruption | Traffic shaping/proxy latency (e.g., 20–100 ms, jitter) and forced interruptions/reconnects; verify retry safety (idempotency keys), no duplicate payments, no lost acked writes, UI recovers |
| Sustained and spike workloads | Sustained ≥60 min at target users plus spike 0→N in seconds and 2× burst; measure queue/lock behaviour and recovery to baseline |
| Extended endurance | Multi-hour (e.g., 8–24 h) run monitoring RSS, WAL/DB growth, latency drift, file descriptors, session table growth, log size |
| Large historical databases | Seed representative volume (e.g., years of encounters/invoices/journal lines/documents; size agreed before run); measure startup migration, chart/report/GL sync latency, backup/restore and VACUUM/checkpoint impact |
| Document transfer | Concurrent upload/download of 2 MB (and any raised limit) files with hashing, quota, backup inclusion; measure P95 and disk I/O impact |
| Financial reporting | Large date-range report runs and CSV exports concurrently with writes; ensure report queries do not block writes beyond budget |
| Concurrent legitimate and adversarial workloads | Mixed with oversized bodies (413), malformed JSON/HL7, repeated logins/lockouts, unauthorized route probing, slow requests; verify rate limits, error codes, no crash, invariants intact |
| Restart and recovery | Restart/kill -9 mid-run, service supervision restart, verify resumed operation, no duplicate posting/refund, 23/23 invariants after recovery; restore from backup taken during run and verify |
| Evidence | Each run writes JSON/MD under `docs/baseline/` with topology, host, build hash, parameters and invariant output; never label a run certified outside its measured topology/hardware |

### 12.3 Security testing plan

See §8.3: continuous SAST/secret scan/SCA/DAST/API/business-logic/authorization/fuzz checks at each stage, plus independent penetration test before release on an isolated environment. No public exposure of VH and no invasive testing against operational data.

---

## 13. Dependency-based implementation sequence S1–S8 (deliverable 13) — **superseded by §18.4 (Security sequencing amendment)**

> The original dependency sequence below is retained as the pre-amendment record. The binding sequence after the S0 security-sequencing addendum is §18.4, where S1 is *Shared-core security remediation* and no server networking is scheduled before S1 is verified complete.

Rules: each stage ends with its suites green, stage-specific evidence recorded, and no weakening of security/invariants; changes go through the existing gate discipline (re-stamp evidence at the new build). No new framework or database engine; SQLite retained; remote clients only through the API. Dependencies below are technical dependencies, not preferences.

| Stage | Objective and scope | SV domains | Hard dependencies | Exit criteria / acceptance |
|---|---|---|---|---|
| **S1 — Server foundation and shared-core seam** | Explicit deployment modes (`local-desktop`, `server-headless`, `remote-client`); production desktop packaging fix (no dev entry, no exposeDevAccounts, no dev artifacts); headless server config now enforces explicit data roots; single-writer instance lock; startup config report + version/build endpoint; pre-migration snapshot gate; WAL/checkpoint/log-sink groundwork; dev DB brought to v51 via snapshot (maintenance); gate/evidence hash policy decision applied | SV-02 (core), SV-03, SV-08 (core), SV-18 (migration safety), SV-21 (core) | Owner decisions D1 isolation (can be recorded now), D2 TLS approach, D3 target OS, D4 gate re-stamp, D5 desktop mode change | Both modes run same suites; server refuses unsafe config/dev paths; `/api/health` reports version/migration; server process refuses second owner on same DB; migration requires verified snapshot; no dev credentials in artifacts |
| **S2 — Network edge, identity and API security** | TLS/proxy contract implemented and tested (HSTS, header spoofing, secure cookies); bind/firewall matrix; session rotation, idle timeout, admin session revoke, cleanup job precursor, persistent lockout, TOTP encryption, MFA policy; request schema validation layer; headers/CSP review; continuous SAST/secret/SCA/DAST/fuzz tooling established; remove/guard dev-login in any non-dev build | SV-04, SV-05, SV-07 (core) | S1 | HTTPS-only negative tests pass; cookie secure; login lockout persists; TOTP ciphertext in DB; SAST/secret/SCA/DAST baseline recorded; fuzz targets stable; auth/MFA/security suites green |
| **S3 — Authorization scope and hospital boundary** | Department/hospital entity + instance identity guard; patient/resource-level authorization with break-glass (reason+audit); data/versioned role definitions with explicit defaults; admin role/department assignment API; consolidated role × route × resource authorization matrix suite; ADR for isolation model; isolation test of two instances | SV-06, SV-09, SV-05 (identity scope) | S2 | Authorization matrix all-route allow/deny green; cross-department denial proven; break-glass audited; instance identity mismatch refuses start; two-instance isolation test passes; ADR approved |
| **S4 — Central data services, jobs and communication** | Durable in-process job runner + admin visibility; jobs for GL sync cadence, session cleanup, backup schedule, expiry/notification, WAL checkpoint; document store abstraction, quotas, orphan/missing audit, backup inclusion hooks, malware-scan decision; streaming upload if needed; SSE live messaging with membership enforcement and notifications; attachments optional | SV-10 (core), SV-11, SV-12 | S3 (for scoped notification/auth), S1 (storage/config) | Job exactly-once/idempotency tests (money not double-posted); scheduled GL sync/backup/cleanup run without harness; backup includes DB+documents and restore drill verifies hashes; two-session live message test; quota codes; invariants 23/23 |
| **S5 — Administration, observability and operational reliability** | Admin console for users/departments/facility/health/jobs/backups/maintenance; browser first-run bootstrap; metrics endpoint; rotating log sink; alert rules + notification drill; service supervision definition (Windows Service/systemd) with least-privilege account; readiness/liveness split; maintenance/drain mode; crash/kill -9 drill; disk-full behaviour; runbook executed | SV-15, SV-16, SV-21, SV-02 (service), SV-17 (ops) | S4, S1 | Clean-machine first admin from browser; admin actions audited/permissioned; metrics documented; failure-drill alerts recorded; service auto-restarts; kill -9 under load → 23/23 invariants; no lost acked writes; runbook timings recorded |
| **S6 — Backup, DR, installation and updates** | Scheduled encrypted backups incl. DB+documents+config with protected off-host destination; retention; automated isolated restore verification; RPO/RTO defined and measured; server packages Windows+Linux with bundled runtime (no external F: path), install/uninstall scripts, service unit; version identity; update and rollback procedure; migration maintenance window; clean-machine install/upgrade/rollback evidence | SV-17, SV-18, SV-22 (core) | S5 | Nightly encrypted backup + manifest; isolated restore drill from latest backup passes integrity, counts, document hash, smoke workflow; RPO/RTO measured; clean VM install/upgrade/rollback on both OS recorded; artifact contains no dev files; older binary refuses newer schema |
| **S7 — Integrations and workstations** | MLLP/HL7 hardening (restricted interface/TLS or allowlist, connection audit, outbound HL7 decision, monitoring); DICOM/image storage decision and implementation if approved; analyzer interface; device bridge contract where required (scanner/label/barcode/biometric reader) with scoped credential and audit; print layout verification for prescription/invoice/report/label from remote browser; simulated-vs-certified matrix | SV-13, SV-14 | S4, S6, S2 (network) | Contract tests per HL7 message incl rejects; MLLP restricted and audited; DICOM synthetic store/retrieve hash-verified (if in scope); device matrix evidence; remote-browser print of all four document types; no hardware certification without device record |
| **S8 — Verification, certification and final distribution** | TEST-006 (200 browser clients, network/latency/interruption, sustained/spike/endurance, large historical DB, documents, financial reporting, mixed adversarial, restart/recovery); performance tuning only where measured; ASVS applicability evidence complete; continuous security checks green; independent penetration test + remediation/retest; final server artifacts for both OS with checksums/signing decision; release notes/support matrix; final clean-machine acceptance | SV-19, SV-20, SV-22 (final), SV-04/07 verification closure | S1–S7 | TEST-006 evidence in docs/baseline with P95 < 500 ms ordinary API target and zero transport failures at certified workload (or explicit owner-decision variance), 23/23 invariants after recovery; ASVS no unverified High/L2 applicable items; pen-test highs/criticals closed & retested; signed/checksummed artifacts; final acceptance report |

Stage boundary discipline: each stage ships a short stage record (what changed, suites/evidence, gate verdict, open decisions). No stage starts before the owner authorizes it; S0 ends here.

---

## 14. Measurable acceptance criteria (deliverable 14)

| Area | Criterion | Threshold / verification | Stage |
|---|---|---|---|
| Transactional integrity | Clinical, accounting, inventory invariants after every stage and after recovery | 23/23 (verify-stress) + failpoint atomicity suite green; no duplicate journal/event key; A/R, revenue, cash exact | every stage / S8 |
| Regression | Baseline suites | All registered suites green via `scripts/run-tests.mjs`; new server suites registered | every stage |
| Security header/transport | HTTPS-only external access | TLS 1.2+, HSTS present, HTTP refused/redirect; cookies Secure; spoofed XFF rejected | S2 |
| Identity | Brute force/rate/lockout; session controls | Lockout persists across restart; idle timeout enforced; admin revocation works; TOTP encrypted at rest | S2 |
| Authorization | Role × route × resource matrix | 100% routes covered with allow/deny; cross-department access denied; break-glass audited | S3 |
| Isolation | One hospital per instance | Instance ID in config/health/audit; mismatch refuses start; two instances share nothing | S3 |
| Jobs | Durable job runner | Exactly-once per due job; GL sync/backup/cleanup execute on schedule without external caller; failures retried/visible/audited | S4 |
| Documents | Central storage + backup | Backup/restore verifies document hashes; orphan/missing audit zero; quota enforced | S4 |
| Communication | Live delivery | Message visible in second session without refresh within budget; non-participant 403 on all paths | S4 |
| Backup / DR | Real restoration | Scheduled encrypted backup incl. DB+documents; isolated restore passes integrity, row counts, document hashes, smoke workflow; owner D7 RPO ≤ 1 h and RTO ≤ 4 h, one off-host copy (measure in S6) | S6 |
| Installation | Clean machine | Windows + Linux clean VM install from artifacts with post-install verification; upgrade and rollback tested | S6 |
| Reliability | Crash recovery | kill -9 under write load → restart → 23/23 invariants, no lost acknowledged writes; service auto-restarts; stop drains ≤ 10 s | S5 |
| Observability | Metrics + alerts | Documented metric set served; staged disk/backup/job/5xx drills fire alerts; logs rotate without PHI | S5 |
| Performance | TEST-006 | 200 concurrent independent browser clients over network + TLS/proxy; ordinary API P95 < 500 ms; zero transport failures at certified workload; invariants 23/23; endurance no drift; large historical DB and restore measured | S8 |
| Security certification | ASVS + pentest | No unverified applicable High/L2 items; SAST/secret/SCA/DAST/fuzz green; independent pentest high/critical closed and retested | S8 |
| Distribution | Final artifacts | Versioned artifacts both OS, checksums, no dev credentials/vault/tests exposing secrets, release notes + rollback verified | S8 |

---

## 15. Material risks, unresolved decisions and external blockers (deliverable 15)

### 15.1 Risks

| Risk | Severity | Evidence / why | Mitigation stage |
|---|---|---|---|
| Single-process SQLite throughput ceiling | High | Flat ~83–87 req/s in P10 capacity; p95 1.59 s at 40 workers rising to 17.2 s at 320; 31 client failures at 320 (ADR-001). TEST-005's 1,000 actions/min is light enough that it stayed 57.7 % idle | Define certified workload/hardware; TEST-006 with think-time model; tune queries/indexes/batching; Postgres ADR trigger only if measured |
| Packaged desktop runs dev mode with dev credentials/vault inside artifact directory | High | `desktop/main.cjs` spawns `dev.mjs` with `VH_COOKIE_SECURE=0`; `resources/app/data/dev-credentials.txt` + `dev.vault` present; `exposeDevAccounts:true` | S1 production desktop mode + packaging hygiene; never expose that build to a network |
| No department/patient-level access scope | High | Any `patient.read` holder can open any patient record; no department entity (SV-06/SV-09) | S3 scope layer, break-glass, audit, tests |
| Backups omit documents, unencrypted, unscheduled, old restore drills only | High | `scripts/backup.mjs` copies DB only; register gaps; no current restore drill | S4/S6 backup including documents, encryption, schedule, isolated restore drill, RPO/RTO |
| Auto-migration without pre-snapshot; dev DB drift v42 vs v51 | High | `createServer` migrates at start; migrations forward-only per-file commit; dev DB at v42 | S1 pre-migration snapshot gate + migration report; S6 update/rollback procedure |
| Stale evidence/gate failure at HEAD | Medium | 12 evidence stamps stale because harness/test commit changed build hash; B08 open | Owner decision on re-stamp policy vs hash scope (S1) |
| Documentation drift (TASK-STATE/PRODUCT-STATUS/PARITY narrative) | Medium | Header numbers v27/v29, 29/32 suites vs live v51/53 suites | Correct in S1 docs housekeeping; use baseline JSON |
| No background jobs; GL sync/backups depend on humans/harness | Medium | No scheduler in server; `pressure-100.md` harness drove 11 syncs | S4 job runner |
| No TLS/network hardening in product boundary; MLLP plaintext on loopback | Medium | `docs/PRODUCTION.md` proxy contract untested; MLLP unauthenticated | S2/S7 |
| No monitoring/alerts/log rotation | Medium | Logger stdout only; no metrics; `VH_LOG_DIR` ignored | S5 |
| Unknown disk-encryption detection with non-elevated service account | Medium | `diskEncryptionStatus` returns unknown without permission → production refuses start unless override | S1/S5 make it provable or documented override with audit |
| HM7 original parity unverifiable (runtime capture blocked) | Medium | RECON-001 §6: Win10 high-integrity UIPI; no observed screens | Separate reconstruction workstream; server work must not depend on it; no equivalence claim from VH regressions |
| Performance test topology mismatch (loopback in-process vs network browsers) | Medium | TEST-005 documentation; TEST-006 not run | S8 TEST-006 |
| Third-party/tooling risk (Electron 31, bundled Node path from F:) | Low–Medium | DevDeps and `extraResources` from `F:/VH-runtime/node`; packaging depends on external folder | S6 bundle runtime inside artifact per OS; dependency review in continuous checks |
| Photos/backup theft, PHI in logs | Medium | Backups unencrypted; logs might contain messages in errors | S5/S6 encryption, review |

### 15.2 Decisions requiring owner authorization

| # | Decision | Recommended option | Why / impact | Needed by |
|---|---|---|---|---|
| D1 | Hospital/tenant boundary model | **One database + one server instance per hospital**, explicit instance identity (no tenant columns now) | Codebase has zero tenant scoping; SQLite single-writer; simplest secure boundary; revisit shared multi-hospital only with engine review | S1/S3 |
| D2 | TLS termination | **Mandatory reverse proxy (nginx/Caddy/IIS) + documented contract and tests**; no in-process TLS unless owner prefers it | Keeps zero-dependency core; proxy handles certs/HSTS; needs tested config templates | S2 |
| D3 | Target server OS | **Windows 10/11 Pro & Windows Server (x64) and Linux (Ubuntu LTS / Debian family)**; confirm Linux diskcheck support | Determines service wrappers, paths, packaging, test VMs | S1/S6 |
| D4 | Evidence/gate hash policy | Approve a **packaged re-stamp at the next product change** (or exclude test-only scripts/docs from product hash with gate test) | Current gate FAILED with 12 stale evidence; a green gate requires an explicit choice | S1 |
| D5 | Desktop production mode | Approve switching packaged desktop from `dev.mjs` to a production desktop mode (no dev accounts/mock/artifacts) | Material product change; required before any distribution hygiene claim | S1 |
| D6 | MFA enforcement & directory | Local accounts only initially; TOTP mandatory for admin/billing/pharmacist (owner picks list); AD/SSO later if needed | Affects login UX and admin UI | S2 |
| D7 | Backup destination, encryption, RPO/RTO | **Owner-decided (C/D7):** RPO ≤ 1 h, RTO ≤ 4 h; documents included; encrypted; one off-host copy | Determines job design, retention, restore drill acceptance | S4/S6 |
| D8 | Device/DICOM scope | Decide whether DICOM pixel storage, analyzer interfaces, label printers and biometric hardware are in Server Edition v1 or later; biometric device selection | Each is substantial; avoid claiming hardware support without device tests | S7 |
| D9 | Security certification scope and external tester | Independent pentest budget/scope before production; ASVS L2 target | Required for SV-20; cannot self-certify | S8 |
| D10 | SQLite retention vs Postgres trigger | Accept SQLite for the certified workload on agreed hardware; trigger Postgres ADR only if TEST-006 exceeds targets not explainable by tuning | Mission says retain SQLite initially; no new DB engine without demonstrated necessity | S8 (earlier if TEST-006 fails) |
| D11 | TEST-006 definition and hardware | Approve test topology, 200-client journey mix/think-time model, host specification and pass/fail thresholds | Needed for a defendable certification claim | S8 |

### 15.3 External / environmental blockers

| Blocker | Impact | Owner action needed |
|---|---|---|
| Electron installer signing blocked (`winCodeSign` symbolic-link privilege error) | No signed installer; unpacked/zip delivery only unless signing is obtained or limitation accepted | Provide signing certificate / elevated build environment, or accept unsigned artifact decision (D-package) |
| HM7 runtime capture blocked (High-integrity under Win10 profile, UIPI/consent) | Original behavioural parity cannot be raised from observed screens; unrelated to server blueprint but bounds "original functionality" claims | Owner participation to run/capture HM7 under Win10 session — separate workstream |
| No external server hardware/lab or second machine mentioned in repo evidence | TEST-006 network topology and clean-machine installs require at least one separate client host and clean VMs | Provide/authorize test hosts (physical or VM) for S5/S6/S8 |
| Disk-encryption proof on non-elevated service accounts | Potential false "unknown" status and startup refusal | Owner policy on how encryption is proven (service rights, pre-provisioned volume) |

---

## 16. Preservation of the original HM7 reconstruction (mission K)

- The HM7 workstream is **inspected and unchanged** by S0. Latest record: `docs/hm7/RECON-001-ORIGINAL-SPECIFICATION.md` (13 Dec 2026, baseline commit `1724249`), with `docs/hm7/recon-modules.json` (assembly → types/methods/evidence id), `docs/hm7/module-inventory.json` / `MODULE-INVENTORY.md`, `docs/hm7/schema-map.json` / `SCHEMA-MAP.md`. REA 7.1.0 was repaired and repointed in `config.yaml`; 11 HM7 assemblies inventoried (≈30k methods), forms grammar recovered from shipped `Content*.xml` (150 fields), 86 report templates and 10 module versions recorded. Runtime capture **[X]** remains blocked — no screen or workflow claim is observed.
- Original functionality tracking uses only existing registries: `docs/parity.json` + `docs/parity-score.json` + `docs/PARITY.md` (67-feature inventory, 42.5% weighted) and `docs/original-requirements.json` (59 executable requirements: 33 in_progress, 25 open, 1 accepted). **No new HM7 requirement IDs were created in S0.**
- **Separation rule:** Server Edition work must not be recorded as HM7 parity, and HM7 reconstruction must not be claimed from VH regression results. VH's 53-suite green run proves VH self-consistency only; a parity row moves only on reproduction/observed evidence as recorded in `docs/parity.json`.
- **Dependencies between unresolved original functionality and server development (identified, not acted on):**
  - Clinical form engine reconstruction (HM7 forms grammar recovered; VH forms module is a separate designed implementation) and the 86-template report corpus — these shape UI/storage requirements but do not block the server operational shell (S1–S6). If forms/reports become template-heavy, document/report-run storage/backup sizing in S4/S6 should account for it.
  - DICOM/imaging (HM7 Imaging/Imaging_Edit PARTIAL) aligns with SV-13's DICOM decision in S7.
  - Arabic/localisation (`ar-SA` resources shipped in HM7; VH has `lang="en"` only) is an original-functionality gap and a user-facing requirement; it touches the web UI and print/report layouts verified in S7/S8 but does not block S1–S6 server foundation.
  - Biometrics hardware adapter certification (HM7-26) aligns with SV-14 in S7.
  - Insurance claim state vocabulary, laboratory catalogue content and analyzer interface are original gaps whose server-side storage/integration touchpoints are SV-13 (S7).
  - Nothing in the server foundation stages requires resolving the HM7 runtime-capture blocker; no server stage may cite HM7 parity to close acceptance.

---

## 17. Evidence index and reproduction

| Evidence | Path |
|---|---|
| This blueprint | `docs/SERVER-001-MASTER-BLUEPRINT.md` |
| SV matrix (machine-readable) | `docs/server-sv-matrix.json` |
| S0 baseline snapshot | `docs/baseline/server-s0-baseline.json` |
| Regression baseline | `docs/baseline/test-results.json` |
| Gate check | `node scripts/acceptance-gate.mjs` (read-only) |
| TEST-005 | `docs/baseline/pressure-100.md`, `pressure-100.json`, `pressure-100-verify.json` |
| Capacity / ADR | `docs/ADR-001-database.md`, `docs/CERTIFICATION.md`, `docs/baseline/capacity-*.json`, `verify-*.json` |
| Backup/restore register | `docs/BACKUP-RECOVERY-REGISTER.md`, `docs/baseline/restore-verification*.json` |
| Secrets | `docs/SECRETS.md` |
| Production guide | `docs/PRODUCTION.md` |
| Parity / original backlog | `docs/parity-score.json`, `docs/PARITY.md`, `docs/original-requirements.json`, `docs/requirements.json` |
| HM7 reconstruction | `docs/hm7/RECON-001-ORIGINAL-SPECIFICATION.md`, `docs/hm7/*.json`, `docs/evidence/hm7-*.json` |
| Packaged harness evidence | `docs/evidence/<ID>.json` (42 files), `desktop/verify.cjs`, `scripts/reverify-all.mjs` |

Commands used for the baseline (all read-only except writing the three documentation files):
`git status --porcelain`, `git rev-parse HEAD`, `git log --oneline 658c38f..HEAD`, `git diff --stat 658c38f HEAD`, `git remote -v`, `node scripts/acceptance-gate.mjs`, `node scripts/suite-registry` via `run-tests` output file, `read-only open of data/vh.db`, temp-DB `migrate()` to count tables/triggers/indexes, filesystem inspection of `F:\VH-dist` / `F:\VH-portable-test` / `F:\VH-runtime`.

## 18. S0 Amendments — VH-SEC-BASELINE-001: security sequencing

**Authority:** owner addendum VH-SERVER-INIT-001 — S0 ADDENDUM: SECURITY SEQUENCING (2026-12-15).
**Basis:** `docs/VH-SEC-BASELINE-001.md` (formalised from §7–§8 of this blueprint; no prior file of that name existed in the tree and no HM7 requirement IDs were used).
**S0 rule respected:** classify, evidence and sequence only — nothing in this amendment was fixed.

### 18.1 Inheritance zones (summary; full file listing in VH-SEC-BASELINE-001 §1)

- **SHARED CORE (server-reused):** `server/**` (router, config, auth/MFA/secrets, all domain services, MLLP/HL7, AI client wrapper), `db/**` (lib/tx/seed/schema v1–v51), `web/**`, `start.mjs`, shared scripts/tooling (`create-user`, `backup`, `verify-restore`, gate, test runner, pressure/perf harness), `test/**`, `ai/src/**`, manifest/build entries of `package.json`.
- **DESKTOP-ONLY:** `desktop/**` (Electron `main.cjs`/`preload.cjs`, legacy `main.js`/`preload.js`, `verify.cjs`, `verdict.cjs`, `VHTray.cs`, assets), `dev.mjs` (dev launcher with mock AI/seed/dev accounts), desktop packaging sections of `package.json`, desktop UI automation scripts.
- **SERVER-NEW (to be built):** network gateway/TLS edge configuration and tests, remote/browser sessions, connected Electron client mode, service supervision + service account, instance/hospital identity boundary, job runner, central document storage integration, metrics/alerts/log sink, server admin console/first-run bootstrap, DICOM/analyzer/device bridge services, server artifacts, continuous security pipeline and certification evidence.

### 18.2 Finding origin tags and severity rule

- Every finding in `docs/VH-SEC-BASELINE-001.md` §2 carries an origin: **INHERITED-CORE (22 findings)**, **INHERITED-DESKTOP (2)**, **SERVER-NEW (9)** — 33 total across 28 SEC controls.
- **INHERITED-CORE** findings are rated by impact **once network-exposed** (any network client or authenticated staff browser), not by one local PC. Examples raised by that rule: missing object-level patient scope (F-06 High), NODE_ENV-dependent dev accounts on the shared router (F-02 High), optional/absent idempotency on money postings (F-12 High).
- **INHERITED-DESKTOP** findings go to a separate desktop hardening list (DH-01…DH-05) with their own priority; they block server stages only when they affect connected Electron clients (**SEC-20**).
- **SERVER-NEW** controls are built inside the stage that introduces the feature — never retrofitted afterwards.

### 18.3 Desktop hardening list (separate track)

DH-01 (Desktop P0, SEC-02/SEC-20): packaged build runs `dev.mjs` (mock AI, `exposeDevAccounts:true`, cookieSecure 0) and ships `dev-credentials.txt` + `dev.vault`; remove in production desktop packaging, delete/exclude legacy `main.js`/`preload.js`. DH-02 (P1, SEC-12): `dev.mjs` mock passphrase/key constants moved to test fixtures. DH-03 (P1, SEC-20): connected Electron client mode to be built in S3 with HTTPS-only server URL, origin/navigation policy, sandboxed preload, no local DB/dev mode. DH-04/DH-05 (P2): ACL/tray cleanup and duplicate legacy files.
None of these blocks S1/S2; DH-01 and DH-03 gate any connected Electron client (SEC-20) and the desktop distribution itself.

### 18.4 Revised S1–S8 sequence (binding; supersedes §13 stage order)

| Stage | Name | Scope | Security controls / findings | Exit gate |
|---|---|---|---|---|
| **S1** | **Shared-core security remediation** | Shared core only; **no server networking, gateway or remote sessions** | INHERITED-CORE × P0: SEC-01 (F-01 password storage/KDF), SEC-02 (F-02 explicit mode; dev-login/dev-accounts/seed unreachable), SEC-03 (F-04 sessions idle/rotation/revoke/cleanup), SEC-05 (F-06+F-07 object-level patient/document scope + denial audit), SEC-07 (F-09 SQL guard), SEC-09 (F-11 money calc policy), SEC-10 (F-12 required idempotency on all posting endpoints), SEC-11 (F-13 audit coverage/helper), SEC-12 (F-14 hardcoded passphrase constant removed) | All S1 findings closed with tests; **53/53 suites / 638 assertions green** via `scripts/run-tests.mjs`; atomicity + 23/23 invariants green; **22 packaged desktop scenarios re-run at the new build** and evidence re-stamped (standalone edition proven unbroken); no networking started |
| **S2** | **Shared-core security completion + server foundation** | Remaining INHERITED-CORE P1 (SEC-06, 08, 13, 17, 18, 19 F-22, 25, 26 F-30, 28) plus SERVER-NEW built with the feature: SEC-21 server DB protections (single-writer lock, pre-migration snapshot, lock/busy telemetry, kill -9 drill), SEC-23 instance/hospital identity (one DB per hospital per D1) + isolation tests, SEC-27 explicit data-root contract; explicit deployment modes; production desktop mode | SV-02, SV-03, SV-08 (server protections), SV-09, SV-18 (migration safety), SV-21 (service definition) | Mode separation proven (dev routes 404 in server modes, no seed); P1 shared-core findings closed; instance identity refuses mismatch; migration refuses without verified snapshot; suite + packaged evidence still green |
| **S3** | **Network edge, remote sessions, browser access** | First point server networking exists (only after S1 verified) | SERVER-NEW built here: SEC-14 TLS/proxy/HSTS/header-spoof tests, SEC-20 connected Electron client security (if approved), SEC-24 SAST/SCA/secret/DAST/fuzz pipeline live, SEC-04 MFA enforcement policy, SEC-15/16 Origin/CSP checks, SEC-28 edge limits; residual SEC-03 session hardening if any | HTTPS-only negative tests; spoof/Origin/CSRF tests; security scan baselines recorded; remote client meets SEC-20; evidence from production-mode build only |
| **S4** | **Central data services, jobs and communication** | With-feature SEC-18 extensions (quota/malware decision), job runner idempotency/lease, SSE membership checks, notification audit | SV-10, SV-11, SV-12 | Job exactly-once (no double money posting); backup-verified document store; live-message authz tests; invariants 23/23 |
| **S5** | **Administration, observability, service supervision** | With-feature SEC-19 F-23 (metrics/alerts/readiness split), SEC-27 service account/ACLs, admin action authorization + audit, SEC-06 admin UI | SV-15, SV-16, SV-21, service install | Browser admin onboarding/reset/department/health with audit; staged failure-drill alerts; supervised restart; kill -9 recovery |
| **S6** | **Backup, DR, installation and updates** | With-feature SEC-22 encrypted protected backups, isolated restore drills, artifact hashing/signing decision, update/rollback | SV-17, SV-18, SV-22 core | Nightly encrypted backup incl. documents+config; isolated restore drill passes integrity/counts/hashes/smoke; clean-machine install/upgrade/rollback on both OS; RPO/RTO measured |
| **S7** | **Integrations and workstations** | With-feature SEC-26 F-31 DICOM/analyzer/bridge authentication, MLLP TLS/allowlist closure, device/print matrix | SV-13, SV-14 | Contract tests; MLLP restricted/TLS + audited; scoped device credentials; remote-browser prints verified; simulated ≠ certified |
| **S8** | **Verification, certification and distribution** | TEST-006, ASVS applicability evidence, independent penetration test, final artifacts | SV-19, SV-20, SV-22 final | TEST-006 targets met or owner variance; pen-test highs/criticals closed and retested; ASVS no unverified High/L2 applicable items; final versioned artifacts |

**Owner-mandated sequencing rules encoded above:**
1. S1 is Shared-core security remediation covering all INHERITED-CORE findings on P0 controls (minimum list: password storage, default accounts, authorization/object-level checks, SQL parameterization, server-side money calculation, idempotent postings, audit integrity, secrets in code).
2. Server networking (gateway, remote sessions, browser access) is in S3 and cannot start before S1 is verified complete.
3. Every SERVER-NEW control is built in the stage that creates its feature (mapping in `docs/VH-SEC-BASELINE-001.md` §5.2).
4. INHERITED-DESKTOP findings stay on the desktop hardening list (§18.3) and block nothing except SEC-20/connected clients.
5. Every shared-core fix must pass the existing desktop regression registry — `node scripts/run-tests.mjs` (53 suites / 638 assertions, plus new S1 suites registered) and the packaged desktop harness scenarios re-run with evidence re-stamped at the new build — proving the standalone edition unbroken.
6. S0 fixes nothing: all findings above are classified, evidenced and sequenced only.

**S1 mandatory checklist (detail and tests in `docs/VH-SEC-BASELINE-001.md` §5.3):** password KDF/async hashing; explicit mode + removal of dev-account surfaces; session idle/rotation/revoke/cleanup; object-level authorization + denial audit + matrix suite; SQL regression guard; tariff/price policy; required idempotency keys on payments, bank transfers/deposits, invoice creation, payables/credits/returns, stock postings; uniform audit helper/coverage; removal of the hardcoded passphrase constant from the shared entry. S1 exit requires the full regression registry green and packaged desktop scenarios passing at the new build.

---

## 19. S0 closure — VH-SERVER-INIT-002 (v2) §A/§B, baseline reconciliation status and owner decisions

**Date:** 2026-12-15. **Scope of this section:** documentation only; no application code, schema, data, configuration, package or branch other than the closure commit was changed. No S1 or networking work started.

### 19.0 A0 — baseline reconciliation: **NOT_FOUND**

**File referenced:** `VH-Security-Target-Baseline.md` (owner's target baseline, SEC-01…SEC-32).
**Search executed:** `docs/`, `C:\Users\tariq\Documents`, `C:\Users\tariq\Desktop`, `C:\Users\tariq\Downloads`, `C:\Users\tariq\AppData\Local\hermes\composer-pastes`, `C:\Users\tariq\AppData\Local\hermes` (maxdepth 4–5), composer-paste index (latest paste is the VH-SERVER-INIT-002 text itself). Result: **NOT_FOUND**.
**Action per A0:** reported NOT_FOUND and stopped for A1–A3. **No document or control definitions were created, guessed, or substituted under the owner's IDs.** `docs/VH-SEC-BASELINE-001.md` remains the S0 register (28 controls, F-01…F-33, origins tagged) awaiting reconciliation once the owner's file is present; its SEC-xx definitions must not be treated as the owner's target baseline. Blueprint and `docs/server-sv-matrix.json` references were therefore **not** re-pointed (A2 blocked). A3 S1 control list re-check is pending reconciliation; pre-reconciliation S1 block remains SEC-01, 02, 03, 05, 07, 09, 10, 11, 12 plus the owner's accepted additions noted in §19.5 (F-03/DH-01, F-16, F-25 snapshot gate, F-06 split).

### 19.1 B1 — contradiction check (SV-05, SV-06, SV-08, SV-17, S0 verdict)

| Target | S0 conclusion | Counter-evidence searched | Result | Conclusion survived? |
|---|---|---|---|---|
| **SV-05** Identity & sessions | PARTIAL (sessions hashed/revocable; no rotation/idle timeout/admin revoke/cleanup; in-memory throttle) | `grep -nE "idle|rotate|rotation|revokeSession|disabled_at|revoke_all|last_seen" server/auth.mjs`; cleanup search across `server/ scripts/ db/` for `delete from auth_session` / purge | Supports PARTIAL: `resolveSession` checks revoked/disabled/expired and updates `last_seen_at`; `revokeSession` exists (logout/path); no idle timeout, no rotation, no `delete from auth_session` cleanup anywhere; dev DB had 63 auth_session rows | **Yes — PARTIAL stands** |
| **SV-06** Role/department/resource authorization | PARTIAL (route-level RBAC enforced; no patient/department/care-team scope; no break-glass) | `grep -nE "patient_id ?[!=]==|patient_id !==|patient_id ===" server/index.mjs server/*.mjs`; `grep -rniE "cross-patient|other patient|another patient|idor|object-level" test/*.mjs` | Found **data-consistency** checks, not access scope: `billing.createInvoice` `encounter_mismatch`; `insurance` `invoice_patient_mismatch`; `optical` prescription-patient check; tests for problem-to-other-encounter and optical other-patient refusal. Route reads (`patient.read`) still have no patient/department scope; no cross-patient authorization suite. | **Yes — PARTIAL stands** (nuance: some patient-consistency guards exist and were under-credited) |
| **SV-08** DB transactions & concurrency | PARTIAL (strong transactional core; no retry policy, single-writer lock, migration snapshot, lock telemetry, crash drill) | `grep -rnE "SQLITE_BUSY|busy_timeout|wal_checkpoint|pre-migration|snapshot before|lockfile|lock file" db/ server/ scripts/ test/`; `grep -rniE "kill -9|SIGKILL|crash recovery|simulated disconnect" test/ scripts/` | Only `busy_timeout = 5000` (`db/lib.mjs:17`), `wal_checkpoint(TRUNCATE)` on close (`server/index.mjs:2644`), harness `SQLITE_BUSY` counter (`scripts/mission-25.mjs:126`, measurement only). No retry wrapper, no lock file, no pre-migration snapshot, no crash/kill test. Existing core (withTx, failpoint atomicity, 23/23 invariants) confirmed. | **Yes — PARTIAL stands** |
| **SV-17** Backup/restore/DR | PARTIAL (VACUUM INTO + integrity + manifest exists; docs omitted; unencrypted; unscheduled; no off-host; old restore evidence) | `grep -nE "documents|VH_DOCUMENTS|blob" scripts/backup.mjs scripts/verify-restore.mjs scripts/checkpoint-verify.mjs docs/BACKUP-RECOVERY-REGISTER.md`; inspect `docs/baseline/restore-verification*.json` | `docs/BACKUP-RECOVERY-REGISTER.md:41-42` explicitly: blobs are not stored in the snapshot structure; `scripts/backup.mjs` has no documents handling (no matches); restore-verification files are old (schemaVersion 3 / migration 7). | **Yes — PARTIAL stands** |
| **S0 verdict** | PASS (blueprint complete) / conditional GO for S1 | Re-ran acceptance gate; checked `test-results.json`; `git log 8b7c329..HEAD`; read `docs/baseline/pressure-200.md` | Gate still FAILED (12 stale evidence build `2e8e6263` vs `69225667`; B08 open); baseline still 53/53 · 638/638. **HEAD moved during/after S0 from `8b7c329` to `4d10441`** adding `docs/baseline/pressure-200.{json,md,verify.json}` — a 200-employee in-process TEST-006 capacity probe: 118,300 offered over 61 min, 95,755 succeeded, 11,814 correct 409s, **10,731 transport faults (9.07%)**, P95 **7.692 s**, RSS 351.5 MB, single process CPU-bound (idle 5.4%), integrity 23/23, verdict **not certified at 200 users; 100-user/1,000-per-minute is the last fully clean point**. S0 statements "TEST-006 has not been run" are therefore qualified: the 200-user in-process probe now exists and fails capacity at 200 on this host; full browser/network/TLS TEST-006 remains unrun. | **Yes — S0 verdict survives** with two updated facts: HEAD is now `4d10441` (product code still `658c38f`; only pressure-200 evidence added), and SV-19's 200-user risk is now measured rather than projected |

### 19.2 B3 — S0 final verdicts (fixed sub-format)

**SV-05 Identity & sessions**
- **VERDICT:** PARTIAL
- **SCOPE:** authentication, session creation/expiry/revocation, MFA, throttle — shared core (`server/auth.mjs`, `server/mfa.mjs`, `server/index.mjs`)
- **EVIDENCE:** scrypt hashes (async verify), SHA-256 session digests, 8 h TTL, logout/reset revocation, TOTP + recovery codes; `server/auth.mjs:94-131,283-311`; tests auth 24/24, mfa 18/18; counter-evidence search found no idle timeout/rotation/cleanup/admin revoke
- **CONFIDENCE:** High
- **LIMITS:** no load/network test of sessions; TOTP secret plaintext at rest (F-16); throttle in-memory per process

**SV-06 Role, department and resource authorization**
- **VERDICT:** PARTIAL
- **SCOPE:** route authorization, role permissions, object/patient/department scope — `server/auth.mjs`, route guards in `server/index.mjs`, `server/comms.mjs`, `server/stock-locations.mjs`, `server/reports.mjs`
- **EVIDENCE:** 7-role `ROLE_PERMISSIONS`, `requirePermission` on routes, thread membership, stock-location access, report read_roles; data-consistency guards (billing `encounter_mismatch`, insurance, optical, medical-d problem test); no patient/department access-scope checks, no break-glass, no denial audit
- **CONFIDENCE:** High
- **LIMITS:** authorization matrix across all ~111 routes not exhaustively tested; partial mitigations mean gap size is bounded to read/IDOR scope and workflow scope, not absent RBAC

**SV-08 Database transactions and concurrency**
- **VERDICT:** PARTIAL
- **SCOPE:** transaction boundaries, SQL guards, idempotency, locking/retry, migration safety, crash recovery — `db/tx.mjs`, `db/lib.mjs`, services, `test/atomicity-test.mjs`, pressure/capacity evidence
- **EVIDENCE:** `withTx` BEGIN IMMEDIATE + SAVEPOINT; audit in same tx; SQL guards (`on_hand >= ?`, paid guards, versions, unique keys); failpoint atomicity suite; TEST-005 & TEST-006 23/23 invariants at 100/200 workers; absence of retry/lock/snapshot/crash-drill confirmed by grep
- **CONFIDENCE:** High
- **LIMITS:** single-host synthetic load; P10 capacity showed latency ceiling (p95 1.59 s at 40 back-to-back workers); no multi-process/service-mode crash test

**SV-17 Backup, restoration and disaster recovery**
- **VERDICT:** PARTIAL
- **SCOPE:** consistent snapshot, manifest/integrity, restore drills, document inclusion, encryption/scheduling/off-host — `scripts/backup.mjs`, `scripts/verify-restore.mjs`, `scripts/checkpoint-verify.mjs`, `docs/BACKUP-RECOVERY-REGISTER.md`
- **EVIDENCE:** VACUUM INTO + `pragma integrity_check` + SHA-256 manifest + JSON sidecar + prune; restore register confirms doc blobs excluded (lines 41–42); restore-verification artifacts old (schemaVersion 3 / migration 7); owner D7 sets RPO ≤ 1 h / RTO ≤ 4 h (unmeasured)
- **CONFIDENCE:** High
- **LIMITS:** no current-schema or server-mode restore drill; no large-volume timing; archive integrity is not operational restoration

**S0 overall verdict**
- **VERDICT:** PASS (blueprint complete; documentation-only). Conditional GO for S1 pending owner file `VH-Security-Target-Baseline.md` (reconciliation) and per §19.5/§18.4 rules.
- **SCOPE:** VH-SERVER-INIT-001 S0 inspection/architecture blueprint; security sequencing addendum; VH-SERVER-INIT-002 §A/§B closure (this section). No code/schema/data changes; no S1.
- **EVIDENCE:** `docs/SERVER-001-MASTER-BLUEPRINT.md`, `docs/server-sv-matrix.json`, `docs/VH-SEC-BASELINE-001.md`, `docs/baseline/server-s0-baseline.json`, `docs/baseline/test-results.json`, gate stdout, git history (`master` now `4d10441`, product code `658c38f`), `docs/baseline/pressure-200.md`
- **CONFIDENCE:** High for architecture/gap classification; Medium for schedule/capacity projections (provisional until TEST-006 networked run)
- **LIMITS:** A1–A3 reconciliation blocked (target baseline NOT_FOUND); gate FAILED (12 stale evidence + B08 open); capacity measured on one i3-4170 4-thread host with synthetic data; heading docs `TASK-STATE.md`/`PRODUCT-STATUS.md` remain stale; HM7 runtime capture still blocked

### 19.3 B2 — audit trail of commands executed (S0 + security addendum + this closure)

All terminal commands ran via bash (MSYS) in `C:\Users\tariq\Documents\VH`; exit statuses are as returned by the tool. File-tool operations are listed too. One command timed out (exit 124); all others exited 0 unless noted. The acceptance-gate pipeline row masks the gate's own exit through `tail` (printed `GATE FAILED`).

| # | Phase | Command / action | Exit / result |
|---|---|---|---|
| 1 | S0 | `ls -la && git status --short --branch && git log --oneline -15` | 0 |
| 2 | S0 | `cat AGENTS.md; cat package.json; ls docs; ls server db schema scripts test desktop web data` | 0 |
| 3 | S0 | `git rev-parse HEAD; git log --oneline 658c38f..HEAD; git status --porcelain; git merge-base --is-ancestor 658c38f HEAD` | 0 |
| 4 | S0 | `ls -la server/; wc -l server/*.mjs; ls docs/baseline docs/evidence docs/hm7` | 0 |
| 5 | S0 | read_file `docs/TASK-STATE.md` (lines 1–200) | ok |
| 6 | S0 | `node -e` parse `docs/baseline/test-results.json` and `docs/requirements.json` | 0 |
| 7 | S0 | `cat server/config.mjs start.mjs dev.mjs db/lib.mjs db/tx.mjs server/log.mjs` | 0 |
| 8 | S0 | `grep -n "^export \|^function" server/index.mjs; grep -n pathname routes` | 0 |
| 9 | S0 | read_file `server/index.mjs` lines 1–440 | ok |
| 10 | S0 | `cat desktop/main.cjs desktop/preload.cjs; head -60 server/diskcheck.mjs` | 0 |
| 11 | S0 | `grep -n "export " server/auth.mjs server/mfa.mjs server/secrets.mjs ... server/hl7/*.mjs` | 0 |
| 12 | S0 | `cat docs/PRODUCT-STATUS.md docs/PERF.md docs/PRODUCTION.md docs/ADR-001-database.md` | 0 |
| 13 | S0 | `cat docs/MASTER-PLAN.md docs/PRIORITY-REVIEW.md; head CERTIFICATION.md PARITY.md` | 0 |
| 14 | S0 | `git diff --stat 658c38f HEAD; cat pressure-100.md; node -e pressure-100.json` | 0 |
| 15 | S0 | `sed -n 1,200p server/catalogue.mjs` | 0 |
| 16 | S0 | `grep -rn "setInterval|setTimeout" server/*.mjs`; TLS/config greps; `sed -n 24,135p server/auth.mjs` | 0 |
| 17 | S0 | `head -120 scripts/backup.mjs; cat scripts/serve.mjs; head run-tests.mjs suite-registry.mjs` | 0 |
| 18 | S0 | `node -e` read-only `data/vh.db` counts (migration 42, 129 tables, 8 patients, 63 sessions); `git remote -v; git branch -a; git status --porcelain`; route count; `ls F:\VH-dist /F/VH-portable-test` | 0 |
| 19 | S0 | `grep -n "gl/sync|syncLedger"`; `head hl7/ingest.mjs mllp.mjs biometrics.mjs`; `cat .gitignore`; node requirements open list | 0 |
| 20 | S0 | `ls /f/; node -e original-requirements/parity-score; ls docs/evidence; grep scenario desktop/verify.cjs` | 0 |
| 21 | S0 | temp DB migrate probe (`migrate()` → 51 files, 142 tables, 76 triggers, 126 indexes) + rm temp | 0 |
| 22 | S0 | `node scripts/acceptance-gate.mjs \| tail -25`; scenario list; `tail docs/TASK-STATE.md`; `cat v50.sql v51.sql` | 0 (gate printed FAILED; pipeline exit 0) |
| 23 | S0 | `head scripts/reverify-all.mjs`; `cat docs/evidence/MED-01.json`; greps hospital/device/print | 0 |
| 24 | S0 | `sed -n 1,80p scripts/mission-25.mjs`; route startServer greps; gate file-walker greps | 0 |
| 25 | S0 | packaged dirs inspection (`F:\VH-portable-test/resources/app[/data]`, `VH-dist`), package.json | 0 |
| 26 | S0 | `sed -n 2600,2661p server/index.mjs`; grep close/checkpoint; ai vaultPath | 0 |
| 27 | S0 | write_file `docs/baseline/server-s0-baseline.json` | verified |
| 28 | S0 | write_file `docs/server-sv-matrix.json` | verified |
| 29 | S0 | write_file `docs/SERVER-001-MASTER-BLUEPRINT.md` | verified |
| 30 | S0 | patch blueprint (packaged-contents line) | applied |
| 31 | S0 | `node -e` JSON validation, `git status --porcelain`, section/wc counts | 0 |
| 32 | Addendum 1 | `grep -rn "VH-SEC-BASELINE-001\|SEC-20..." docs AGENTS README`; `ls docs \| grep -i sec`; `ls composer-pastes` | 0 (register absent) |
| 33 | Addendum 1 | `grep -rln "VH-SEC-BASELINE-001" Documents Desktop composer-pastes` | **124 (timeout 180 s)** |
| 34 | Addendum 1 | SQL interpolation grep (`select\|insert...\$\{`); body money tot; idempotency grep | 0 |
| 35 | Addendum 1 | system.hl7/dev-constant/audit-count/denial/audit-schema greps | 0 |
| 36 | Addendum 1 | `sed -n` optical.mjs 170–205, gl-sync.mjs 60–95, reports.mjs 335–375, v5.sql 22–40 | 0 |
| 37 | Addendum 1 | `grep -rn idempotencyKey web/*.js`; route money greps; banking.mjs 82–160 | 0 |
| 38 | Addendum 1 | reports.mjs audit grep; billing.mjs 186–235 & 100–135 | 0 |
| 39 | Addendum 1 | innerHTML/eval grep; index.mjs 1595–1628; documents route grep | 0 |
| 40 | Addendum 1 | `ls -la desktop/`; head main.js/preload.js; grep package.json desktop refs | 0 |
| 41 | Addendum 1 | write_file `docs/VH-SEC-BASELINE-001.md` | verified |
| 42 | Addendum 1 | patch `docs/VH-SEC-BASELINE-001.md` (summary correction) | applied |
| 43 | Addendum 1 | patch blueprint §13 heading/§0 readiness (2 patch calls) | applied |
| 44 | Addendum 1 | patch blueprint §18 security sequencing | applied |
| 45 | Addendum 1 | write_file scratch `update_sv_stages.mjs` | verified |
| 46 | Addendum 1 | `node update_sv_stages.mjs && git status --porcelain && node -e JSON validate` | 0 |
| 47 | VH-INIT-002 | `ls docs \| grep -i sec; ls composer-pastes; find Documents Desktop Downloads composer-pastes -iname "*Security*Target*Baseline*"` | 0 — **NOT_FOUND** |
| 48 | VH-INIT-002 | `git status --porcelain --branch; git log --oneline -3; git branch -a`; head paste; find hermes | 0 — **HEAD moved to 4d10441** |
| 49 | VH-INIT-002 | `git log --oneline 8b7c329..HEAD; git show --stat 4d10441; ls docs/baseline \| grep pressure-200` | 0 |
| 50 | VH-INIT-002 | SV-05/SV-06 counter-evidence greps (auth.mjs, auth_session cleanup, patient_id checks, IDOR tests) | 0 |
| 51 | VH-INIT-002 | SV-08/SV-17 counter-evidence greps (SQLITE_BUSY/busy_timeout/checkpoint/snapshot; kill -9; documents in backup/verify; restore-verification json) | 0 |
| 52 | VH-INIT-002 | read_file `docs/baseline/pressure-200.md` | ok |
| 53 | VH-INIT-002 | `node scripts/acceptance-gate.mjs 2>&1 \| tail -6; git config user.name/email; git branch --list s0/server-blueprint; node -e test-results` | 0 (gate printed GATE FAILED; pipeline exit 0) |
| 54 | VH-INIT-002 | `node -e` B4 capacity translation arithmetic | 0 |
| 55 | VH-INIT-002 | `sed -n 35,50p docs/BACKUP-RECOVERY-REGISTER.md`; `grep -n TEST-006 blueprint` | 0 |
| 56 | VH-INIT-002 | `grep -n "RPO\|RTO\|24 h\|D7" blueprint` | 0 |
| 57 | VH-INIT-002 | patch blueprint (SV-17/SV-19 rows; RPO row; TEST-006 paragraph; acceptance row; D7 row) | applied (5 patches) |
| 58 | VH-INIT-002 | patch blueprint §16 decision values | applied |
| 59 | VH-INIT-002 | patch blueprint §19 closure (this section) | applied |
| 60 | VH-INIT-002 | update baseline JSON with closure metadata (`node` script) | 0 (see report) |
| 61 | VH-INIT-002 | B5: `git checkout -b s0/server-blueprint`; `git add -- <4 explicit docs paths>`; `git commit -m ...`; `git rev-parse HEAD` | to confirm in report |

### 19.4 B4 — capacity translation to real hospital users (**PROPOSED until TEST-006**)

**Measured basis (same 4-thread i3-4170 / 8 GB host, single Node process, in-process loopback harness, synthetic data):**
- P10 capacity: ~83–87 req/s ceiling; certified level 40 back-to-back workers (0 faults, p95 1.59 s) — workers issue requests as fast as the server answers (no think time).
- TEST-005: 100 virtual employees at 10 actions/min each (1,000 actions/min = 16.7 req/s) → P95 181 ms, 0 transport faults, 23/23 invariants. In-process CPU 57.7 % idle.
- TEST-006 probe (commit `4d10441`, `pressure-200.md`): 200 virtual employees, 60 s ramp, ~1,938 actions/min offered (average ≈ 9.7 actions/min per employee) → P95 7.692 s, **9.07 % transport failures**, single process CPU-bound (idle 5.4 %), integrity 23/23, **not certified**. Last fully clean point: 100 users / 1,000 per minute.

**Assumed requests per user per minute (assumption, to be measured in TEST-006; includes screen refreshes, list polls, writes and print/download requests):**

| Role | Assumed req/user/min | Users at clean point (1,000 req/min budget) | Users at observed ceiling (1,938 req/min offered) |
|---|---:|---:|---:|
| Registrar / reception | 8 | 125 | 242 |
| Physician | 10 | 100 | 193 |
| Nurse | 12 | 83 | 161 |
| Pharmacist | 8 | 125 | 242 |
| Laboratory tech | 6 | 166 | 323 |
| Billing / finance | 8 | 125 | 242 |
| System/hospital admin | 4 | 250 | 484 |

**Blended hospital mix assumption** (registrar 10 %, physician 15 %, nurse 40 %, pharmacist 10 %, lab 10 %, billing 10 %, admin 5 %) → weighted **9.5 req/user/min**:
- Clean point 1,000 req/min ÷ 9.5 ≈ **105 concurrent active users** (0 faults, P95 ~181 ms on measured basis).
- Observed ceiling 1,938 req/min ÷ 9.5 ≈ **204 users** — matches the observed 200-user failure (9.07 % transport faults, P95 7.7 s).

**Proposed planning statement (PROPOSED, not certified):** on the measured hardware and single-process SQLite topology, plan for **~100 concurrently active clinical users** (weighted ~9.5 requests/min each) as the safe operating point; 200 simultaneous active users exceeds this host/process capacity and must not be promised. These are *concurrently active* users, not headcount (idle/logged-in-but-inactive staff consume far fewer requests). Network/TLS/proxy overhead, larger historical database and independent browser clients are not in these measurements. **TEST-006 (networked, browser, fixed hardware) is required before any certified user number is published.** Owner decision D10 sets the fixed trigger (API P95 > 500 ms, write-lock P95 > 200 ms, or any transport/SQLITE_BUSY failure → client/server DB review).

### 19.5 C — owner decisions recorded (2026-12-15, VH-SERVER-INIT-002)

| ID | Owner decision (recorded verbatim in substance) |
|---|---|
| D1 | **Isolation:** one database + one server instance per hospital, with an immutable instance/hospital ID verified at startup and stamped on backups, logs and audit records. No tenant columns now. |
| D2 | **TLS:** mandatory reverse proxy; backend binds `127.0.0.1` only; contract tests prove non-loopback connections are refused. |
| D3 | **Server OS for first certified release:** Windows Server 2022 and 2025 x64. Windows 10 excluded (out of support). Windows 11 Pro only as a documented pilot option. Linux kept portable, certified later. |
| D4 | **Gate/evidence:** product hash scope = explicit allowlist manifest of shipped files; test-only scripts excluded; documented; re-stamp once. |
| D5 | **Desktop production mode:** packaged desktop never uses `dev.mjs`, dev accounts, mock data, dev vaults or dev credential files. |
| D6 | **MFA:** mandatory for system admin, hospital admin, finance roles with posting/refund/approval rights, and any remote session. TOTP secrets encrypted at rest. |
| D7 | **Backups:** RPO ≤ 1 hour, RTO ≤ 4 hours; documents included; encrypted; one off-host copy. |
| D8 | **DICOM/medical images:** out of scope for VH Server v1 (separate PACS workstream); store references only. |
| D9 | **Independent penetration test** required before go-live with real patients. |
| D10 | **Keep SQLite.** Trigger a move to a client/server database only if TEST-006 at the certified workload shows API P95 > 500 ms, write-lock P95 > 200 ms, or any transport/SQLITE_BUSY failure. |

These decisions supersede the recommendations in §16.2 where they differ (D2/D3/D5/D6/D7/D8/D10 are now settled). **S1 changes accepted by the owner:** add F-03/DH-01 containment as first item (S1-01); add F-16 (TOTP plaintext, P0 under D6); add pre-migration snapshot gate (from F-25); split F-06 into design (S1-08 → STOP, report S1-01…S1-08, wait for `APPROVED — implement F-06`) then implementation (S1-09). S1 execution order and branch rules are recorded in the mission brief; **S1 has not started** — this closure stops at §A/§B.

### 19.6 B5 — closure commit

Branch `s0/server-blueprint` created from `master` @ `4d10441`; committed by explicit path only:
`docs/SERVER-001-MASTER-BLUEPRINT.md`, `docs/VH-SEC-BASELINE-001.md`, `docs/server-sv-matrix.json`, `docs/baseline/server-s0-baseline.json`.
Commit hash reported in the closure report (`git rev-parse HEAD` on the branch). The working tree previously had these four files untracked from S0; no other files staged. Pressure-200 evidence remains from the pre-existing `4d10441` commit on master and is not part of this closure commit.

---

**END OF S0 (closure: A blocked on NOT_FOUND `VH-Security-Target-Baseline.md`; B complete except reconciliation-linked A2/A3; C decisions recorded; S1 not started).**

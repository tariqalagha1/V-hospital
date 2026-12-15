# VH-SEC-BASELINE-001 — security baseline, inheritance map and sequencing register

**Status:** established in S0 (VH-SERVER-INIT-001 addendum: Security Sequencing), 2026-12-15
**Baseline inspected:** `master` @ `8b7c3291965ede8a78cd5a4cf37d1a45d76b206d` (product code identical to `658c38f`), schema v51, 53 suites / 638 assertions green, gate FAILED (12 stale evidence + B08 open)
**Companions:** `docs/SERVER-001-MASTER-BLUEPRINT.md` (§7 threat model, §8 security architecture, §18 S0 amendments), `docs/server-sv-matrix.json`, `docs/baseline/server-s0-baseline.json`

> Note on provenance: no `VH-SEC-BASELINE-001` file existed in the repository at the time of this pass. The control register below is the formalisation of the S0 security baseline (blueprint §7–§8: STRIDE threat model + OWASP ASVS applicability matrix) into numbered SEC controls so that every finding can carry an inheritance tag. Control identifiers are document-local to this register; they are not HM7 requirement IDs.

**Scope rule (owner mandate):** VH Server reuses the existing desktop application core. Any weakness in the shared core becomes network-reachable once the server runs. The existing desktop build is therefore in security scope for S0 — but only for code the server will reuse. INHERITED-CORE findings are rated by their impact **once network-exposed**, not by their impact on a single local PC.

**S0 rule:** classify, evidence and sequence only. Nothing in this document has been fixed.

---

## 1. Codebase zones

### 1.1 SHARED CORE — code reused by the server (and the desktop)

| Area | Files / modules |
|---|---|
| HTTP/router and config | `server/index.mjs`, `server/config.mjs`, `server/errors.mjs`, `server/failpoint.mjs`, `server/log.mjs`, `server/diskcheck.mjs` |
| Authentication, users, roles, MFA, secrets | `server/auth.mjs`, `server/mfa.mjs`, `server/secrets.mjs`, `server/administration.mjs`, `scripts/create-user.mjs` |
| Business services — clinical | `server/patients.mjs`, `server/clinical.mjs`, `server/orders.mjs`, `server/nursing.mjs`, `server/wards.mjs`, `server/nurse-requests.mjs`, `server/checkins.mjs`, `server/treatmentplans.mjs`, `server/materials.mjs`, `server/biometrics.mjs`, `server/lab.mjs`, `server/catalogue.mjs` |
| Business services — pharmacy/stock | `server/pharmacy.mjs`, `server/stock.mjs`, `server/stock-locations.mjs`, `server/stocktake.mjs`, `server/returns.mjs`, `server/procurement.mjs` |
| Business services — money/ERP | `server/billing.mjs`, `server/finance.mjs`, `server/banking.mjs`, `server/payables.mjs`, `server/credits.mjs`, `server/gl.mjs`, `server/gl-sync.mjs`, `server/gl-recon.mjs`, `server/company.mjs`, `server/insurance.mjs`, `server/optical.mjs` |
| Scheduling, comms, tasks, reports, forms | `server/scheduling.mjs`, `server/comms.mjs`, `server/tasks.mjs`, `server/reports.mjs`, `server/forms.mjs` |
| Integration core | `server/mllp.mjs`, `server/hl7/parser.mjs`, `server/hl7/ingest.mjs`, `server/ai.mjs`, `ai/src/**` (vault/keystore/agent) |
| Data access / schema / transactions / audit | `db/lib.mjs` (`openDb`, `migrate`, `audit`), `db/tx.mjs` (`withTx`), `db/seed.mjs`, `db/schema/v1.sql`…`v51.sql` |
| Shared UI | `web/index.html`, `web/app.js`, `web/departments.js`, `web/boot.js`, `web/styles.css` |
| Server entry and shared tooling | `start.mjs` (headless production entry), `scripts/serve.mjs`, `scripts/backup.mjs`, `scripts/verify-restore.mjs`, `scripts/checkpoint-verify.mjs`, `scripts/acceptance-gate.mjs`, `scripts/run-tests.mjs`, `scripts/suite-registry.mjs`, `scripts/mission-25.mjs`, `scripts/stress.mjs`, `scripts/verify-stress.mjs`, `scripts/perf-bench.mjs`, `test/**`, `AGENTS.md`, `package.json` (manifest + build section — shared file, desktop packaging fields are desktop-only), `README.md` |

### 1.2 DESKTOP-ONLY — Electron shell, local process management, local paths/devices, desktop verification

| Area | Files / modules |
|---|---|
| Electron shell / process manager | `desktop/main.cjs` (spawns bundled Node + `dev.mjs`, picks loopback port, `%LOCALAPPDATA%` data dir, window security options, `VH_CAPTURE`/`VH_VERIFY` hooks), `desktop/preload.cjs` |
| Legacy/duplicate shell files | `desktop/main.js`, `desktop/preload.js` (older copies shipped by `desktop/**/*` in build files) |
| Desktop harness and tray | `desktop/verify.cjs`, `desktop/verdict.cjs`, `desktop/VHTray.cs`, `desktop/assets/**`, packaging sections of `package.json` (`build`, `extraResources`, `portable`/win target) |
| Development launcher | `dev.mjs` (mock AI provider, `data/dev.vault`, seed, `dev-credentials.txt`, `exposeDevAccounts: true`, `allowInsecureConfig: true`) |
| Desktop/UI automation scripts | `scripts/*-scenario.py`, `scripts/*-ui.py`, `scripts/verify-restore`? (shared — see above); py automation files are desktop test tooling |

### 1.3 SERVER-NEW — does not exist yet (built with the feature, never retrofitted)

Network gateway / TLS edge configuration and tests; remote/browser session exposure; service supervision (Windows Service/systemd unit, service account, file ACLs); instance/hospital identity boundary; durable background job runner; central document storage abstraction/backup integration; server metrics/alerting/log sink; server admin console/first-run bootstrap; remote Electron client mode (SEC-20); MLLP transport hardening if not solved in shared core; DICOM/analyzer/device-bridge services; server distribution artifacts; SAST/DAST/SCA/fuzz/pentest continuous pipeline and certification evidence.

---

## 2. Findings register (every finding tagged by origin)

Origins: **IC = INHERITED-CORE**, **ID = INHERITED-DESKTOP**, **SN = SERVER-NEW**.
Severity for IC/ID findings is rated by network-exposed impact (IC) or distribution/desktop impact (ID). For SN findings it is the expected severity once the feature exists.
Priorities: **P0** = required before any network exposure / mandatory in S1 when inherited-core; **P1** = required before production / built with the feature; **P2** = hygiene.

### 2.1 Control baseline and findings

| SEC | Control | Pri | Finding(s) — origin — severity — summary | Evidence | Stage |
|---|---|---|---|---|---|
| SEC-01 | Password storage & credential hashing | P0 | **F-01 IC · Medium** — scrypt N=16384 r=8 p=1 with per-user salt and async verify is correct, but KDF cost is below OWASP N=2^17 target; `hashPassword` uses synchronous `scryptSync` (~1.2 s on this CPU) and blocks the event loop during account create/reset; no rehash-on-login/parameter-version upgrade path | `server/auth.mjs`, `server/config.mjs`, `docs/PERF.md`, `docs/SECRETS.md`, `test/auth-test.mjs` | **S1** |
| SEC-02 | Account lifecycle, default/dev accounts, bootstrap | P0 | **F-02 IC · High** — deployment mode is inferred from `NODE_ENV`; any non-production start (`NODE_ENV` unset) defaults `exposeDevAccounts:true`, seeds demo users, and exposes unauthenticated `POST /api/auth/dev-login` and `GET /api/auth/dev-accounts` on the shared router; no explicit `VH_MODE`; `start.mjs` without `NODE_ENV=production` (with passphrase set) is therefore a dev-account-enabled server. **F-03 ID · High** — packaged `F:\VH-portable-test` runs `dev.mjs` with `VH_COOKIE_SECURE=0`, `exposeDevAccounts:true`, mock AI and contains `resources/app/data/dev-credentials.txt` + `dev.vault`. (Inactive `system.hl7` interface user has no password and `is_active=0` — verified acceptable control.) | `server/config.mjs:21`, `server/index.mjs:155-256,343-361`, `dev.mjs:44`, `desktop/main.cjs:startServer`, packaged artifact listing, `db/schema/v5.sql:32-33` | **S1** for F-02; **desktop list DH-01** for F-03 |
| SEC-03 | Session management | P0 | **F-04 IC · Medium** — sessions are 256-bit random, stored as SHA-256 digest, `HttpOnly/SameSite=Lax/Secure(prod)`, revoked on logout/password change/reset; gaps: fixed 8 h absolute TTL only (no idle timeout, no rotation), no admin session list/revoke-all, expired sessions never purged (63 rows in dev DB), login throttle is in-memory per process | `server/auth.mjs` (`createSession`, `resolveSession`, `revokeSession`, `checkLoginRate`), `docs/SECRETS.md` | **S1** |
| SEC-04 | MFA & recovery | P1 | **F-05 SN · Low** — TOTP + 10 hashed single-use recovery codes + challenge burn-out are implemented; no enforcement policy for network-exposed privileged roles (policy + config belong with the server identity stage) | `server/mfa.mjs`, `test/mfa-test.mjs`, `docs/SECRETS.md` | **S3** |
| SEC-05 | Authorization enforcement & object-level checks | P0 | **F-06 IC · High** — every route resolves the actor from the session and checks `requirePermission`, but there is no object-level/patient scope: any holder of `patient.read` can open any patient chart/document/encounter by id (`GET /api/patients/:id/chart`, `GET /api/documents/:id` require only `patient.read`); no department/care-team boundary; break-glass does not exist. **F-07 IC · Medium** — 401/403/404 denials are returned without audit rows; no uniform scope-assertion helper; no consolidated IDOR/authorization regression suite (thread membership and stock-location access are partial mitigations) | `server/auth.mjs` (`ROLE_PERMISSIONS`, `requirePermission`), `server/index.mjs` route guards (e.g. lines 876-905, 1599-1609), `server/comms.mjs`, `server/stock-locations.mjs` | **S1** |
| SEC-06 | Role/profile & permission governance | P1 | **F-08 IC · Medium** — permission table is hardcoded in `server/auth.mjs`; `can()` falls back to the legacy `role` label when `staff_profile` is absent (inconsistent authorization source); no admin API/UI to assign roles, departments or review permission drift (create-user CLI only) | `server/auth.mjs:30-57`, `server/repo.mjs`, `scripts/create-user.mjs` | **S2** (shared-core fallback/definitions); admin UI **S5** |
| SEC-07 | SQL parameterization / injection | P0 | **F-09 IC · Low** — inspection found all user values bound with `?`; dynamic SQL identifier fragments exist only from fixed module constants (`optical.mjs` literal `strftime(...)` as `now`; `gl-sync.mjs` `pages(table, where)` internal constants; `reports.mjs` `DATASETS` whitelist + validated filter/sort keys; `db/seed.mjs` fixed table list; `administration.mjs`/`credits.mjs` fixed fragments). No exploitable injection found. Finding is the absence of a guard/test preventing a future interpolation of input | `server/optical.mjs:186-200`, `server/gl-sync.mjs:76-88`, `server/reports.mjs:22-147,322-380`, `server/administration.mjs:85`, `db/seed.mjs:51`, `server/index.mjs` route queries | **S1** (regression guard + SAST rule) |
| SEC-08 | Input validation & error handling | P1 | **F-10 IC · Medium** — validation is ad hoc per route (`Number(...)`, inline checks), no uniform schema layer; generic catch returns `err.message` to clients on 500 (SQLite/driver messages may leak internals); no request-size/type policy beyond body caps | `server/index.mjs:180-195,2630-2646`, service modules | **S2** |
| SEC-09 | Server-side money calculation & totals | P0 | **F-11 IC · Low** — totals are recomputed server-side (`recomputeTotals`) in integer cents; routes do not accept client totals (only explicit business inputs such as payment amount, unit price, opening balances). Observation/finding: `unitCents` on invoice lines is accepted from any `invoice.edit` holder rather than always derived from `price_item` tariff; audited but price can be set arbitrarily; decide tariff/override policy | `server/billing.mjs` (`resolveLine`, `recomputeTotals`, `addLine`, `updateLine`, `createInvoice`), `server/index.mjs` payment route, `docs/PERF.md` | **S1** (policy + guard/audit test) |
| SEC-10 | Idempotent postings & duplicate prevention | P0 | **F-12 IC · High** — GL postings are idempotent by event key and patient payments have replay/conflict semantics when a key is supplied, **but** idempotency is optional on `takePayment`, supplier payments, credits, supplier returns, and absent on `postTransaction`/`transfer`/`depositPatientPayment`, invoice creation, stock receipt/adjustment/return. The UI generates keys for cash payments; the server does not require them; bank transfer generates a random group per call; double-submit/retry can double-post money or stock | `server/billing.mjs:257-330`, `server/payables.mjs:201-240`, `server/credits.mjs:73-95`, `server/returns.mjs:99-165`, `server/banking.mjs:82-160`, `server/stock.mjs` (`receive`/`adjust`), `web/app.js:1348`, `web/departments.js:527` | **S1** |
| SEC-11 | Audit trail integrity & coverage | P0 | **F-13 IC · Medium** — `audit_event` is append-only by trigger (no update/delete) and audit rows are written inside the same transaction as the mutation; gaps: denials are not audited; `server/reports.mjs` defines a local `audit()` helper writing rows without `actor_label` (inconsistent schema population); PHI read coverage is partial (document reads audited, chart/encounter reads not); no audit export/integrity verification; no tamper-evidence beyond append-only trigger | `db/lib.mjs:59-65`, `db/schema/v1.sql:204-227`, `server/reports.mjs:262-267`, `server/index.mjs` catch/denial paths, count: 140+ `audit(db` call sites across services | **S1** |
| SEC-12 | Secrets in code & configuration | P0 | **F-14 IC · Medium** — shared `server/index.mjs` silently sets `process.env.VH_KEY_PASSPHRASE = 'vh-insecure-test-passphrase'` whenever a caller passes `allowInsecureConfig` (dev/tests use it; no production path does, but the constant lives in the shared server entry and a misconfigured caller would encrypt secrets with a public value). **F-15 ID · Low** — `dev.mjs` hardcodes mock vault passphrase `'vh-dev-mock'` and mock provider key `'sk-dev...0000'` (mock-only, not a real credential). Secret-pattern scan of the tree reports 0 real secrets (`test/security-test.mjs`) | `server/index.mjs:163-170`, `dev.mjs:29-31`, `test/security-test.mjs`, `docs/SECRETS.md` | **S1** for F-14; **desktop list DH-02** for F-15 |
| SEC-13 | Secret encryption & key management | P1 | **F-16 IC · Medium** — TOTP secrets are stored plaintext base32 in `app_user.totp_secret` despite the existing AES-256-GCM `server/secrets.mjs` facility (biometrics already encrypted with purpose `biometric`); vault passphrase rotation has no re-wrap tool and backups do not cover provider-key recovery | `server/mfa.mjs` (`beginEnrollment`/`confirmEnrollment`), `server/secrets.mjs`, `server/biometrics.mjs`, `docs/SECRETS.md` | **S2** |
| SEC-14 | Transport encryption & edge security | P1 | **F-17 SN · High** — server process speaks plaintext HTTP; TLS is documented as an external reverse-proxy contract (`docs/PRODUCTION.md` §3) but no config template, HSTS, proxy-header spoofing test, request timeout or network negative test exists; `VH_TRUST_PROXY` parsing implemented | `server/config.mjs`, `server/index.mjs:185,97-108`, `docs/PRODUCTION.md`, `test/security-test.mjs` | **S3** |
| SEC-15 | CSRF & browser session integrity | P1 | **F-18 IC · Low** — double-submit CSRF enforced on all mutating routes except `/api/auth/login`, `/api/auth/mfa/verify`, `/api/auth/dev-login` (dev-login disappears with S1 F-02); constant-time compare; cookie intentionally readable; no explicit Origin/Referer check; proxy HTTPS enforcement untested | `server/auth.mjs:244-281`, `server/index.mjs:110,195` | **S3** (Origin/HTTPS checks with edge) |
| SEC-16 | XSS / content security | P1 | **F-19 IC · Low** — CSP `default-src 'self'`, `script-src 'self'`, no inline scripts/styles; only `innerHTML` use is literal spinner markup in `web/app.js`; DOM text rendering otherwise; remote-origin CSP for a connected client needs regression test (SEC-20) | `server/index.mjs:97-108`, `web/app.js:1632,1657`, `web/*.js` | **S3** |
| SEC-17 | File upload & path traversal | P1 | **F-20 IC · Medium** — documents are content-addressed (`sha256.ext`), MIME allowlist pdf/jpg/png/txt, 2 MB cap, atomic write 0600, hash verified on read, download forced `attachment` with sanitised filename, no user-controlled path; gaps: MIME trusts the client-declared type (no magic-byte sniff), base64 JSON only, no malware scan, no per-patient/global quota, no orphan sweeper | `server/catalogue.mjs`, `server/index.mjs:1581-1615` | **S2** |
| SEC-18 | Document storage integrity & backup consistency | P1 | **F-21 IC · Medium** — `scripts/backup.mjs` backs up SQLite only; document blobs (`VH_DOCUMENTS_DIR`/`data/documents`) are excluded from backup/manifest/restore; deleted/missing blobs handled per request only; no versioning/folders | `scripts/backup.mjs`, `server/catalogue.mjs:20-29,127-180`, `docs/BACKUP-RECOVERY-REGISTER.md` | **S2** (inclusion/consistency), extended **S4/S6** |
| SEC-19 | Logging, monitoring & PHI-safe logs | P1 | **F-22 IC · Medium** — structured JSON request log exists but writes only stdout/stderr; `VH_LOG_DIR` is passed by Electron and ignored by the logger; no file sink, rotation, retention or permission policy; error messages may carry PHI/internal text into logs; no denial/admin alerts. **F-23 SN · Medium** — no metrics endpoint, liveness/readiness split, alert rules or notification path | `server/log.mjs`, `server/index.mjs` health/ready, `desktop/main.cjs` env, `docs/PRODUCTION.md` | **S2** for F-22; **S5** for F-23 |
| SEC-20 | Connected Electron client security | P1 | **F-24 SN · High** — no connected/remote Electron client mode exists today; current Electron is loopback-only and sandboxed (`nodeIntegration:false`, `contextIsolation:true`, `sandbox:true`, minimal preload, loopback navigation guard) but launch path is the desktop dev entry. When a connected Electron client is built it must enforce: HTTPS-only configured server URL, strict origin/navigation/window-open policy, CSP compatibility, no local DB/dev-mode/mock AI, no shipped dev credentials or vault, certificate validation, scoped credential storage and update path. Desktop-only findings affecting this control: **DH-01 (High)** (dev-mode artifact/credentials) and **DH-03** | `desktop/main.cjs`, `desktop/preload.cjs`, packaged listing, `docs/PRODUCTION.md` §3 | **S3** (built with remote-client mode); desktop list gating if artifact reused |
| SEC-21 | Database transactions & concurrency integrity | P0 | **F-25 SN · Medium** — shared transactional core is verified PASS (BEGIN IMMEDIATE + SAVEPOINT `withTx`, audit in same tx, SQL guards, optimistic versions, unique idempotency/event keys, append-only triggers, failpoint suite, TEST-005 23/23 invariants). Server-new protections still needed: single-writer process lock, pre-migration verified snapshot gate, busy/lock telemetry and retry policy, WAL/checkpoint policy, kill -9 recovery drill in service mode | `db/tx.mjs`, `db/lib.mjs`, `server/failpoint.mjs`, `test/atomicity-test.mjs`, `docs/baseline/pressure-100-verify.json`, `docs/ADR-001-database.md` | **S2** |
| SEC-22 | Backup, restore & recovery security | P1 | **F-26 IC · Medium** — `VACUUM INTO` snapshot with `integrity_check`, SHA-256 manifest and prune works; backups are unencrypted, stay on the same host, have no schedule/off-host protected destination, no measured RPO/RTO, and restore drills predate the current schema/server mode | `scripts/backup.mjs`, `docs/BACKUP-RECOVERY-REGISTER.md`, `docs/ADR-001-database.md` | **S6** (with encoder/protected destination; docs inclusion **S2**) |
| SEC-23 | Hospital / tenant isolation boundary | P0 | **F-27 SN · High** — zero hospital/tenant/facility-id columns across 142 tables; no instance identity in config/health/audit; isolation model undecided (recommended D1: one database + one instance per hospital, explicit instance id and startup mismatch refusal + isolation tests). A server makes multi-client access real, so the boundary must be built with the server foundation | fresh v51 schema column scan (0 matches), `server/config.mjs`, `server/patients.mjs`, `server/gl.mjs` | **S2** |
| SEC-24 | Security verification pipeline | P1 | **F-28 SN · Medium** — internal suites (secret scan, config gates, auth/MFA, role assertions) exist; no SAST, SCA, DAST, API security or business-logic matrix, fuzzing, ASVS evidence record or independent penetration test | `test/security-test.mjs`, `test/auth-test.mjs`, `test/mfa-test.mjs`, `docs/SECRETS.md` | **S3** (pipeline live with network) → continuous; **S8** certification |
| SEC-25 | Dependency & supply-chain management | P1 | **F-29 IC · Low** — zero runtime npm dependencies (strong control); devDependencies use caret ranges (Electron `^31.7.7`, `electron-builder ^24.13.3`), packaged Node runtime is copied from external `F:/VH-runtime/node` without recorded hash, no advisory monitoring or SBOM/release checksums | `package.json`, `package-lock.json`, build `extraResources` | **S2** (pin/lock/verify, advisory review); artifact hashing **S6/S8** |
| SEC-26 | Device/bridge & integration authentication | P1 | **F-30 IC · Medium** — shared-core MLLP listener accepts plaintext unauthenticated HL7 v2 on loopback by default (opt-in via `VH_MLLP_PORT`); duplicate MSH-10 protection and validation are good. **F-31 SN · Medium** — no DICOM/analyzer/device-bridge transport authentication exists; when built (S7) must use scoped device credential/mTLS, source allowlist, audit, no local DB | `server/mllp.mjs`, `server/hl7/ingest.mjs`, `start.mjs`, `docs/hm7/RECON-001…` | **S2** for F-30 hardening; **S7** for F-31 |
| SEC-27 | Installation, service account & file permissions | P1 | **F-32 SN · Medium** — no server install/service account/file ACL model; shared defaults place DB under `repoRoot/data` (`vh.prod.db`) and documents under `repoRoot/data/documents` when env vars are unset; backup files inherit user ACLs; no installer | `server/config.mjs:15`, `server/catalogue.mjs:27-29`, `scripts/backup.mjs`, `docs/PRODUCTION.md` | **S2** (explicit data-root contract) / **S6** (install/service account) |
| SEC-28 | Rate limiting & abuse resistance | P1 | **F-33 IC · Medium** — only login has a per-IP in-memory throttle (5/15 min, resets on restart, not shared across processes); no general API rate limits, request/header timeouts, concurrency caps or lockout persistence; single Node process means one blocking operation affects all clients | `server/auth.mjs:283-311`, `server/index.mjs` request handler | **S2** (shared-core basics) / **S3** (edge limits) |

### 2.2 Findings summary

| Origin | Count | Findings | S1 (INHERITED-CORE × P0) | Later stages |
|---|---|---|---|---|
| INHERITED-CORE | **22** | F-01, 02, 04, 06, 07, 08, 09, 10, 11, 12, 13, 14, 16, 18, 19, 20, 21, 22, 26, 29, 30, 33 | **10**: F-01 (SEC-01), F-02 (SEC-02), F-04 (SEC-03), F-06 + F-07 (SEC-05), F-09 (SEC-07), F-11 (SEC-09), F-12 (SEC-10), F-13 (SEC-11), F-14 (SEC-12) | S2: F-08, F-10, F-16, F-20, F-21, F-22, F-29, F-30, F-33 (9); S3: F-18, F-19 (2); S6: F-26 (1) |
| INHERITED-DESKTOP | **2** | F-03, F-15 | — desktop hardening list (DH-01, DH-02, DH-03…) | Separate; blocks only SEC-20 / connected-client use |
| SERVER-NEW | **9** | F-05, 17, 23, 24, 25, 27, 28, 31, 32 | — | S2: F-25, F-27, F-32 (part); S3: F-05, F-17, F-24, F-28; S5: F-23, F-32 (part); S6: F-32 (part); S7: F-31; S8: F-28 closure |

Total **33 findings** (22 INHERITED-CORE · 2 INHERITED-DESKTOP · 9 SERVER-NEW).

**S1 block (INHERITED-CORE × P0 controls):** SEC-01 (F-01), SEC-02 (F-02), SEC-03 (F-04), SEC-05 (F-06, F-07), SEC-07 (F-09), SEC-09 (F-11), SEC-10 (F-12), SEC-11 (F-13), SEC-12 (F-14). SEC-21 is also P0, but the shared control verifies PASS and its only finding is SERVER-NEW (F-25), so it is built in S2 with the server foundation. SEC-13 (TOTP plaintext) is P1 → S2 per the priority rule; the owner may promote it to S1 at no sequencing cost.

---

## 3. Severity rule (inheritance-adjusted)

- **INHERITED-CORE** findings are scored by impact on a **network-exposed server** (possible attacker: any network client or any authenticated staff member with a browser), not by one local PC's threat model. Example: a missing object-level check is Low on a single-user desktop; it is **High** (IDOR over PHI) on a server.
- **INHERITED-DESKTOP** findings are scored by impact on the desktop distribution and on connected clients if any (SEC-20); they do not block server stages unless the artifact/client is part of the server deployment (connected Electron client).
- **SERVER-NEW** findings are scored by expected production impact and must be implemented inside the stage that introduces the feature — never deferred to a hardening pass afterward.

---

## 4. Separate desktop hardening list (does not block server stages unless SEC-20)

| ID | Priority | Finding | Control link | Action | Blocks server stages? |
|---|---|---|---|---|---|
| DH-01 | **Desktop P0** (distribution hygiene) | Packaged app runs `dev.mjs` with mock AI, `exposeDevAccounts:true`, `VH_COOKIE_SECURE=0`; `resources/app/data/` contains `dev-credentials.txt` and `dev.vault`; `desktop/main.js`/`preload.js` legacy copies also shipped | SEC-02, SEC-20 | Production desktop mode; remove dev data from artifact; delete/stop shipping legacy shell files; re-verify packaged scenarios | No — blocks distribution/connected-client use (SEC-20) and applies immediately if this build is ever used as a connected Electron client |
| DH-02 | Desktop P1 | `dev.mjs` hardcodes mock vault passphrase `'vh-dev-mock'` and mock key `'sk-dev...0000'` | SEC-12 | Move mock fixtures to test-only module/fixture; never ship `dev.mjs` in release packages | No |
| DH-03 | Desktop P1 | Electron shell has loopback-only navigation/window-open guards and no remote server URL support | SEC-20 | When connected-client mode is approved, build it in S3 with HTTPS-only server URL, origin/navigation policy, sandbox/preload constraints, no local DB/dev mode | Only when connected Electron clients are scheduled (S3) |
| DH-04 | Desktop P2 | `%LOCALAPPDATA%` data dir and 0600 credential file are appropriate; installer/ACL verification absent; `VHTray.cs` launcher is dev fallback | SEC-27 | Verify directory ACLs and remove tray fallback from release; document | No |
| DH-05 | Desktop P2 | Duplicate legacy files `desktop/main.js`, `desktop/preload.js` are included by `desktop/**/*` though `package.json` `main` is `desktop/main.cjs` | SEC-20 hygiene | Remove or exclude from build; confirm harness uses `.cjs` | No |

---

## 5. Sequencing rules and revised S1–S8

Owner-mandated rules applied to the blueprint sequence (supersedes blueprint §13 stage order):

1. **S1 = "Shared-core security remediation"** — all INHERITED-CORE findings mapping to P0 controls (minimum: password storage, default accounts, authorization/object-level checks, SQL parameterization, server-side money calculation, idempotent postings, audit integrity, secrets in code). No server networking.
2. **Server networking (gateway, remote sessions, browser access) is not scheduled before S1 is verified complete** — it sits in S3, after S1 and S2.
3. **SERVER-NEW controls are built inside the stage that creates the feature**, never added afterwards (mapped per control in §5.2).
4. **INHERITED-DESKTOP findings go to the desktop hardening list (§4)** with their own priority; they do not block server stages unless they affect connected Electron clients (SEC-20).
5. **Every shared-core fix passes the existing desktop regression registry** (53 suites / 638 assertions + packaged desktop scenarios re-run at the new build), so the standalone edition is proven unbroken.

### 5.1 Revised stage order

| Stage | Name | Security content (SEC controls) | Domains / build content | Exit gate |
|---|---|---|---|---|
| **S1** | **Shared-core security remediation** | INHERITED-CORE P0: SEC-01, 02 (F-02), 03, 05, 07, 09, 10, 11, 12 (F-14). Explicit mode refusal removes dev-login/dev-accounts/seed from any server-reachable path; object-level patient scope; idempotency required on postings; audit coverage; dev passphrase constant removed | Shared core only (`server/`, `db/`, `web/` where needed). No network exposure, no gateway, no remote sessions | All S1 findings closed with tests; **53/53 suites / 638 assertions green**; atomicity + invariants green; **22 packaged desktop scenarios re-run green at the new build** and requirement evidence re-stamped (per gate policy); no server networking started |
| **S2** | **Shared-core security completion + server foundation** | Remaining INHERITED-CORE P1 (SEC-06, 08, 13, 17, 18, 19 F-22, 25, 26 F-30, 28) + SERVER-NEW built here: SEC-21 (single-writer lock, pre-migration snapshot, lock/busy telemetry, kill -9 drill), SEC-23 (instance/hospital identity guard + isolation tests), SEC-27 data-root contract; explicit deployment modes; production desktop mode (DH-01 desktop config), service wrapper groundwork | SV-02, SV-03, SV-08 server protections, SV-09, SV-18 migration safety, SV-21 service definition | Shared-core P1 closed; mode separation proven (dev routes 404, no seed in any server mode); same suite + packaged evidence unbroken; instance identity refuses mismatch; migration requires verified snapshot |
| **S3** | **Network edge, remote sessions and browser access** | SERVER-NEW controls built with the feature: SEC-14 (TLS/proxy contract, HSTS, spoof tests), SEC-20 (connected Electron client security if approved), SEC-24 pipeline live, SEC-15/16 origin/CSP checks, SEC-04 MFA policy, SEC-28 edge limits; SEC-03 session items residual if any | SV-04, SV-05 network identity completion, SV-07 server security layer, remote client mode (DH-03) | HTTPS-only tests; spoofing/CSRF/Origin tests; SAST/SCA/secret/DAST/fuzz baseline recorded; remote client satisfies SEC-20; no network stage evidence based on dev-mode build |
| **S4** | **Central data services, jobs and communication** | SERVER-NEW with feature: document central store quota/scan decision, job runner lease/idempotency, SSE membership checks (SEC-18 extended, SEC-24 fuzz targets), notification audit | SV-10, SV-11, SV-12 | Job exactly-once/idempotency (no double money posting); backup-verified document store; live message authz tests; invariants 23/23 |
| **S5** | **Administration, observability, service supervision** | SERVER-NEW with feature: SEC-19 F-23 metrics/alerts/probes split, SEC-27 service account/ACLs, admin action audit/authorization, SEC-06 admin UI | SV-15, SV-16, SV-21, service install | Browser admin onboarding/reset/department/health with audit; failure-drill alerts; supervised restart; kill -9 recovery |
| **S6** | **Backup, DR, installation and updates** | SERVER-NEW with feature: SEC-22 encrypted protected backups & restore drills, artifact hashing/signing decision (SEC-25/27), update/rollback | SV-17, SV-18, SV-22 core | Nightly encrypted backup incl. documents+config; isolated restore drill passes; clean-machine install/upgrade/rollback both OS; RPO/RTO measured |
| **S7** | **Integrations and workstations** | SERVER-NEW with feature: SEC-26 F-31 DICOM/analyzer/bridge authentication, MLLP TLS/allowlist closure, print/device matrix | SV-13, SV-14 | Contract tests; allowlisted/TLS MLLP; scoped device credentials audited; remote-browser prints verified; simulated ≠ certified |
| **S8** | **Verification, certification and distribution** | SERVER-NEW closure: SEC-24 ASVS evidence + independent penetration test; TEST-006; final artifacts | SV-19, SV-20, SV-22 final | TEST-006 targets met or owner variance; pen-test high/critical closed; ASVS no unverified High/L2 applicable items; final versioned artifacts |

### 5.2 SERVER-NEW controls and the stage that builds them

| SEC | Control | Built in |
|---|---|---|
| SEC-04 | MFA enforcement policy for network roles | S3 |
| SEC-14 | TLS/edge/gateway security | S3 |
| SEC-19 (F-23) | Metrics, liveness/readiness, alerts | S5 |
| SEC-20 | Connected Electron client hardening | S3 (only if remote client approved; otherwise documented N/A) |
| SEC-21 (F-25) | Server DB protections (lock, snapshot gate, telemetry, crash drill) | S2 |
| SEC-23 | Hospital/instance isolation boundary | S2 |
| SEC-24 | Security verification pipeline | S3, continuous through S8 |
| SEC-26 (F-31) | DICOM/analyzer/bridge authentication | S7 |
| SEC-27 | Service account, ACLs, install security | S2 (paths) / S5 (service) / S6 (installer) |
| SEC-22 (encryption/schedule) | Protected backup destinations and restore drills | S6 (doc inclusion S2) |

### 5.3 S1 mandatory checklist (verified at exit)

| Control | Minimum requirement | Test/evidence required at S1 exit |
|---|---|---|
| SEC-01 Password storage | KDF parameters raised or formally documented with rehash path; hashing non-blocking | auth suite + timing probe; evidence recorded |
| SEC-02 Default accounts | Explicit deployment mode; dev accounts/dev-login/dev-accounts unreachable in every non-dev mode; no seed outside explicit dev/test; packaged desktop dev artefacts removed from server paths | Route 404 assertions in production mode; config matrix test; suite green |
| SEC-03 Sessions | Idle timeout + rotation or documented equivalence; admin revoke; expired-session cleanup; persistent throttle decision | auth/session tests incl. expiry/idle/revoke |
| SEC-05 Authorization/object-level | Object-level scope checks on patient/encounter/document/order routes with deny tests; denial audit | new authorization matrix suite (allow/deny/cross-patient); audit row on denial |
| SEC-07 SQL parameterization | Regression guard/SAST rule; test proving identifiers internal-only | scan/test evidence |
| SEC-09 Server-side money | Confirm totals server-derived (test); decide tariff/override policy for unit price | billing tests + policy note |
| SEC-10 Idempotent postings | Required idempotency keys + unique constraints on all money/stock posting endpoints; replay/conflict semantics; concurrent duplicate tests | idempotency suite for payments, bank tx/transfer, invoice create, payables/credits/returns, stock receive/adjust |
| SEC-11 Audit integrity | Uniform audit helper (incl. reports), denial + privileged action audit, schema consistency | audit coverage tests; append-only triggers still pass atomicity suite |
| SEC-12 Secrets in code | Remove hardcoded passphrase constant from shared entry; explicit test-only config with no silent env mutation | config refusal test; secret scan 0 hits |

**Standalone-edition proof (rule 5):** S1 cannot close until `node scripts/run-tests.mjs` reports all 53 suites / 638 assertions green (new suites included in registry), `test/atomicity-test.mjs` and `scripts/verify-stress.mjs` invariants pass, and the packaged desktop harness scenarios are re-run against the new build with evidence re-stamped — the standalone desktop edition is proven unbroken by the shared-core security changes.

---

## 6. What was NOT done in S0

No finding in this register has been remediated. No code, schema, migration, config, package or test file was changed; the only writes were this document and the amendments to `docs/SERVER-001-MASTER-BLUEPRINT.md`, `docs/server-sv-matrix.json` and `docs/baseline/server-s0-baseline.json`. No server networking was configured or exposed. Sequence is documented; implementation starts only when S1 is authorized.

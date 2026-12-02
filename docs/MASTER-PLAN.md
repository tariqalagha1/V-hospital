# VH master execution plan

Owner: autonomous agent session. Last updated: 2026-11-28.
Scope authority: VH-RECON-003 (continuous reconstruction and certification).

## 0. Current position

| item | value |
|---|---|
| Reference product | Hospital Manager 7 (Vertikal Systems SRL), .NET 4.7.2 WinForms, SQLite, 243 tables |
| VH parity (weighted) | **26.9%** — `docs/parity-score.json`, method in `docs/PARITY.md` |
| Regression baseline | **211/211** across thirteen suites (`docs/baseline/regression-baseline.txt`) |
| Load campaign | 40/80/160/320 workers measured; **certified 80 workers, 3 processes, 0 faults, 23/23 invariants**; 320 not certified (31 client-side failures). `docs/PHASE-10.md`, `docs/ADR-001-database.md` |
| Transactional integrity | every mutation atomic, 13/13 injected-failure scenarios (`test/atomicity-test.mjs`) |
| Performance | all PERF-01 budgets PASS (`docs/PERF.md`): read 7 ms, write 6–8 ms, sign-in 258–361 ms, read-during-sign-in 4 ms |
| Backup | `C:\Users\tariq\Documents\VH-backups\P10-01-app-20261128-214518` (121 files + SHA-256 manifest) + `P10-01-db.db`; rollback point `P9-01-app-20261128-171439` |
| Restore proof | `docs/baseline/restore-verification-p8.json` (P8); P9/P10 snapshots verified with `pragma integrity_check = ok` |
| Schema version | v11 (… → billing → diagnosis uniqueness → accession sequence → pharmacy stock) |

## 1. Phase ledger

| # | Phase | State | Evidence |
|---|---|---|---|
| A | Preserve achievement (backup, baseline, restore proof) | **DONE** | backup dir + `restore-verification.json` + `regression-baseline.txt` |
| B | Recover parity evidence and matrix | **DONE** | `docs/PARITY.md`, `docs/evidence/hm7-*.json`, `docs/parity-score.json` |
| C1 | MFA/TOTP, recovery codes, secure recovery | **DONE** | `test/mfa-test.mjs` 18/18 (RFC vectors, replay, burn-out, recovery, reset-clears-MFA) |
| C2 | Encryption at rest + credential management | **DONE** | `server/diskcheck.mjs` + production gate (refuses unproven volume), `test/security-test.mjs` 9/9, `docs/SECRETS.md` |
| C3 | HL7 v2 inbound (MLLP), validation, duplicate protection | **DONE** | `test/hl7-test.mjs` 20/20; wired via `VH_MLLP_PORT` in `start.mjs` |
| C4 | Functional/database parity recovery | next (raises parity rows) | — |
| C5 | Remaining original modules (pharmacy, billing, inpatient, reports) | queued | — |
| C6 | Arabic + English with RTL/LTR | queued | — |
| C7 | Electron shell + Windows installer | queued (network dependency risk) | — |
| C8 | Integration / security / performance / regression sweep | queued | — |

## 2. Controls in force (brief §D)

| Control | Mechanism | Verified by |
|---|---|---|
| No regression | full suite before each phase closes; baseline hash recorded | `docs/baseline/regression-baseline.txt` |
| No fabricated HM7 features | every parity row cites an evidence file; UNVERIFIED is a valid state | `docs/PARITY.md` method section |
| No hardcoded credentials | passwords generated (`generatePassword`), demo creds only in `data/` (git-ignored, mode 0600) | `auth-test`: "database holds no plaintext password" |
| No demo data in production | `createServer` seeds only when `NODE_ENV !== production` | production run: `0 patients (none seeded)` |
| No licence bypass | reference trial gate untouched; VH has its own account model | `docs/EVIDENCE.md` §5 |
| No destructive DB change without backup | migrations run in a transaction; backup + restore verification script | `scripts/verify-restore.mjs` |
| Synthetic data only | seed patients are invented (MRN-1002xx) | `db/seed.mjs` |
| No clinical deployment claim | `docs/PRODUCTION.md` gap table | — |
| No secrets in output | keys never in bodies/logs/errors; MFA secrets shown once at enrolment only | `ai/test` redaction tests, `mfa-test` |

## 3. SA-01 / PERF-01 / UES-01 (applied throughout)

The brief names three standards without defining them. Interpreted here as:

* **SA-01 — security acceptance gate**: no route without an explicit permission; every denial
  audited; secrets never logged or echoed; parameterised SQL only; append-only tables where
  history matters. *Check*: `test/auth-test.mjs` + `test/mfa-test.mjs` must pass before a phase closes.
* **PERF-01 — performance budget**: reads ≤ 150 ms, writes ≤ 250 ms, sign-in ≤ 2000 ms (KDF
  dominated), and a read issued during a sign-in ≤ 150 ms (proves the KDF does not block the
  event loop). *Check*: `scripts/perf-bench.mjs` → `docs/baseline/perf.json`, summarised in
  `docs/PERF.md`. Current: 7 / 6-8 / 258–361 / 4 ms — all PASS.
* **UES-01 — usability standard**: every destructive or consequential action shows its
  consequence before commit; AI text is visibly staged and never enters the chart unaccepted;
  role limits explained in place ("your role cannot …"); no dead ends after an error.

These are enforced by review of each phase's diff and by the assertions above.

## 4. Next actions (in order)

1. **C2**: disk-encryption preflight (`server/diskcheck.mjs`) wired into `start.mjs`; secrets
   inventory doc; verify vault passphrase handling in production mode.
2. **C3**: MLLP listener + HL7 parser (ADT^A08, ORM^O01, ORU^R01), duplicate control-id table,
   validation errors surfaced as rejects, mapping into `patient`/`clinical_order`/`result`.
3. **C4/C5**: raise parity by implementing pharmacy → prescriptions → dispensing, then billing
   (invoice → claim), then inpatient wards; each adds rows to `docs/parity.json`.
4. **C6**: locale files + logical CSS properties + RTL switch; Arabic translations for the shell.
5. **C7**: Electron shell; if the registry is unreachable, deliver the shell + build script and
   mark the packaging step BLOCKED with the evidence.
6. **C8**: full sweep + performance measurements + final parity re-render.

## 5. Escalation log

| date | blocker | state |
|---|---|---|
| — | none yet | — |

Genuine blockers only (licensing, external credentials, architecture change, production deploy).

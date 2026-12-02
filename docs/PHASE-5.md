# Phase 5 — preservation, parity evidence, MFA, encryption at rest

Executed under VH-RECON-003 §A–C1/C2. No approval gates were requested.

## A. Preservation — evidence

| Item | Result |
|---|---|
| Source backup | `C:\Users\tariq\Documents\VH-backups\P4-01-app-20261128-131618` |
| Contents | `vh-source.tar.gz` (112 KB) + extracted tree + `MANIFEST.sha256` over 43 files |
| Tarball SHA-256 | `b8b72c1b0c77e62055c3d08016d10dae28909c94ee0e24c40c8aa8a568e5b35e` |
| Baseline assertions | 77/77 at phase 4 (`docs/baseline/regression-baseline.txt`) |
| Source hash at baseline | `152dea0d70603dce3be2c3a174e309331199f625af6a9a849abb9352d11ca7db` |
| Restore proof | `docs/baseline/restore-verification.json` — backup `integrity: ok`, restored copy `integrity: ok`, schema v3, counts identical to live (6 patients / 3 encounters / 4 orders / 2 results / 4 notes / 4 audit / 6 users), sign-in `200`, encounter `200`, 2 orders read from the restored chart |

The restore check is a **functional** proof, not a file-copy proof: `scripts/verify-restore.mjs`
boots a real server against the restored copy, signs in with a known account, and reads a chart.
Two bugs in that script were caught and fixed while doing it (wrong id type, then a logic error
that only exercised the first patient).

## B. Parity — method and result

**16.4% weighted parity** over 67 units: 3 MATCHED, 3 ENHANCED, 10 PARTIAL, 51 MISSING.

Denominator: 58 UI feature surfaces derived from the reference product's **165 distinct
`VS_GroupUIPermission.PermissionKey` rows** (8 module groups), plus 12 cross-cutting capabilities
observed in its assemblies and database. Weights: MATCHED/ENHANCED 1, PARTIAL 0.5, MISSING/
UNVERIFIED/BLOCKED 0. Full table: `docs/PARITY.md`; data: `docs/parity.json`;
score: `docs/parity-score.json`; renderer: `scripts/render-parity.mjs`.

New evidence gathered this phase:

* `docs/evidence/hm7-feature-inventory.json` — the permission-key→feature tree (58 features).
* `docs/evidence/hm7-inventory.json` — 243 tables (70 non-empty), 10 modules, 12 form templates
  (177 template fields), **86 report templates**, 3 roles, 2,475 group-UI permission rows,
  169 medical tests, 216 currencies, 3 patients, 7 consultations.
* Their AI tables are **empty** in the demo database (`VS_AIModel` 0 rows, `VS_AIPrompt` 0 rows) —
  the AI feature ships unconfigured.

Per-module parity: Medical 22%, Base 17%, Cross-cutting 33%, ERP/Office/Messaging/Communication 0%.

Explicitly **not** claimed: implementation test success is not parity. The clinical spine is
verified; billing, pharmacy, inpatient, reporting and forms are absent.

## C1. MFA / TOTP — verified

`test/mfa-test.mjs` — **18/18**:

* RFC 4226 appendix D vectors (10) and RFC 6238 SHA-1 vectors (6) match exactly.
* 160-bit secrets, base32 with separator tolerance and hard rejection of junk.
* Replay guard: a code cannot be reused within its 30 s step.
* Enrolment → confirm → **10 single-use recovery codes** returned once.
* Password alone now yields a challenge, never a session (asserted: no session cookie).
* Wrong code counted; 5 failures burn the challenge (429), and a later correct code cannot
  revive it.
* Recovery code signs in once; second use rejected; remaining count drops to 9.
* Disable requires the password.
* **Admin password reset clears MFA** (secret + confirmation + recovery codes), so a lost
  authenticator is recoverable — verified end to end.
* Every step audited: `auth.mfa_challenge`, `auth.mfa_enabled`, `auth.mfa_failed`,
  `auth.mfa_recovery_used`, `auth.mfa_disabled`, and `auth.login` records which factor was used.

UI: sign-in gains a second step (authenticator code ↔ recovery code toggle); *Account security*
offers enrolment with the `otpauth://` URI, a confirmation field, and a one-time recovery-code
sheet; disabling requires the password.

## C2. Encryption at rest — verified

SQLite here has no SQLCipher, so the control is the volume plus a hard refusal:

* `server/diskcheck.mjs` reports `encrypted: true | false | null` via BitLocker (Windows),
  EFS fallback, or LUKS (Linux).
* `evaluateDiskPolicy` treats **unknown as unsafe**; production refuses to serve unless the
  volume is proven encrypted or `VH_ALLOW_UNENCRYPTED_DISK=1` is set (logged as `policy: override`).
* Measured on this host: `BitLocker: encrypted=null (query unavailable …)` → production start
  **refuses** with an actionable message and exit 78. That is the correct fail-closed result on a
  non-elevated session, and it is recorded, not hidden.
* `docs/SECRETS.md` inventories every secret, where it lives, its protection and rotation path.
* `test/security-test.mjs` — **9/9**: policy matrix, config gates, ACL check on `data/`
  (no `Everyone`/`BUILTIN\Users` grant), and a secret-pattern scan of 65 files with a
  self-test proving the detector actually catches keys.

Two problems found in my own work here: I asserted POSIX mode `600` on a Windows host (wrong —
NTFS uses ACLs, now checked properly), and the BitLocker query timed out at 8 s (raised to 15 s
and reported as `unknown` with the reason).

## Regression status

**104 assertions** across six suites, all passing:

```
ai/test/self-test.mjs      19
test/auth-test.mjs         24
test/mfa-test.mjs          18
test/security-test.mjs      9
test/orders-test.mjs       18
test/api-test.mjs          16
```

No phase-1..4 behaviour changed except: schema v4 (additive), `login` may now return
`mfaRequired`, and the readiness assertion derives the schema version instead of hardcoding it.

## Next

C3 — HL7 v2 inbound over MLLP: ADT^A08, ORM^O01, ORU^R01, MSH-10 duplicate protection,
validation rejects, mapped onto `patient` / `clinical_order` / `result`.

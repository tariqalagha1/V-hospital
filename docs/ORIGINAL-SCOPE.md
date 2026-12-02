# VH — original scope (recovered)

Recovered from the project's own artefacts, not from conversation. Sources are listed against each claim;
anything that could not be recovered is marked **UNKNOWN** rather than guessed.

## 1. What VH was meant to be

An independent, clean-room reconstruction of **Vertikal Systems Hospital Manager 7**: study the reference
installation, extract its behaviour into an evidence-backed specification, rebuild it as a modern desktop
hospital application, then certify functional parity against the original.

The approved pipeline was: *HM7 reference → static and runtime analysis → functional specification → VH
reconstruction → parity certification*. Evidence for this: `docs/ADR-001-database.md`,
`docs/MCS-01-MATRIX.md`, `docs/parity.json` (methodology block), `docs/HM7-INSURANCE-DISCOVERY.md`, and the
read-only reference database at
`C:/Users/Win10/AppData/Local/Vertikal Systems/Hospital Manager 7/demo.db.db3`.

## 2. What the reference product was measured as

| measure | value | source |
|---|---|---|
| tables in the HM7 demo database | 243 (243 `VS_*` objects observed, 240 classified) | `docs/ADR-001-database.md`, `docs/hm7/` |
| functional parity inventory | **67 features** across 7 modules | `docs/parity.json` |
| parity at last certification | **27.61 %** (weighted 18.5 / 67) | `docs/parity.json` → `score` |
| status split | MATCHED 5 · ENHANCED 3 · PARTIAL 21 · MISSING 38 | `docs/parity.json` |

Module split of that inventory: Base (4 missing, 2 partial), Medical (4 matched, 11 missing, 12 partial),
ERP (11 missing, 5 partial), Communication/Messaging (2 missing), Office (3 missing, 1 partial),
Cross-cutting (3 enhanced, 1 matched, 7 missing, 1 partial).

**Recorded inconsistency:** the methodology text in `docs/parity.json` describes a 58-surface denominator
while the file itself scores 67 surfaces. The 27.61 % figure comes from 67. This is noted, not silently
"corrected", because rewriting it would destroy the audit trail.

## 3. What was observed vs inferred vs extended

- **Observed** — database structure, permission keys (`VS_GroupUIPermission.PermissionKey`), screen
  inventory and insurance workflow: `docs/parity.json`, `docs/hm7/`, `docs/HM7-INSURANCE-DISCOVERY.md`.
- **Inferred** — behaviour not directly exercised against the reference, recorded as PARTIAL or UNVERIFIED
  in the inventory rather than as parity.
- **Owner-approved extensions** — capabilities VH has that HM7 did not: accounts payable with three-way
  matching, banking and reconciliation, optical retail, tasks and events, AI assistance, MFA. These are
  deliberately outside the 67-feature parity denominator and cannot raise the 27.61 % figure.

## 4. The four-phase roadmap (unchanged)

1. **Alpha** — integrated hospital application: navigation, departmental workspaces, working services.
2. **Beta** — complete the verified original functionality plus the approved enhancements.
3. **RC1** — parity, security, reliability, performance, backup/recovery and installer certification.
4. **Production** — independent validation and explicit owner approval.

No fifth phase exists, and no phase has been entered early.

## 5. What the current reconstruction covers (high level)

25 modules, 31 server modules, 146 API routes, schema v29 with 91 tables, 30 test suites and a packaged
Electron build with a scenario harness. Per-module detail — code, backend, interface, graphical
verification, HM7 parity, acceptance — is in `docs/MASTER-PARITY-MATRIX.json`.

## 6. UNKNOWN — not recoverable from the repository

- The original **HM-01 … HM-10** mission briefs: no file with that numbering exists under `docs/`. The
  phase records present are `PHASE-1.md` … `PHASE-11-R1.md`, `MASTER-PLAN.md` and `MCS-01-MATRIX.md`.
- The original 254-index count could not be re-derived: the reference database is readable but the
  inventory documents record 243 tables / 254 indexes without the index list itself.
- Whether every HM7 screen was inventoried: the 67 features are the recorded denominator; any screen not in
  that list is unknown rather than absent.

These are marked UNKNOWN in the matrix; nothing was invented to fill them.

# VH — product status (reconciliation)

Verified at this pass against the live tree and the acceptance gate, not from memory:
**schema v29 · 91 tables · 32/32 suites · 416/416 assertions · build `31ac4defdfa8341c` · gate FAILED with 7 mandatory requirements outstanding (6 accepted).**
Machine-readable form: `docs/MASTER-PARITY-MATRIX.json`. Recovered scope: `docs/ORIGINAL-SCOPE.md`.

## A. What we originally intended to build

A clean-room reconstruction of Hospital Manager 7 whose behaviour is certified against the reference
product, measured on a 67-feature parity inventory (27.61 % at last certification), plus a set of
owner-approved extensions HM7 never had.

## B. What we have actually built

25 modules backed by 31 server modules and 146 API routes over 91 tables: patients, encounters, notes,
orders, laboratory, nursing/NEWS2, wards, scheduling, pharmacy with dispensing units and FEFO batch
allocations, stock, billing with payment-linked deposits, insurance records, finance shifts, procurement,
payables with three-way matching, banking with reconciliation, optical retail, tasks, communications, forms,
documents, AI assistance (read-only to clinical data), roles/permissions with MFA, append-only audit, and a
packaged Electron application with a scenario harness.

## C. What has been operationally verified

**Graphically, inside the packaged application** (recorded under `docs/evidence/`, stamped to the build):

| workflow | evidence | what it proved |
|---|---|---|
| patient payment → bank deposit | `FIN-01.json` (scenario `deposits`) | one deposit per payment, linked ids, duplicate refused 409 with unchanged balance, idempotent replay, conflicting key rejected |
| duplicate revenue prevention | `FIN-02.json` | retry replays the original payment; a reused key with a different amount is a conflict |
| medication dispensing | `MED-01/02/03.json` (scenario `medication`) | 4 then 6 units dispensed through the pharmacy controls, status `partially_dispensed → dispensed`, **10 units charged on one invoice** |

Earlier graphical runs (banking transfer, procurement receipt, payables match/approve/pay, dashboard KPIs,
department navigation) are recorded in session history and the deployed harness, but predate the current
build and would need re-running to certify this build.

## D. What matches the original HM7

From the 67-feature inventory: **5 MATCHED** (patient search/detail, core records, permissions, audit and
one cross-cutting capability) and **3 ENHANCED**. Nothing beyond that is claimed as parity.

## E. What remains incomplete

- **38 features MISSING**, **21 PARTIAL** in the parity inventory.
- Radiology and reports exist as department headings only — no imaging module, no report designer.
- Insurance claim batch export, HM7 general ledger, analyser interface, HM7 slot templates: unverified.
- No module has been certified against observed HM7 screen behaviour in this pass; parity therefore stays
  at **27.61 %** and is not recalculated from table, route or assertion counts.

## F. What may have been forgotten

- The HM-01…HM-10 mission briefs are **not in the repository** — the phase records present are
  `PHASE-1…11`. Their content is UNKNOWN rather than assumed.
- The 254-index inventory has no stored list; only the table count is recoverable.
- HM7 modules with no VH counterpart at all: imaging edit, billable/not-billable drug rules, inpatient
  administration, check-ins, nurse prescriptions, nurse transfer requests, patient materials, biometrics,
  treatment-plan code workflows, company/ERP modules (11 MISSING in ERP alone).

## G. What is blocked

- **Installer**: `electron-builder --win` fails at the code-signing step on a symlink privilege error
  (non-fatal; the unpacked application is the delivery vehicle).
- Nothing else. Every open requirement is work, not blockage.

## H. Exact remaining requirements

Corrective queue — **5 accepted, 8 open** (the queue, not this document, is authoritative):

`GUI-01``GUI-02` Laboratory · `GUI-03` Radiology · `GUI-04` Appointments · `GUI-05` Billing ·
`GUI-06` Messages · `B07` Reports and printing · `B08` Remaining verified HM7 functionality.

Recovered original scope beyond the queue: the 38 MISSING and 21 PARTIAL parity features, none of which may
be waived without owner authorization.

## I. Current verified baseline

schema v29 · 91 tables · 32/32 suites · 416/416 assertions · build `738bb92f2944efe6` ·
checkpoint `P12-BETA-08-app-20261201-200629` · gate **FAILED (8 outstanding)**.

## J. Next executable tasks

1. `GUI-01` Wards — graphical admission/transfer/discharge in the packaged app, evidence, gate.
2. `GUI-02` Laboratory, `GUI-03` Radiology (needs the imaging surface to exist first), `GUI-04`
   Appointments, `GUI-05` Billing, `GUI-06` Messages.
3. `B07` Reports and printing — the largest MISSING block; the report designer is absent, not partial.
4. `B08` — fold the remaining MISSING/PARTIAL parity features into the same queue.

**Corrective-question distinction:** 13/13 corrective acceptance would mean the corrective queue is clear.
It would **not** mean the product has HM7 parity — parity is measured only by the 67-feature inventory.


## Update — denominator resolved and original backlog expanded

- **58 vs 67 resolved.** The methodology narrative was wrong, not the denominator: the inventory holds
  **55 UI surfaces** (Medical 27, ERP 16, Base 6, Office 4, Communication 1, Messaging 1) + **12
  cross-cutting** = 67. Reference evidence re-read from the HM7 demo database: **165 distinct
  VS_GroupUIPermission.PermissionKey rows, 244 tables, 254 indexes**. The text was corrected to 55;
  **the score is unchanged at 18.5/67 = 27.61 %** and parity.json history records the correction.
- **docs/original-requirements.json** now holds **59 executable requirements** (21 PARTIAL + 38 MISSING),
  each with feature id, module, area, documented gap, acceptance criteria and required evidence.
  **B08 is no longer a catch-all**: the gate rejects B08 while any of those 59 remains open.

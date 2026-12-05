# VH — development priority review

Question: **why is ERP the dominant workstream, and is that technically necessary?**
Method: read-only. No code, schema, requirement, parity or sequence change was made to answer it. Numbers come from
`scripts/priority-evidence.mjs`, `docs/parity.json`, `docs/original-requirements.json`, `git log` and the live
development database.

---

## 1. What is actually outstanding

| module | total surfaces | MATCHED | ENHANCED | PARTIAL | MISSING | outstanding |
|---|---|---|---|---|---|---|
| **Medical** | 27 | 4 | 0 | 13 | 10 | **23** |
| **ERP** | 16 | 0 | 0 | 8 | 8 | **16** |
| Base | 6 | 0 | 0 | 1 | 5 | 6 |
| Office | 4 | 0 | 0 | 0 | 4 | 4 |
| Communication / Messaging | 2 | 0 | 0 | 0 | 2 | 2 |
| Cross-cutting | 12 | 1 | 2 | 4 | 5 | 8 |

Medical is the only module with matched surfaces — and they are the four basics: `Patients`, `PatientsList`,
`Diagnoses`, `DrugPrescriptions`. Everything that makes the chart clinically useful (labs, imaging, nursing, ward
stock) is PARTIAL. ERP has **none**: every ERP row is PARTIAL (8) or MISSING (8), i.e. nothing on the money side has
been demonstrated equivalent to the reference, although most of it now exists in code (below).

One documentation asymmetry is worth stating: the two ERP requirement records carry evidence arrays, while **no
Medical requirement record does** — nine clinical surfaces have packaged evidence behind them (MED-01…03, GUI-01…06)
but it is recorded against scenarios, not against the requirement. That makes clinical work look less evidenced than
it is, which is a second reason the money side reads as "the only real work". 

### The 23 outstanding Medical surfaces

**13 PARTIAL, all examined, each with a concrete clinical gap:**

| surface | gap |
|---|---|
| PatientChart | no problem list, no imaging viewer, no merged timeline |
| Consultations | no consultation locking, pricing, or treatment-plan linkage |
| PatientDocuments | no folders, scanner, OCR, versioning |
| MedicalRecords | no structured findings from the form engine |
| Laboratory / Laboratory_Edit | no analyser interface, specimen worklists, rejection workflow; 14 starter tests vs the reference's 169 |
| Imaging / Imaging_Edit | no DICOM store or viewer, no modality worklist, no measurement/annotation |
| Pharmacy | no e-prescription transmission, controlled-drug register, pharmacist verification |
| BillableItems | no price list wired into the encounter, no automatic invoice, no insurance split |
| NurseNotes | no nurse templates or shift handover |
| NurseInventory / Removal | no ward sub-stores, requisitions, barcode scanning, threshold approval, wastage report |
| PatientsBiometrics, PatientMaterials, TreatmentPlanCodesWorkflow | partial clinical detail |

**10 MISSING, none examined** (discovery work, not scoped build work): BillableDrugs, NotBillableDrugs, Inpatients,
Administration, Checkins, NursePrescriptions, NurseTransferRequests, plus the three partial-detail rows above that are
marked unexamined in the matrix.

### The 16 outstanding ERP surfaces

8 PARTIAL: CompanyModule, CompanyModule_Transfer, InitialStock, PurchasesModule_Returns, SalesModule_Invoices,
SalesModule_Invoices_Change, SalesModule_Payments, SalesModule_Receipts.
8 MISSING: BankingModule, PurchasesModule, PurchasesModule_Invoices, PurchasesModule_Orders, PurchasesModule_Payments,
SalesModule, SalesModule_Copayers, SalesModule_Receipts_Change.

**Several of those MISSING rows are stale, and that matters to this question.** `BankingModule` says "no banking" while
`server/banking.mjs` implements accounts, deposits, withdrawals, fees, transfers and reconciliation, with packaged
evidence `FIN-01`, `FIN-02` and a whole department. `PurchasesModule` says "no purchasing" while purchase orders,
goods receipts, supplier invoices, payments, returns and credits exist across v20–v33. `SalesModule_Invoices` says
"no price list/tariffs" while `price_item` holds 13 tariffs — but `invoice_line.price_code` is used by **0** rows, so
the tariff list is real yet not wired into ordinary billing.

So ERP's 0/16 is partly **documentation lag**, not a greenfield. Closing much of ERP is examination-and-verification
work on capability that already ships, not the construction the last four sessions were spent on.

## 2. Dependencies: what ERP actually blocks

From the now-populated requirement graph (59 rows, 60 edges):

| edge type | count | detail |
|---|---|---|
| Medical → ERP | **1** | `HM7-14 BillableDrugs → HM7-31 InitialStock` (drug billing needs the initial-stock/lot-cost surface) |
| ERP → Medical | **0** | — |
| Medical → Medical | 26 | encounter → orders → results, admission → nursing, etc. |
| Cross-cutting → Medical | 3 | HL7, DICOM, biometrics |
| Cross-cutting → ERP | 4 | multi-currency → company/banking, insurance claims → sales |
| other cross-module (office, base, communication) | 26 | office/calendar/contacts and platform edges |

Readiness (prerequisites either accepted or already shipping as PARTIAL capability):
**Medical 20 of 23 ready · ERP 11 of 16 ready.**

**Answer to "which ERP requirements genuinely block medical development": exactly one, `HM7-31`, and only for
`HM7-14 BillableDrugs`.** Nothing else in the clinical backlog waits on the money side.

## 3. Why ERP became dominant — the honest answer

- Every commit in the recorded history is ERP, reports or accounting: reports (v30), stock take (v31), supplier
  returns (v32), credits (v33), the ledger (v35), the company module (v36). The last clinical code change in the tree
  predates the recorded history (v28–v29 dispensing units).
- The immediate cause is instruction: B08/HM7-36 sat in the corrective queue, then owner briefs approved the credit
  memo and the ledger explicitly.
- The technical cause is different: the ledger and company work were **shared foundations** (banking, AP/AR, stock
  valuation), and the review of that work found real defects worth fixing. That is legitimate work, but it is not
  *blocking* medical work — the dependency graph says so, and nothing in the clinical backlog calls a ledger.
- Code mass has followed: clinical modules ≈ 2,065 lines, financial modules ≈ 3,037 lines (excluding the router and
  the shared repo). The back office is now the larger half of the server.

**Conclusion: ERP dominance is direction-following, not technical necessity.**

## 4. The three sequences, compared

| criterion | Medical-first | ERP-first | Dependency-based mixed (**proposed**) |
|---|---|---|---|
| parity units attainable from ready work | Medical 20 ready: 13 PARTIAL × 0.5 = **6.5**, plus up to 7 missing rows if examined and matched | ERP 11 ready, but 6 of them are re-verification of existing code: **~3.0 now**, historically slow (1.0 unit for the whole ledger) | Medical 6.5 first, then ERP re-verification |
| dependency friction | 1 edge (`HM7-14 → HM7-31`) must be handled | none, but no clinical progress | none: take `HM7-31` with the drug-billing row |
| what the product becomes | a hospital that records care (chart, queue, ward stores, results, dispense, documents) | a hospital with excellent books and a thin chart | care first, books kept honest |
| verification cost per row | 1 suite + 1 scenario (~13 min batch each) | same | same |
| risk | clinical fidelity risk: wrong thresholds, wrong workflow, patient-visible | none to patients, and the money side is now guarded by tests | both, but sequenced so the patient-visible risk is addressed first |
| regression exposure | touches existing clinical suites (medication, wards, lab) | touches financial suites (deposits, credits, GL) | both, in separate batches |

**Why ERP-first is the weakest of the three:** it is the only option that spends a full batch without moving a
patient-facing surface, and — demonstrated this session — a whole ledger purchase bought 1.0 parity unit because the
reference has no ledger to match. It is also *not needed* to unblock anything except one row.

**Why not pure Medical-first either:** the ERP rows that already ship (banking, purchasing, company) still carry
stale gap text and no packaged evidence of equivalence. Leaving them wrong is a documentation debt that will
mislead the next session exactly as it misled this review. They should be closed by examination and verification, not
by new construction.

## 5. Recommendation

**Adopt dependency-based mixed execution with Medical priority.** Concretely, the next three batches:

1. **Medical batch A — the examined, self-contained gaps:** `HM7-15 BillableItems` (wire `price_item` into encounter
   billing so the tariff list is used, then invoice automatically), `HM7-20 NurseNotes` (templates + shift handover),
   `HM7-13 Pharmacy` verification step and controlled-drug register, `HM7-08/09 Laboratory` specimen worklists and
   rejection. All four are examined, none needs ERP work.
2. **Medical batch B — the queue the chart already has:** `HM7-19 Checkins` and `HM7-25/27` (materials, treatment-plan
   workflow) after their discovery pass, plus `HM7-14 BillableDrugs` **together with** `HM7-31 InitialStock` — the one
   place the dependency is real.
3. **ERP batch C — verification, not construction:** re-examine `BankingModule`, `PurchasesModule`, `SalesModule_Invoices`
   against the reference and move the rows on packaged evidence, fixing the stale gap text as it goes.

Rationale in one line: the reconstruction is a hospital first; the money side is now built and guarded, and only one
ERP row is on the clinical critical path.

## 6. What would change this recommendation

- If examining `HM7-14` shows drug billing depends on more ERP surface than `HM7-31`, pull that surface forward.
- If the reference's clinical surfaces turn out to need components that are ERP-owned (for example a shared item/price
  master), treat that master as the dependency and build it inside the medical batch.
- If packaged verification of the existing ERP modules reveals defects that affect billing correctness, the money
  side takes priority again — a wrong bill is a patient-visible defect.

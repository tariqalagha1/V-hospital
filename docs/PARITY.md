# HM7 → VH parity matrix

Generated from `docs/parity.json` by `scripts/render-parity.mjs`. Do not hand-edit the numbers.

## Score

**27.6% weighted feature parity** — 18.5 of 67 units.

| status | count | weight |
|---|---|---|
| MATCHED | 5 | 1 |
| ENHANCED | 3 | 1 |
| PARTIAL | 21 | 0.5 |
| MISSING | 38 | 0 |
| UNVERIFIED | 0 | 0 |
| BLOCKED | 0 | 0 |

## Method

58 UI feature surfaces derived from the reference product's 165 distinct VS_GroupUIPermission.PermissionKey rows, plus 12 cross-cutting capabilities observed in its assemblies and database.

ENHANCED counts as parity because the capability exists and is better; PARTIAL counts half because the surface exists but the original workflow does not. UNVERIFIED and BLOCKED never count toward parity.

Evidence:
* `docs/evidence/hm7-feature-inventory.json (permission keys)`
* `docs/evidence/hm7-inventory.json (modules, forms, reports, row counts)`
* `docs/evidence/schema.demo.db3.sql (243 tables)`
* `docs/EVIDENCE.md (assemblies, platform, AI surface)`

## By module

| module | features | weighted | parity | breakdown |
|---|---|---|---|---|
| Medical | 27 | 10.0 | 37% | matc 4, part 12, miss 11 |
| ERP | 16 | 2.5 | 16% | miss 11, part 5 |
| Base | 6 | 1.0 | 17% | part 2, miss 4 |
| Office | 4 | 0.5 | 13% | part 1, miss 3 |
| Communication | 1 | 0.0 | 0% | miss 1 |
| Messaging | 1 | 0.0 | 0% | miss 1 |
| Cross-cutting | 12 | 4.5 | 38% | enha 3, matc 1, miss 7, part 1 |

## Detail

| module | feature | status | in VH | gap vs HM7 |
|---|---|---|---|---|
| Medical | Patients | **MATCHED** | search by name/MRN/phone; patient detail with allergies and encounter list | no duplicate-patient detection policy (HM7 has AllowCreationOfDuplicatePatients) |
| Medical | PatientsList | **MATCHED** | register list with visit counts | no column chooser / saved layouts |
| Medical | PatientChart | **PARTIAL** | encounter header, vitals, notes, diagnoses (catalogue-backed), orders, results, documents | no problem list, no imaging viewer, no merged timeline |
| Medical | Consultations | **PARTIAL** | encounter create/read with triage level and notes | no consultation locking, pricing, or treatment-plan linkage |
| Medical | Diagnoses | **MATCHED** | ICD-10 catalogue search (code/label/chapter), per-encounter recording with certainty and a single primary flag, duplicate refusal, audited | starter catalogue is 20 hand-authored codes vs HM7's shipped ICD-10 compilation (~10 MB) — content, not mechanism; no code hierarchy |
| Medical | PatientDocuments | **PARTIAL** | attach/list/download/soft-delete, content-addressed on disk (SHA-256 filename), duplicate detection, MIME allowlist, 2 MB cap, read audited | no folders, no scanner integration, no OCR, no versioning |
| Medical | MedicalRecords | **PARTIAL** | append-only notes with AI-sourced marker | no structured findings from the form engine |
| Medical | Laboratory | **PARTIAL** | order → specimen (accession) → result with flags and critical banner; unit/reference range come from the test catalogue; HL7 ORU inbound applies results | no analyser interface, no specimen worklists, catalogue is 14 starter tests vs HM7's 169 |
| Medical | Laboratory_Edit | **PARTIAL** | lab role enters/amends results | no specimen rejection workflow or worklists |
| Medical | Imaging | **PARTIAL** | imaging orders share the order/result loop | no DICOM store/view, no modality worklist |
| Medical | Imaging_Edit | **MISSING** | — | no imaging management surface |
| Medical | DrugPrescriptions | **MATCHED** | catalogue-backed prescribing (defaults from the drug entry), allergy screening on name and drug class, major interactions refused, moderate interactions allowed + warned + audited, cancel requires a reason, dispense recorded append-only with dispenser identity | no weight/renal dose calculation, no e-prescribing transmission, no prescribing templates |
| Medical | Pharmacy | **PARTIAL** | prescription → dispense workflow, allergy and interaction blocking, transactional stock deduction with FEFO lots, dispense cannot happen twice | no e-prescription transmission, no controlled-drug register, no pharmacist verification step |
| Medical | BillableDrugs | **MISSING** | — | no billing catalogue |
| Medical | BillableItems | **PARTIAL** | /api/encounters/:id/billable lists the encounter orders and dispensed drugs available to bill | no price list, no automatic invoice from the encounter, no insurance split |
| Medical | NotBillableDrugs | **MISSING** | — | no billing catalogue |
| Medical | Inpatients | **MISSING** | — | encounter.kind supports 'inpatient' but no ward/bed/admission management |
| Medical | Administration | **MISSING** | — | no medical administration area |
| Medical | Checkins | **MISSING** | — | no queue/check-in |
| Medical | NurseNotes | **PARTIAL** | nurses may author notes | no nurse-specific note templates or shift handover |
| Medical | NurseInventory | **PARTIAL** | stock items, lots with expiry, append-only movement ledger, FEFO deduction inside the dispense transaction, stock never negative (guarded UPDATE), receipts/returns/adjustments, expiring report | no ward-level sub-stores, no requisition/transfer between locations, no barcode scanning, no automated reorder |
| Medical | NurseInventoryRemoval | **PARTIAL** | write-offs and returns post ledger entries with a required reason and an audit row | no approval workflow for write-offs above a threshold, no wastage report by reason |
| Medical | NursePrescriptions | **MISSING** | — | no nurse prescribing |
| Medical | NurseTransferRequests | **MISSING** | — | no bed transfer requests |
| Medical | PatientMaterials | **MISSING** | — | no materials/stock issue to patient |
| Medical | PatientsBiometrics | **MISSING** | — | no fingerprint identification (HM7 ships ZKTeco integration) |
| Medical | TreatmentPlanCodesWorkflow | **MISSING** | — | no treatment-plan templates |
| ERP | CompanyModule | **MISSING** | — | no accounting |
| ERP | CompanyModule_Transfer | **MISSING** | — | no accounting |
| ERP | BankingModule | **MISSING** | — | no banking |
| ERP | InitialStock | **PARTIAL** | opening balances seeded as a receipt movement so the ledger and the balance agree from day one; receipts carry lot and expiry | no stock-take/count reconciliation document, no valuation (cost) on lots |
| ERP | PurchasesModule | **MISSING** | — | no purchasing |
| ERP | PurchasesModule_Invoices | **MISSING** | — | no purchasing |
| ERP | PurchasesModule_Orders | **MISSING** | — | no purchasing |
| ERP | PurchasesModule_Payments | **MISSING** | — | no purchasing |
| ERP | PurchasesModule_Returns | **MISSING** | — | no purchasing |
| ERP | SalesModule | **MISSING** | — | no sales/retail |
| ERP | SalesModule_Copayers | **MISSING** | — | no insurance copay plans |
| ERP | SalesModule_Invoices | **PARTIAL** | invoice per patient/encounter with lines, server-computed totals in integer cents, atomic per-day numbering, optimistic version concurrency, audited | no price list/tariffs, no tax handling, no multi-currency, no printed invoice layout, no credit notes |
| ERP | SalesModule_Invoices_Change | **PARTIAL** | add/change/remove lines with a version guard (409 on a stale write), refused below the amount already paid, every change audited, invoices voidable with a reason | no line-level credit notes, no adjustments history view, no approval workflow |
| ERP | SalesModule_Payments | **PARTIAL** | append-only payments (trigger-blocked edits), overpayment impossible under concurrency, partial payments, status moves to paid at balance zero | no payment reversal/refund row, no cash drawer or shift reconciliation, no card terminal integration |
| ERP | SalesModule_Receipts | **PARTIAL** | each payment is attributable to a taker and appears on the invoice with a timestamp | no printable receipt, no receipt numbering, no email/SMS delivery |
| ERP | SalesModule_Receipts_Change | **MISSING** | — | no receipts |
| Base | AdministrationModule | **PARTIAL** | user list, role policy, admin password reset, CLI account creation | no UI for user management or per-entity permission matrix |
| Base | ReportsModule | **MISSING** | — | HM7 ships 86 report templates; VH has none |
| Base | ReportsCompanyModule | **MISSING** | — | no company/aggregate reporting |
| Base | HelpModule | **MISSING** | — | HM7 ships pm.chm help |
| Base | ToolsModule | **PARTIAL** | backup, restore verification, account bootstrap CLI | no in-app tools (DB maintenance, reindex, audit export) |
| Base | TouchApp | **MISSING** | — | no kiosk/touch surface |
| Office | Calendar | **PARTIAL** | resources (room/chair/bed/bay/equipment), opening hours per weekday, holiday closure, 30-minute slot derivation, booking, reschedule with version guard, cancel/complete/no-show, append-only appointment history (trigger-protected), role-based permissions | no calendar UI (API only); no recurrence, reminders or drag-and-drop; no multi-resource day view; slots are fixed at 30 minutes |
| Office | Contacts | **MISSING** | — | no contact directory beyond staff |
| Office | Checkins | **MISSING** | — | no check-in |
| Office | OfficeModule | **MISSING** | — | module absent |
| Communication | CommunicationModule | **MISSING** | — | no internal messaging / campaigns |
| Messaging | MessagingModule | **MISSING** | — | HL7 tables exist in VH schema; no transport yet (planned this phase) |
| Cross-cutting | AI assistant | **ENHANCED** | 12 providers / 3 wire dialects, encrypted key vault, staged suggestions, clinician acceptance recorded with model identity | HM7 is OpenAI-only with plaintext keys and no acceptance audit link |
| Cross-cutting | AI prompt library | **MATCHED** | ai_prompt rows with name/context/version; system prompt loaded from DB | no prompt authoring UI yet |
| Cross-cutting | Audit trail | **ENHANCED** | append-only audit_event with DB triggers, actor from session, AI decisions linked | no audit export or retention policy |
| Cross-cutting | Permissions model | **ENHANCED** | 6 roles, 21 explicit permissions, server-side enforcement per route, denials audited | no per-entity (patient-level) permissions like HM7's LocationDataEntryPermission |
| Cross-cutting | Form engine | **MISSING** | — | HM7 has 12 form templates / 177 template fields / 154 form fields; VH has a fixed note model |
| Cross-cutting | Reports/printing | **MISSING** | — | 86 report templates in HM7, zero in VH |
| Cross-cutting | HL7 v2 | **PARTIAL** | MLLP listener, v2 parser, inbound ADT^A01/A04/A08, ORM^O01, ORU^R01 with ACKs, MSH-10 duplicate protection, validation rejects, results land in the orders loop | inbound only — no outbound ADT/ORU, no Z-segments, no encoding-character negotiation, no MLLP-over-TLS |
| Cross-cutting | DICOM | **MISSING** | — | no imaging store or viewer |
| Cross-cutting | Biometrics | **MISSING** | — | no device integration |
| Cross-cutting | Multi-currency / FX | **MISSING** | — | HM7 ships 216 currency rows |
| Cross-cutting | Offline briefcase / sync | **MISSING** | — | VH is offline-first single-file SQLite but has no multi-device sync |
| Cross-cutting | Insurance claims | **MISSING** | — | no claims submission engine |

## What the number does and does not mean

* It counts **surfaces**, not depth. One MATCHED row can hide a large amount of work
  (the lab loop), while a MISSING row can be cheap (a check-in queue).
* The clinical spine (patients → encounter → notes → orders → results) is real and
  verified; the billing, pharmacy, inpatient and reporting halves of HM7 are absent.
* The AI and permission layers are **ahead** of the original, which is why they score
  ENHANCED rather than MATCHED.
* Nothing here is a claim about clinical safety, regulatory fitness or production
  readiness — see `docs/PRODUCTION.md`.

_Generated 2026-11-29T14:33:43.418Z._
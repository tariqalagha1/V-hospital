# HM7 → VH parity matrix

Generated from `docs/parity.json` by `scripts/render-parity.mjs`. Do not hand-edit the numbers.

## Score

**42.5% weighted feature parity** — 28.5 of 67 units.

| status | count | weight |
|---|---|---|
| MATCHED | 5 | 1 |
| ENHANCED | 6 | 1 |
| PARTIAL | 35 | 0.5 |
| MISSING | 21 | 0 |
| UNVERIFIED | 0 | 0 |
| BLOCKED | 0 | 0 |

## Method

55 UI feature surfaces classified from the reference product's 165 distinct VS_GroupUIPermission.PermissionKey rows, plus 12 cross-cutting capabilities observed in its assemblies and database, giving the 67 scored surfaces.

ENHANCED counts as parity because the capability exists and is better; PARTIAL counts half because the surface exists but the original workflow does not. UNVERIFIED and BLOCKED never count toward parity.

Evidence:
* `docs/evidence/hm7-feature-inventory.json (permission keys)`
* `docs/evidence/hm7-inventory.json (modules, forms, reports, row counts)`
* `docs/evidence/schema.demo.db3.sql (243 tables)`
* `docs/EVIDENCE.md (assemblies, platform, AI surface)`

## By module

| module | features | weighted | parity | breakdown |
|---|---|---|---|---|
| Medical | 27 | 15.5 | 57% | matc 4, part 19, miss 2, enha 2 |
| ERP | 16 | 6.5 | 41% | part 11, miss 4, enha 1 |
| Base | 6 | 1.0 | 17% | part 2, miss 4 |
| Office | 4 | 0.5 | 13% | part 1, miss 3 |
| Communication | 1 | 0.0 | 0% | miss 1 |
| Messaging | 1 | 0.0 | 0% | miss 1 |
| Cross-cutting | 12 | 5.0 | 42% | enha 3, matc 1, miss 6, part 2 |

## Detail

| module | feature | status | in VH | gap vs HM7 |
|---|---|---|---|---|
| Medical | Patients | **MATCHED** | search by name/MRN/phone; patient detail with allergies and encounter list | no duplicate-patient detection policy (HM7 has AllowCreationOfDuplicatePatients) |
| Medical | PatientsList | **MATCHED** | register list with visit counts | no column chooser / saved layouts |
| Medical | PatientChart | **PARTIAL** | one integrated record: the patient problems, consultations, encounters, documents and a merged timeline built from notes, orders, results, prescriptions, admissions, problems, consultations and documents, each entry naming the part of the record it came from | no imaging viewer and no DICOM rendering inside the chart (the reference opens images here); the timeline is read-only |
| Medical | Consultations | **PARTIAL** | a consultation opens, closes into a locked, signed record with summary and plan, can be amended only after a reasoned unlock by a role holding patient.override, and every step is audited | no consultation pricing and no treatment-plan linkage on close |
| Medical | Diagnoses | **MATCHED** | ICD-10 catalogue search (code/label/chapter), per-encounter recording with certainty and a single primary flag, duplicate refusal, audited | starter catalogue is 20 hand-authored codes vs HM7's shipped ICD-10 compilation (~10 MB) — content, not mechanism; no code hierarchy |
| Medical | PatientDocuments | **PARTIAL** | attach/list/download/soft-delete, content-addressed on disk (SHA-256 filename), duplicate detection, MIME allowlist, 2 MB cap, read audited | no folders, no scanner integration, no OCR, no versioning |
| Medical | MedicalRecords | **PARTIAL** | structured notes, the problem list as a chart panel, documents filed in folders and superseded by version rather than overwritten, and consultations locked on close | no structured findings from the reference form engine |
| Medical | Laboratory | **PARTIAL** | order → specimen → result, catalogue-driven flags, critical-list, a worklist filtered by order and specimen status, and rejection recorded with its reason | no analyser interface; starter catalogue rather than the reference 169 tests |
| Medical | Laboratory_Edit | **PARTIAL** | specimen handling is append-only: received, rejected with a reason (kept on the specimen), processed, cancelled | no reference rejection-reason codes and no re-draw workflow beyond a new order |
| Medical | Imaging | **PARTIAL** | imaging orders carry study metadata — modality, body site, StudyInstanceUID, series and instance counts, optional viewer URL — beside the structured report; no pixel data is stored | no DICOM store, no modality worklist and no viewer: the reference opens images, this system records and reports the study |
| Medical | Imaging_Edit | **PARTIAL** | study metadata and reports are corrected through the report version trail rather than by editing an acquired image | no image-level editing |
| Medical | DrugPrescriptions | **MATCHED** | catalogue-backed prescribing (defaults from the drug entry), allergy screening on name and drug class, major interactions refused, moderate interactions allowed + warned + audited, cancel requires a reason, dispense recorded append-only with dispenser identity | no weight/renal dose calculation, no e-prescribing transmission, no prescribing templates |
| Medical | Pharmacy | **PARTIAL** | prescribing with interaction/allergy screening, partial dispensing, returns, a recorded pharmacist verification that binds a controlled dispense to a named person, and an append-only controlled-drug register with the balance struck after each dispense | no e-prescription transmission; interaction coverage is the curated set |
| Medical | BillableDrugs | **MISSING** | a drug on the price list is billed from it once per dispense: the line keeps the tariff code, the tariff price and units × price; a second reconcile adds nothing | no non-billable drug list (HM7-16) and no package/BOM pricing |
| Medical | BillableItems | **PARTIAL** | a price list, and encounter billing from it: the line keeps the tariff code and price, quantity multiplies the tariff, unknown codes are refused, and one tariff cannot be billed twice on an encounter | no insurance/copayer split on the generated invoice, no automatic invoice at encounter close |
| Medical | NotBillableDrugs | **PARTIAL** | a catalogue entry can be non-billable: prescribing and dispensing it still moves stock (and, when controlled, the register) but never writes an invoice line, and it is excluded from the billable list; billability can be changed by a stock manager and the change is audited | no per-prescription override, no dosing/frequency editing surface for non-billable drugs, no copayer split |
| Medical | Inpatients | **PARTIAL** | admission records the admission order and treatment plan, a bed carries the tariff billed for each day of stay, transfer keeps an append-only event trail, and discharge posts exactly one bed-day charge (days counted from the admission, priced at the tariff the bed carried) and frees the bed | no mid-stay tariff change history, no discharge medication reconciliation, no admission deletion (cancellation is a discharge with a reason) |
| Medical | Administration | **PARTIAL** | the administration area carries external medics (registry with retire/restore) and institution report templates whose body is superseded by version, never overwritten; both are administrator-only | no template designer or print preview, no report scheduling, and the existing user/role screens remain the user-management area rather than being rehomed here |
| Medical | Checkins | **MISSING** | — | no queue/check-in |
| Medical | NurseNotes | **PARTIAL** | shift notes from templates, stamped with shift and author and append-only, plus a ward shift handover with open items | no note folders, no search across notes, three starter templates |
| Medical | NurseInventory | **PARTIAL** | stock held per location: a lot keeps one identity (number, expiry, acquisition cost) while its units sit at the main store or a ward store; transfers consume FEFO lots and re-house the same lot, two linked movements record the pair, MAIN is the implicit remainder so the total can never drift from the sum of locations, and a ward user may only draw from locations they are authorised for | no barcode scanning, no automated reorder, no per-location minimum level — the reference keeps MinimumStock and OKStock per location |
| Medical | NurseInventoryRemoval | **PARTIAL** | a removal is a document naming drug, location, units, reason and value at request time; above an approval threshold it waits for a decision and moves no stock until then, approval is single-shot (a second decision is refused), and wastage is reported by reason with units and value | no multi-line removal documents, no separate quarantine location, and the threshold is a configured value rather than a per-ward policy |
| Medical | NursePrescriptions | **PARTIAL** | a nurse records a prescription request against an open encounter with drug, dose, route and frequency; the request creates no order and no charge; only a physician with prescribe may decide; authorising writes one medication order through the ordinary order service, single-shot, and a rejected request stays on record with its reason and no order | no nurse formulary or protocol limits, no electronic countersignature, and requests are not tied to a shift handover |
| Medical | NurseTransferRequests | **PARTIAL** | a nurse requests a bed move for an admitted patient; the bed is not reserved and availability is settled at approval; approval requires admit.approve and performs the move through the ward transfer service, so occupancy, admission history and audit stay in one path; one pending request per admission | no bed-manager queue or capacity scoring, and no automatic notification to the receiving ward |
| Medical | PatientMaterials | **ENHANCED** | kits defined from catalogue items; issuing draws each component from stock and records the lots and their cost; the charge names the material row so it can only be recognised once; a correction is a reasoned return that restocks the same lots, credits exactly that much of the invoice, and keeps the issue on record | deliberately append-only where the reference permits edit and delete: an issue is never rewritten or removed, so the stock ledger and the invoice always agree about what left the store, at the cost of needing a reversal row instead of a tidy edit |
| Medical | PatientsBiometrics | **PARTIAL** | biometric enrolment gated on recorded consent (with the note saying how it was given), templates stored AES-256-GCM encrypted with only a SHA-256 fingerprint and metadata ever returned, 1:N identification against a pluggable sensor adapter returning candidates and a score, reasoned single-shot revocation, and consent withdrawal that revokes every template it covered in the same transaction; identification never issues a session, so a false match cannot become access, and MRN or name identification is untouched | the shipped adapter is simulated and produces synthetic templates; ZKTeco device compatibility and certification are explicitly outstanding, so matching accuracy against real sensors is unproven and no hardware equivalence is claimed |
| Medical | TreatmentPlanCodesWorkflow | **ENHANCED** | plan templates of coded steps with day offsets; assignment turns the offsets into due dates; each step is completed or dismissed with the reason kept, the plan closes itself, and the code list is printable | deliberately stricter than the reference: completion and dismissal both require the clinical role, because a plan step recorded as done is a clinical statement about the patient |
| ERP | CompanyModule | **PARTIAL** | company record (name, legal name, tax id, commercial registration, contact and address, currency, default tax), bank master with SWIFT, the accounts held at those banks, and — as an approved enhancement — a verified double-entry general ledger with periods, reversals, trial balance and reconciliations | not reproduced: BOMs and recipes (`ERP_CompanyModule_BOMs`, `ERP_CompanyModule_Recipes`), the initial-stock edit screen (`CompanyModule_InitialStock_Edit`) and the company reports (`Base_ReportsCompanyModule_Access`), which the reference lists as UI permissions |
| ERP | CompanyModule_Transfer | **PARTIAL** | transfers between the company's accounts with separate source and destination amounts (a charge or conversion is recorded rather than rounded away), a shared transfer group, the free-text "transferred by", both legs written atomically, and the difference booked against the bank-charge account when a ledger exists | the reference also permits editing and deleting a transfer (`ERP_CompanyModule_Transfer_Edit`/`_Delete`); this system keeps money movements append-only and offers no edit or delete — a deliberate divergence recorded rather than copied |
| ERP | BankingModule | **PARTIAL** | bank accounts with kinds and balances, postings, fees, transfers between accounts, manual statement reference on reconcile, cash position and patient-payment deposits | no bank-statement import or automatic matching, and no cheque/clearing lifecycle |
| ERP | InitialStock | **PARTIAL** | opening quantities stated once per drug and lot with their cost, append-only, accepted only into an empty shelf; batches and on-hand written together | opening stock is recorded once and cannot be edited; the reference keeps `CompanyModule_InitialStock__Edit`, so editing an opening is a difference, not a gap to be filled silently |
| ERP | PurchasesModule | **PARTIAL** | suppliers with terms, purchase orders, goods receipts that compare ordered with delivered, supplier invoices matched against both, approval before payment | no requisition or multi-step purchase approval chain |
| ERP | PurchasesModule_Invoices | **PARTIAL** | supplier invoice with three-way match against order and receipt, approval, outstanding tracking and credits against it | no supplier-invoice edit; correction is a credit or a void, keeping the original |
| ERP | PurchasesModule_Orders | **PARTIAL** | draft order, marking ordered, partial and full receipts, received-vs-ordered comparison | no order amendment history beyond the status trail |
| ERP | PurchasesModule_Payments | **MISSING** | supplier payments with allocation to invoices exist in the code and in the accounting suite | no packaged run exercises a supplier payment end to end, so it is not claimed here |
| ERP | PurchasesModule_Returns | **PARTIAL** | Supplier returns name the goods-receipt line and batch, cap at received−returned, take units out of that batch, and now become an AP credit memo: supplier_credit per return (one only, append-only), allocations against supplier invoices that reduce outstanding without any cash movement, a separately authorised supplier refund that deposits through the ledger, and invoice balances that count credits alongside payments (v33). Stock-take re-baselining keeps the count as history and forces a recount (v34). | The original return and credit-note screens, their printed documents and the GL posting of the credit are not reproduced; the credit is an AP document only until the general ledger exists (HM7-28/29). |
| ERP | SalesModule | **PARTIAL** | the patient billing surface: invoice creation from lines or tariffs, payments, refunds, credit notes, voids, daily shift and takings | no retail point-of-sale dashboard or "today only" view equivalent to ERP_SalesModule_AccessDashboard |
| ERP | SalesModule_Copayers | **MISSING** | insurance plans with per-item percentages, caps and members, plus claim creation and adjudication exist in the code | no packaged run and no copay-plan screen equivalent to VS_CopayerPlan |
| ERP | SalesModule_Invoices | **PARTIAL** | numbered invoices with tariff-backed lines, voids, credit notes, tax default on the company record and the invoice rendered for the patient | no multi-currency invoice and no tax-inclusive/exclusive switch per line |
| ERP | SalesModule_Invoices_Change | **ENHANCED** | a wrong invoice is corrected by voiding it and issuing a credit note plus a replacement — the original number, its lines and the reason stay in the record, and the ledger sees both entries | no line-level credit notes, no adjustments history view, no approval workflow |
| ERP | SalesModule_Payments | **PARTIAL** | part payments, settlement, refund against a specific payment with a reason, reversal, shift summary | no cash-drawer reconciliation screen beyond the shift totals |
| ERP | SalesModule_Receipts | **MISSING** | a payment is recorded and shown against its invoice | there is no separate receipt document, receipt series/number or printed receipt |
| ERP | SalesModule_Receipts_Change | **MISSING** | a receipt cannot be changed because there is no receipt document | receipts as documents (with their own series and changes) are not reproduced; the payment reversal is the correction path |
| Base | AdministrationModule | **PARTIAL** | user list, role policy, admin password reset, CLI account creation | no UI for user management or per-entity permission matrix |
| Base | ReportsModule | **MISSING** | — | 86 shipped templates and the RTF/banded designer remain absent; VH now has an authored-template designer over a whitelisted dataset with print and CSV, but no template library to inherit |
| Base | ReportsCompanyModule | **MISSING** | — | no company/aggregate reporting |
| Base | HelpModule | **MISSING** | — | HM7 ships pm.chm help |
| Base | ToolsModule | **PARTIAL** | backup, restore verification, account bootstrap CLI | no in-app tools (DB maintenance, reindex, audit export) |
| Base | TouchApp | **MISSING** | — | no kiosk/touch surface |
| Office | Calendar | **PARTIAL** | resources (room/chair/bed/bay/equipment), opening hours per weekday, holiday closure, 30-minute slot derivation, booking, reschedule with version guard, cancel/complete/no-show, append-only appointment history (trigger-protected), role-based permissions | no calendar UI (API only); no recurrence, reminders or drag-and-drop; no multi-resource day view; slots are fixed at 30 minutes |
| Office | Contacts | **MISSING** | — | no contact directory beyond staff |
| Office | Checkins | **MISSING** | an arrival per encounter with a daily queue number and stamped transitions (waiting → called → in consultation → done/left), a status board and a derived waiting time | transitions and a timed board exist; the reference also offers edit, delete and a per-medic view (`Medical_Checkins_Edit`, `_Delete`, `_ViewAllMedics`), which are not reproduced |
| Office | OfficeModule | **MISSING** | — | module absent |
| Communication | CommunicationModule | **MISSING** | — | no internal messaging / campaigns |
| Messaging | MessagingModule | **MISSING** | — | HL7 v2 message transport (interface engine) is still absent: VH has the HL7 tables and a parser but no inbound/outbound transport. The internal communications module (threads, participants, unread marks) is an approved enhancement and deliberately NOT counted here. |
| Cross-cutting | AI assistant | **ENHANCED** | 12 providers / 3 wire dialects, encrypted key vault, staged suggestions, clinician acceptance recorded with model identity | HM7 is OpenAI-only with plaintext keys and no acceptance audit link |
| Cross-cutting | AI prompt library | **MATCHED** | ai_prompt rows with name/context/version; system prompt loaded from DB | no prompt authoring UI yet |
| Cross-cutting | Audit trail | **ENHANCED** | append-only audit_event with DB triggers, actor from session, AI decisions linked | no audit export or retention policy |
| Cross-cutting | Permissions model | **ENHANCED** | 6 roles, 21 explicit permissions, server-side enforcement per route, denials audited | no per-entity (patient-level) permissions like HM7's LocationDataEntryPermission |
| Cross-cutting | Form engine | **MISSING** | — | HM7 has 12 form templates / 177 template fields / 154 form fields; VH has a fixed note model |
| Cross-cutting | Reports/printing | **PARTIAL** | report designer: stored template (name, folder, dataset, columns, filters, sort, layout, read/write roles), dataset-whitelisted rendering with bound parameters, preview, browser print, CSV export, versioned re-editing, append-only run history (verified in packaged Electron) | no shipped template library (HM7 carries 86), no RTF/banded layout editor with images or sub-reports, no scheduled or emailed delivery, no company consolidate reporting |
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

_Generated 2026-12-13T14:24:19.216Z._
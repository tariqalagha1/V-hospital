# VH Hospital Manager — User Manual (English)

Version: build of December 2026 · schema v51 · applies to the web workspace served by `node dev.mjs` / `start.mjs`
and the Electron desktop shell.

> العربية: انظر [`USER-MANUAL.ar.md`](USER-MANUAL.ar.md).

## 1. About

VH Hospital Manager H is a complete department and clinic workspace: reception, clinical notes and orders,
nursing and wards, laboratory, pharmacy and store, billing and cash, insurance, and a double-entry General Ledger.
It works in a browser on the local network; no internet connection is required.

## 2. Signing in

1. Open the address your administrator gave you (development: `http://127.0.0.1:4173`).
2. Enter **username** and **password** and press **Sign in**.
3. If your account has MFA enabled you will be asked for the 6-digit code from your authenticator app.
4. Your role decides which sections and buttons you can use. A refused action shows a message explaining why.

Never share your password. Every action is written to an append-only audit trail with your name and time.

## 3. The screen

At the top there is a single **search box** (MRN, name, phone). Below it the workspace is divided into
departments, each holding the tools for one part of the hospital:

| Department | What you do there |
|---|---|
| **Clinical** | Patient chart, encounters, triage, notes, diagnoses, orders, prescriptions, documents, AI assistant |
| **Nursing & ward** | Ward board and beds, handover, nursing observations, medication administration, nurse requests |
| **Laboratory & imaging** | Specimen worklist, result entry and finalisation, imaging requests |
| **Scheduling** | Clinics, resources, appointments, day sheet, check-in |
| **Insurance** | Plans, patient policies, claims |
| **Billing** | Tariff, invoices, payments, shifts, refunds, credit notes, banking, payables, General Ledger |

## 4. Daily workflows

### 4.1 Reception / registrar

- **Find a patient:** type MRN, name or phone in the search box. Open the chart to see visits, orders and invoices.
- **Register a new patient:** *Clinical → Patients → New*. Arabic and English names are both accepted. The system
  issues the MRN.
- **Biometric identification (optional):** before any fingerprint enrolment, record the patient's **consent** and how
  it was given. Enrolment stores an encrypted template; identification returns candidate matches for you to confirm —
  it never signs anyone in and never replaces the MRN.
- **Appointments:** *Scheduling* — choose clinic and resource, book a slot, print the day sheet, check the patient in
  on arrival.
- **Open an encounter:** from the patient chart choose *New encounter* (ED, clinic, follow-up). All clinical work and
  billing hang off the encounter.

### 4.2 Nurse

- **Triage and observations:** open the encounter, record vital signs. NEWS2 score and alerts are calculated for you.
- **Nursing notes and handover:** added to the encounter or to the ward handover for the next shift.
- **Specimens:** collect against an order; the specimen then appears in the laboratory worklist.
- **Medication:** administer against an authorised prescription. Each administration is dispensed from a specific lot
  and recorded against the patient and the encounter.
- **Nurse requests (HM7-23/24):** a nurse may *request* a prescription or a bed transfer. It stays **pending** until a
  physician approves or rejects it with a reason. Only approval creates the clinical fact or moves the patient.
- **Ward stock:** ward quantities are a share of the lot. You can use only what is allocated to your ward; the system
  refuses any attempt to take stock reserved for another ward or for MAIN.

### 4.3 Physician

- **Chart review:** patient summary, previous encounters, results, medications and documents in one view.
- **Clinical notes and diagnoses:** write notes; add diagnoses with codes. Notes are signed with your identity.
- **Orders:** laboratory, imaging and procedures. Orders move through *ordered → specimen collected → in process →
  resulted → finalised*. Results appear on the chart when the laboratory finalises them.
- **Prescriptions:** prescribe drug, dose, route, frequency. The prescription then waits for pharmacy verification.
- **Approvals:** approve or reject nurse prescription and transfer requests (a reason is required to reject).
- **Admission and discharge:** admit to a ward and bed (a bed can hold one patient only), manage the stay, discharge.
- **AI assistant:** the assistant may suggest text, orders or diagnoses, but it cannot write to the record. You read
  each suggestion and **accept** or **reject** it; your decision, the model and the time are recorded.

### 4.4 Laboratory

- **Worklist:** ordered tests appear as soon as the specimen is collected.
- **Processing:** mark the specimen received and in process.
- **Result entry:** type values and reference ranges. A result can be saved as a draft; **Finalise** makes it part of
  the record and it cannot then be altered — a correction is a new result.
- **Critical results:** flagged results are visibly marked; inform the treating physician.

### 4.5 Pharmacy and store

- **Verify a prescription** before anything is dispensed.
- **Dispense:** the system proposes lots by **FEFO** (first expiry, first out) and deducts units. A prescription may be
  partially dispensed; the invoice lines are created as units are dispensed.
- **Returns:** a unit returned by a patient goes back to **the lot and location it left**, at its original cost. A
  returned unit that must be quarantined or destroyed is removed from stock and credited to nothing.
- **Expired stock:** cannot be dispensed. Use *write off expired* to remove it with a reason.
- **Receiving and transfers:** goods arrive by a receipt or opening balance; transfers between locations move only the
  named locations (MAIN is the remainder of the lot).
- **Stock take:** count against the system, post the difference, reason recorded.
- **Valuation:** stock value is by batch cost.

### 4.6 Billing and cash

- **Invoice:** create from the encounter or directly; add lines from the tariff or free text. Prices come from the
  tariff and can be overridden only with the right permission.
- **Take payment:** choose method (cash, card, transfer, insurance) and amount. Every payment carries an
  **idempotency key** — pressing the button twice, or a retry after a network drop, never takes the money twice. A
  second payment with the same key returns the original; the same key with a different amount is refused.
- **Shifts:** open a shift at the start of your duty and close it at the end to reconcile cash taken.
- **Refund, credit note, void:** each needs a reason and permission; each creates its own accounting entry. An invoice
  can never be edited after it has a posted journal — amend it with a new document.
- **Insurance:** record the patient's plan and policy; create a claim per encounter; track submission and settlement.
- **Banking:** record deposits and reconcile them against the bank statement; one deposit per payment, duplicates
  refused.
- **General Ledger:** accounts, mappings, journals and trial balance. The ledger is opened once with opening balances
  and the activation date; after that every invoice, payment, credit note and expense document is recognised exactly
  once by the sync, including documents added later and amendments to old ones. Journals are immutable — a mistake is
  corrected by a reversal. The trial balance must always balance; if a posting is refused, read the message: it will
  say which account, period or balance blocked it.

### 4.7 Administrator

- **Users and roles:** create accounts, assign a role/permission profile, reset passwords, require MFA.
- **Audit:** search the append-only record of who did what, when, and with what result.
- **Company and tariff:** organisation details, banks, tariff lines, exchange and price lists.
- **Reports:** run saved reports; manage report folders and templates.
- **Backup:** take a consistent copy with `node scripts/backup.mjs` (uses SQLite `VACUUM INTO`, verifies it and writes a
  hash manifest). Test restoring a copy regularly; an archive is not proof of restore until it has been restored.

## 5. Rules the system enforces (and why a message may appear)

| You see | It means |
|---|---|
| `409` / already dispensed / already taken | Someone else completed the same action first. Refresh and re-read. |
| insufficient stock / location stock | The units exist, but not in the location or lot you are taking from. |
| expired batch | The lot is past expiry; use another lot or write it off. |
| payment already recorded (different amount) | The idempotency key was reused for a different sum. Use a new key or correct the amount. |
| invoice cannot be edited | The invoice is already in the ledger. Issue a credit note or a new invoice. |
| period closed | The accounting period is locked. Post in an open period or ask for it to be reopened. |
| consent required | Biometric enrolment needs recorded consent first. |

## 6. Limits and known gaps

- Radiology and report design exist as department headings; imaging storage and a report designer are not finished.
- The biometric adapter shipped is **simulated** — real fingerprint hardware (ZKTeco) and its certification are
  outstanding; simulated results are not evidence of hardware behaviour.
- Parity with the original Hospital Manager 7 is capability-level (42.54 % of 67 capabilities at the last audit); see
  `docs/PARITY.md` for the per-feature status.
- Performance evidence (`docs/baseline/pressure-*.md`): certified for 40 concurrent users at 400 actions/min with
  100 % success; 100 users held for an hour with zero failures; 200 users is past the single-process capacity.

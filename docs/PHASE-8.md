# Phase 8 — C5 (part 1): pharmacy

Parity **18.7% → 20.9%** (14 / 67): DrugPrescriptions `MISSING → MATCHED`,
Pharmacy `MISSING → PARTIAL`.

## What was built

| Piece | Where |
|---|---|
| `drug_catalogue` (14 drugs), `drug_interaction` (7 pairs), `prescription`, `prescription_dispense` | `db/schema/v7.sql`, `db/seed.mjs` |
| Prescribing with screening | `server/pharmacy.mjs` |
| Routes: `/api/drugs`, `/api/encounters/:id/prescriptions` (GET/POST), `/api/prescriptions/:id/dispense`, `/api/prescriptions/:id/cancel` | `server/index.mjs` |
| Chart card: drug picker, prescribe, dispense, cancel | `web/app.js`, `web/styles.css` |
| Suite **15/15** | `test/pharmacy-test.mjs` |

## Screening rules, and why they sit on the server

Screening runs inside the same request as the write, not in the browser, so a modified client
cannot prescribe around it:

* **Allergy** — a token of the recorded substance is matched against the drug name *and* its
  class, so a `Penicillin` allergy blocks `Amoxicillin` (class `penicillin`) even though the
  names share nothing. Refused with `409 allergy_conflict` naming the allergen.
* **Major interaction** — refused with `409 major_interaction` naming the other drug and effect.
* **Moderate interaction** — allowed, returned in the response and written into the audit detail.
  A clinician may legitimately accept these; the point is that the decision is recorded, not
  prevented. Silently blocking would push people to work around the system.
* Drugs are screened against *active and dispensed* prescriptions for the patient, so a
  completed course does not block a new one.

## Dispensing

Prescription and dispense are separate rows: "prescribed but never given" stays visible.
A dispense is append-only (a trigger refuses `UPDATE`), carries the dispenser's identity, and
moves the prescription to `dispensed`. Second dispense → `409 already_dispensed`; cancelling a
dispensed prescription → `409`; dispensing a cancelled one → `409 prescription_cancelled`.
Cancelling requires a reason.

Roles: `prescribe` = physician; `dispense` = nurse and physician. Registrar/billing are refused.

## Bugs found

1. **`listPrescriptions` used in `repo.mjs` without the import** — the encounter payload 500'd
   and the UI would have shown an empty chart. Caught by the suite's last check.
2. **Test patients without encounters** — two seeded patients have no visit, so the setup threw
   deep in a helper. Replaced with patients that do, and added a guard that names the missing
   MRN instead of failing with `undefined.id`.
3. **A `\n` in an `alert()` string was written as a real newline** by the heredoc layer, breaking
   the file's syntax twice. Rewrote the message using `'; '` separators — no escape sequences.
   (Second time this class of failure has hit `app.js`; noted in the skill.)

## Remaining gaps, stated plainly

No stock decrement, lot/expiry, returns, pharmacy worklist, renal/weight dose calculation,
or e-prescribing transmission. `BillableDrugs`, `NotBillableDrugs`, `NurseInventory`,
`NurseInventoryRemoval` remain MISSING rather than being claimed.

## Next

**C5 (part 2): billing** — invoice from orders/prescriptions, payments, and the claim surface.
Then inpatient (ward/bed/admission), then the report renderer.

# Medical A — outcome confirmation

Build `d9c1997b4d592c39` · commit `0b4db60` · 41/41 suites · 550/550 assertions · 16/16 packaged scenarios.
This document states, per requirement, what exists, what was verified, whether it is accepted, and the exact gap.
**None of the four is accepted**, and the requirement records say `in_progress` for that reason.

## HM7-13 — Pharmacy: pharmacist verification and the controlled-drug register

**Implemented.** `prescription.verified_by / verified_at / verification_note` (v38). `POST /api/prescriptions/:id/verify`
records one check, stamped, audited, and refused a second time (`409 already_verified`); a cancelled prescription is
refused (`409 prescription_cancelled`). `dispenseTx` refuses any controlled drug that has no verification
(`409 verification_required`) *before* stock is touched. Every controlled dispense writes a
`controlled_drug_register` row — prescription, drug, units, **balance struck afterwards**, witness, actor, timestamp —
with UPDATE and DELETE refused by trigger.

**Verified.** `test/medical-a-test.mjs`: dispense refused with stock unchanged (150 → 150); verification recorded once;
re-verification refused; dispense of 2 units then register row `units 2, balance 148, prescription 1`; the register
refuses an edit; an ordinary drug still dispenses with **no** register row (regression). Packaged `nursing` scenario:
`Verified prescription 1 (Morphine sulfate)` → `Dispensed 4 × — register 4 units, balance 96`.

**Accepted?** No — `in_progress`.
**Exact gap.** No e-prescription transmission to an external pharmacy; interaction/allergy coverage is the curated
set, not the reference interaction table (`VS_DrugInteraction`).

## HM7-15 — Tariffs and encounter billing

**Implemented.** `GET /api/tariffs` over `price_item` (13 tariffs, kinds service/order/drug). `POST
/api/encounters/:id/invoice` builds the invoice from tariff codes: the line keeps `price_code` and the tariff price,
`qty` multiplies it, an unknown code is `400 unknown_tariff`, and a tariff already on a non-void invoice for that
encounter is `409 already_billed`. Billing screen has the encounter/tariff/quantity controls.

**Verified.** Suite: 2-line invoice totalling 22000c (`ED-CONSULT` 15000 + `LAB-CBC` 2×3500), duplicate refused,
unknown tariff refused. Packaged `tariffs` scenario: `Billed INV-20261205-00001 — $150.00`, duplicate refused,
`ED-CONSULT 15000c · total 15000c`, and the invoice line carries its tariff code in the database.

**Accepted?** No — `in_progress`.
**Exact gap.** No insurance/copayer split on the generated invoice (`VS_CopayerPlanItem`), and no automatic invoice
when the encounter closes — the operator still chooses what to bill.

## HM7-20 — Nursing notes and handover

**Implemented.** `nursing_note_template` (three skeletons), `nursing_note` (encounter, patient, template, shift, body,
author; UPDATE/DELETE refused by trigger), `handover` (ward, shift, summary, open items; append-only). Routes
`/api/nursing/templates`, `/api/nursing/notes` (GET/POST), `/api/nursing/handover` (GET/POST), permission
`nursing.record`. Wards screen carries the nursing card and the handover book.

**Verified.** Suite: a note without a shift is `400 shift_required`; empty body refused; unknown template refused; a
note saved with author and shift, rewrite refused by the trigger, listed on the encounter; handover refused without a
summary, saved, listed by ward, rewrite refused. Packaged `nursing`: `Note recorded for encounter 1` (author
`Dr. Layla Haddad`, shift `night`), `Handover recorded`.

**Accepted?** No — `in_progress`.
**Exact gap.** No note folders or search across notes (`VS_NoteFolder`), and the templates are three starter skeletons,
not the reference set.

## HM7-08 / HM7-09 — Laboratory and specimen workflows

**Implemented.** Worklist filters by order status **and** specimen status (`specimenStatus`); a rejection is a
`specimen_event` with a mandatory reason (`400 reason_required`) and the reason is now stored on the specimen
(`specimen.reject_reason`) as well as in the trail; specimen lifecycle is collected → received → rejected/processed,
append-only; `specimen.source` added for the reference's `SpecimenSourceID`.

**Verified.** Suite: order → collect → rejection without a reason refused → rejection with a reason sets
`status=rejected` and keeps `Haemolysed on arrival.` on the specimen → trail ends with the rejection → the specimen
appears on `?specimenStatus=rejected`. Packaged `nursing`: `Rejected ACC-20261205-00001 — Haemolysed on arrival.`

**Accepted?** No — both `in_progress`.
**Exact gap.** No analyser interface (HL7/ASTM inbound) and the test catalogue is a starter set rather than the
reference's 169 tests; no reference rejection-reason code list and no re-draw workflow beyond a new order.

## Parity and backlog after Medical A

| surface | classification | why |
|---|---|---|
| Pharmacy | PARTIAL | verification + register exist; no e-Rx transmission, curated interactions |
| BillableItems | PARTIAL | tariff list + encounter billing; no copayer split, no automatic invoice |
| NurseNotes | PARTIAL | templates, shift notes, handover; no folders/search |
| Laboratory | PARTIAL | worklist + rejection; no analyser, starter catalogue |
| Laboratory_Edit | PARTIAL | append-only specimen handling; no reason codes / re-draw |

Medical: **4 MATCHED · 13 PARTIAL · 10 MISSING**, outstanding **23 of 27**.
Overall HM7 parity **31.34 % (21/67)**; tally MATCHED 5 · ENHANCED 3 · PARTIAL 26 · MISSING 33.
Original outstanding backlog **59**, reconciled 59 = 59; examined 34 / unexamined 33; dependency readiness 11 ready /
48 waiting.

**Why the score did not move:** all five surfaces were already PARTIAL. Narrowing a gap does not buy parity credit;
only demonstrated equivalence does. Nothing was reclassified to MATCHED, because none of them is equivalent yet.

## The baseline cannot shrink quietly — confirmed, and now enforced

The failure mode was real: the `medical A` suite printed `10/10` without the word "passed", the runner kept its totals
to the suites it could parse, and the run reported `40/41 suites passing · 540/540 assertions` — a fully green-looking
assertion line that was ten assertions short.

Enforced now:

- `scripts/suite-registry.mjs` is the single list of suites. `summarise()` computes denominators from the **registry**,
  never from what answered; an unparsed or missing suite is named and drags the run to failure:
  `2/3 suites passing · 8/8 assertions — INCOMPLETE: no summary: beta (the assertion count covers 2 of 3 registered
  suites, not a green baseline)`.
- `baselineIntegrity()` judges the recorded baseline against the registry, so removing a suite or writing a baseline
  before adding one fails the gate with the reason (`suite not in the baseline: …`, `baseline covers N suites, the
  registry has M`).
- `test/baseline-guard-test.mjs` (7 assertions) proves both rules, including that a baseline claiming `allGreen` while
  containing an unparsed suite is rejected.

Current baseline: **42/42 suites · 557/557 assertions** (41 previous + the guard suite), on the same build, so all
packaged evidence remains valid.

## Controlled-drug authorisation and stock safety — preserved

- Authorisation is proven by the suite that asserts the refusal happens **before** stock moves, that a second
  verification is refused, and that the register is append-only.
- Stock safety is proven independently by `test/stock-test.mjs`, which now verifies the controlled prescription first
  and then still asserts `insufficient_stock`, `on_hand` unchanged, no dispense row and the prescription still active —
  the stock guard was not weakened to make the new rule pass.

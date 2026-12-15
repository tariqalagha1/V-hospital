# VH execution state — resume here

**Start every session with `npm run gate`.** It reads `docs/requirements.json` (the mandatory queue) and
refuses to pass while anything is outstanding; `npm run gate:next` prints the id to work on next.

Single source of truth for picking up work. Updated at each stopping point; keep it short.

## S1 — shared-core security remediation (branch `s1/core-security`)

**Current baseline:** 64/64 suites · 690/690 assertions (`docs/baseline/test-results.json`), schema v54.
Branch HEAD `73d0993`; `npm run gate` still FAILS on stale packaged-desktop evidence (build hash `2e8e6263…` vs current `bb48d462…`; B08 open) — not an S1 product failure.

| item | status | evidence |
|---|---|---|
| S1-01 F-03/DH-01 packaging guard + production desktop entry | committed `a4b7b12` | `s1 packaging guard` 6/6 |
| S1-02 F-02 explicit `VH_MODE`, dev routes/seed off in production | committed `4aa2a35` | `s1 mode` 6/6 |
| S1-03 F-14 remove hardcoded passphrase; runtime key file/env | committed `4a08b5b` | `s1 secret source` 5/5 |
| S1-04 F-25 pre-migration VACUUM INTO snapshot gate, FK-safe migrate | committed `a077ccd` | `s1 migration gate` 4/4 |
| S1-05 F-01 async scrypt N=131072 + transparent rehash | committed `ba82efe` | `s1 password hash` 5/5 |
| S1-06 F-04 session idle timeout, rotation, disable revocation, purge | committed `b73342a` | `s1 session` 4/4 |
| S1-10 F-07 denial audit (401/403/CSRF), no duplicates | committed `d106f1f` | `s1 denial audit` 3/3 |
| S1-13 F-13 single canonical audit helper across core | committed `6fe5e26` | `s1 audit coverage` 5/5 |
| S1-14 F-09 dynamic SQL identifier allowlist | committed `d96b863` | `s1 sql identifier` 3/3 |
| S1-11 F-11 price override permission, audit, second approver threshold | committed `27fc67a` | `s1 price override` 6/6 |
| S1-12 F-12 mandatory idempotency keys on money/stock postings | committed `73d0993` | `s1 idempotency` 5/5 |
| S1-08 F-06 patient access-scope design | committed `f3edc4e` — **design only, awaiting `APPROVED — implement F-06`** | `docs/S1-F06-ACCESS-POLICY-DESIGN.md` |
| F-16 TOTP secrets encrypted at rest, MFA login | present in shared core (AES-256-GCM, key from env/key file) | `secrets` 7/7 |

**Stop:** S2/gateway/TLS/remote sessions/browser access not started. Continue only after owner authorizes S2 and resolves F-06 design decisions.

## Last verified

| item | value |
|---|---|
| regression | **64/64 suites · 690/690 assertions** (`docs/baseline/test-results.json`) |
| schema | **v54**, 145 tables, migration 54 |
| parity | 27.61 % (18.5 / 67) — unchanged; nothing matched against observed HM7 behaviour yet |
| Electron | 31.7.7; portable build `F:\VH-dist\win-unpacked` → deployed copy `F:\VH-portable-test` |
| data | `%LOCALAPPDATA%\VH Hospital Manager\data` (6 seeded patients; `MRN-LIVE-1` exists only in the dev tree as an HL7 test artefact — do **not** import it) |
| checkpoints | `P11-02` … `P12-BETA-06b-app-20261130-234612` in `C:\Users\tariq\Documents\VH-backups`, manifests verified |

## Execution controls (HERMES-EXEC-001)

- `AGENTS.md` at the repository root — the standing contract, authorized by the owner.
- `docs/requirements.json` — the mandatory queue: 13 approved ids, `approved_ids` locked, `baseline.requirement_count` so the queue cannot shrink.
- `npm run gate` (`scripts/acceptance-gate.mjs`) — completion is decided by evidence. It rejects an `open`
  item, a `verified` item whose suite is not green in `docs/baseline/test-results.json`, a missing
  `docs/evidence/<ID>.json`, a failed recorded run, a scenario that no longer exists in `desktop/verify.cjs`,
  evidence stamped with a different build hash than the current tree, a waiver with no author, and a
  removed or shrunken queue. `npm run gate:next` prints the next id.
- Evidence format: `docs/evidence/<ID>.json` = `{requirement, scenario, build, ok, failed, capturedAt}`,
  copied from the harness summary after the packaged run that proved it.

## MED-01/02/03 — implemented at service and suite level

Schema **v28**: `drug_catalogue.dispense_unit` / `inventory_unit` / `units_per_pack` / `billing_unit`,
`prescription.dispense_unit` snapshot, and `dispense_batch` (append-only) recording which lot paid for
which dispense. `stock.deduct` now returns its per-lot draws; `pharmacy.dispense` writes them and refuses a
dispense in a unit the drug is not held in; `billing.reconcileDispensedItems` charges dispensed
prescriptions once (repeat runs add nothing).

Suite `medunits` **10/10**, baseline now **32/32 · 412 assertions**, build `9e19bafed3b4d5f1`.

**Next:** one packaged graphical run of the `dispense` scenario capturing unit, allocations and the
reconcile result, then evidence for MED-01/02/03 and the gate.

## Next executable action — MED-01 (explicit medication dispensing units)

Inspection done, nothing implemented yet:

- `drug_catalogue` (db/schema/v7.sql) has `form` and `strength` but **no dispensing unit and no pack size**.
- `prescription` (v24) has `quantity_units` / `dispensed_units`, so quantities are already counted in units —
  what is missing is *which* unit and how a pack converts to it.
- Consequence: a liquid or a vial can still be dispensed as if it were a whole tablet count.

Plan of record (bounded, one vertical slice):

1. `db/schema/v28.sql` — `drug_catalogue.unit` (`TABLET|CAPSULE|ML|VIAL|AMPOULE|SACHET|TUBE`) and
   `units_per_pack` (> 0), backfilled from `form`; `prescription.unit` snapshot so a later catalogue edit
   cannot relabel historical prescriptions.
2. `server/pharmacy.mjs` — refuse a dispense whose quantity is not whole units, refuse a prescription whose
   unit contradicts the drug's unit, and keep FEFO/partial-fill behaviour unchanged.
3. `test/dispensing-units-test.mjs` — units respected on full and partial dispense, mismatch refused,
   pack conversion correct, historical prescription keeps its unit after a catalogue change.
4. Harness scenario `dispense` extended to show the unit on screen and a refused mismatch.
5. Evidence `docs/evidence/MED-01.json`, gate, then MED-02 and MED-03.

## Open right now

- **Resolved.** The graphical Dispense button did nothing because `web/departments.js` has its own `el()`
  helper that treated `onclick: fn` as an **attribute** (`setAttribute('onclick', fn)` → the string
  "[object Function]"), and the page is served with `script-src 'self'`, so even a real inline handler
  would be blocked. No click handler in that module had ever run — the earlier "verification" of other
  department buttons was HTTP-level, not UI-level. Fixed: `el()` now binds functions found under an
  `on*` key with `addEventListener`, so handlers survive any number of re-renders.
- **Partial dispense verified through the packaged interface**: the harness sets the units box to 3,
  clicks Dispense in the Pharmacy worklist, and the database shows prescription 1
  `partially_dispensed`, `6` prescribed / `3` dispensed, one `prescription_dispense` row of 3, batch
  `SYN-AMOX-500` 100 → 97, and a `dispense -3` ledger movement.

## Known gaps (B04 remainder)

- Medication-unit validation is still permissive: `units` is an integer count, but there is no
  `dispensing_unit` concept (tablet vs ml vs vial), so a liquid prescription counts vials as units.
- Batch traceability stops at the movement ledger reason text; a dispense row does not record which
  batch(es) it consumed.
- Financial reconciliation of dispensing against billing is not wired: a dispense produces no invoice
  line, so the pharmacy's stock movement and the patient's bill are not yet joined.


- **Packaged graphical dispense is NOT yet demonstrated.** Harness scenario `dispense` reaches the
  Pharmacy worklist in the packaged app and finds the Dispense button, but clicking it left
  `pharm-msg` empty and the database unchanged (`prescription 1` still `active`, 0 dispensed, no
  `prescription_dispense` row). The endpoint itself is proven: `GET /api/prescriptions/pending` returns
  the row (200) inside the same packaged instance, and suite `dispensing` is 13/13. Next session must
  find why the click handler does not run — start by checking whether the button is re-rendered out from
  under the click by `loadWorklist()`.

## Done

- **Payables workspace is operational and verified graphically in the packaged app**: supplier balances
  (invoiced / paid / outstanding with an overdue total), open invoices with **Match → Approve → Pay**, and
  an invoice entry form. Harness scenario `payables` ran the whole cycle:
  `Booked INV-GUI-1 for $60.00` → `Matched INV-GUI-1: matched` → `Approved INV-GUI-1` →
  `Paid $30.00 on INV-GUI-1`. The packaged database then held invoice `INV-GUI-1` `approved` / `matched`
  / $60.00, one payment of $30.00 and one matching ledger withdrawal — partial payment, three-way match
  and the bank effect all agreeing.
- Defect found by driving it: `/api/suppliers` needs `purchase.read`, which the billing role did not hold,
  so the supplier select was empty and booking failed with `supplier_not_found`. Billing now reads the
  supplier list, which an AP clerk legitimately needs.
- **B05/B06 — accounts payable and three-way matching** (schema **v27**, 89 tables):
  `supplier_invoice` (unique per supplier + number, so a resend is a duplicate rather than a second debt),
  `supplier_invoice_line` carrying the **recorded verdict** of the match, append-only `supplier_payment`
  with an `idempotency_key`, and append-only `supplier_payment_allocation` so partial payment is a
  first-class case. Matching compares invoice quantity and price against the purchase-order line and the
  received quantity, storing `matched` / `qty_variance` / `price_variance` / `no_receipt` / `unmatched`
  plus the variance amount; an invoice cannot be approved before it is matched, and cannot be paid before
  it is approved. Money leaves through the **banking ledger** (`withdrawal` tagged to the payment), so
  there is one set of books. `/api/payables/summary` reports per-supplier balances and overdue items.
  Suite `payables` **15/15**.
- Guards proven: duplicate invoice 409, overpayment 409, retried payment with the same idempotency key 409,
  payment edits/deletes refused by trigger, clinical role 403 on read and write.
- **Procurement is operational and verified graphically in the packaged app**: suppliers table + authoring
  form, purchase orders with **Order** and **Receive** actions, and a draft-order form (supplier, item,
  quantity, unit cost). Harness scenario `procurement` ran the whole lifecycle:
  `Supplier GUI Medical Supplies added` → `Drafted PO-20261130-0004` → `PO-… ordered` →
  `Received PO-20261130-0004`, with the packaged database showing the order `received`, AMOX-500 stock
  97 → **147**, and one receipt line `qty 50, lot LOT-GUI-1, expiry 2028-06-30`.
- Three contract defects found by doing it rather than guessing: the receipt payload is
  `{ poLineId, qty }` (not `lineId/quantity`), and `stock.receive` refuses units without a **lot and an
  expiry**, so a goods receipt must carry both — the UI now asks for them and the harness supplies them.
  Re-running the scenario also proved the supplier uniqueness guard (`Refused: supplier_exists`).
- **Banking workspace is operational and verified graphically in the packaged app**: Accounts table with
  live derived balances, ledger with per-entry **Reconcile**, and three forms — open an account, post a
  transaction (deposit/withdrawal/fee/refund) and transfer between accounts. Harness scenario `banking`
  drives it end to end: `Opened Cash desk` → `Opened Hospital bank` → `Transferred $250.00`, with the
  packaged database showing `transfer_out 25000` / `transfer_in 25000` and derived balances
  $750.00 / $250.00.
- Two defects found by doing it graphically: the forms were built **before** the first account fetch, so
  the account selects had no options and the first transfer was impossible (`Refused: choose two
  different accounts` was the honest symptom); and the transfer step itself needed the destination
  select set deliberately — both selects defaulted to the same account, which the service correctly
  refused.
- **B05 (part 1) — banking** (schema **v26**, 85 tables): `bank_account`, an append-only
  `bank_transaction` ledger and `bank_reconciliation` (kept separate so the ledger stays immutable).
  **Balances are derived**, never stored — opening balance plus the sum of entries — so a balance cannot
  disagree with its own history. Deposits, withdrawals, fees and refunds; a withdrawal that would
  overdraw is refused (`409 insufficient_funds`); a transfer writes **both legs as one unit of work** and
  a transfer to the same account is refused. Reconciliation attaches a statement reference to an existing
  transaction and is refused twice. Permissions `banking.read`/`banking.manage` (billing, admin); a nurse
  gets 403 on both routes. Suite `banking` **13/13**.
- Two collisions fixed on the way: `transfer` already existed for wards (aliased `transferFunds`), and the
  service's own transfer legs were blocked by the very guard that stops a caller posting half a transfer —
  `postTransaction` now takes `internal: true` for its own use.
- **B04 (part 1) — dispensing and stock integrity** (schema **v24**): the prescription table was rebuilt
  to carry `quantity_units` and `dispensed_units`, with CHECKs that refuse dispensing beyond the
  prescription and refuse `dispensed` while units remain. **Partial dispensing** is now real
  (`partially_dispensed` until the last fill), over-dispense is `409 exceeds_prescribed`, and a repeat
  fill is `409 already_dispensed`. **Expiry protection**: `deduct()` now takes FEFO only from batches
  whose `expires_on` has not passed; if the whole balance is expired the deduction is refused with
  `409 expired_batch` **and the balance is restored** before the error leaves the transaction.
  Suite `dispensing` **9/9** — partial fills, over-dispense, insufficient stock (balance unmoved),
  expired-batch refusal with balance restored, FEFO skipping an expired lot, two concurrent dispenses
  admitting exactly one, and a return moving stock with a ledger row.
- **Beta slice 3 — optical retail** (schema **v23**, 81 tables): `optical_prescription` + `optical_rx_eye`
  (per eye, axis 1–180, **a cylinder without an axis is refused** because the laboratory cannot grind it),
  `optical_order` with a workshop pipeline `ordered → in_workshop → ready → dispensed` plus cancel, and
  append-only `optical_order_event`. Frames, spectacle lenses and contact lenses are priced from the
  existing `price_item` tariff — no second price list. Invoicing calls the **billing service** and stores
  the invoice id, so the shop keeps no second set of books. Permissions `optical.read`/`optical.manage`
  (physician, nurse, registrar, billing, admin); invoicing still requires `invoice.create`, so a physician
  correctly gets 403 and billing does it. Suite `optical` **14/14**.
- **Optical retail department**: patient search, prescription with sphere/cylinder/axis per eye, order
  with frame and lens, workshop buttons (To workshop → Ready → Dispense) and Invoice.
- **Verification harness now ships in the build**: `desktop/**/*` added to the builder `files`, so
  `verify.cjs` no longer has to be copied in by hand after each build (confirmed present in
  `resources/app/desktop/`).
- **Live transaction check inside the packaged app**: prescription 201 (2 eyes) → cylinder without axis
  refused 400 → order 201 total 20000 → in_workshop → ready → dispensed with trail
  `created,workshop,ready,dispensed`; invoice correctly **403** for a physician.
- **Beta slice 2 — internal communications** (schema **v22**, 77 tables): `thread`, `thread_participant`
  (with a `last_read_id` high-water mark) and append-only `message` (triggers refuse update and delete).
  Authorisation is membership — a thread id guessed from a screen is useless to a non-participant (403).
  A direct thread needs exactly two participants; a broadcast may hold more. Unread is a comparison
  against the mark, never a row per recipient, and the mark never moves backwards. Owner-only close, and
  a closed thread refuses new messages. Routes `/api/threads`, `/:id`, `/:id/messages`, `/:id/read`,
  `/:id/close`, `/unread`. Permissions `comms.read`/`comms.write` (physician, nurse, registrar, lab,
  admin). Suite `comms` **13/13**.
- **Messages department** lists threads with unread counts, opens a thread (marking it read), replies,
  and starts a conversation. Verified in the packaged app both by heading and by real transactions:
  create 201 → reply 201 (2 messages) → unread 1 → read 200 → unread 0 → outsider 403
  `not_a_participant`.
- **Beta slice 1 — tasks and events** (schema **v21**, `work_item` + append-only `work_item_event`):
  one table covers both (a task is owed by a due time, an event occupies a window), with CHECK
  constraints that refuse a finished item without a closer, a cancelled one without a reason, an event
  without a window. Lifecycle open → in_progress → done/cancelled, plus reopen and assign; every change
  writes a history row in the same transaction. Permissions `task.read`/`task.manage` (physician,
  nurse, registrar, admin). Routes `/api/work-items`, `/:id`, `/:id/{assign,start,complete,reopen,cancel}`,
  `/due`. Suite `tasks` **15/15**; the **Tasks & events** department lists, creates, starts, completes,
  reopens and cancels, and is verified inside the packaged app.
- **Checkpoint P12-BETA-01-app-20261130-213107** (161 files, `VACUUM INTO` DB snapshot 823,296 B).
- **Packaged departmental verification passes**: harness scenario `departments` drives all eleven rail
  entries inside the packaged Electron app and asserts each heading — `ok: true`, zero failed steps,
  one `capturePage()` per department. (Dashboard, Reception, Appointments, Wards & beds, Laboratory,
  Radiology, Pharmacy, Procurement, Reports, Billing & insurance, Administration.)
- **Ward operations are operational** in the Wards & beds department: patient search → **Admit**,
  **Transfer** to another free bed, **Discharge**. Uses `POST /api/admissions`,
  `/api/admissions/:id/transfer`, `/api/admissions/:id/discharge`; refusals surface as
  *bed already taken* / *already an inpatient*. Verified over HTTP: admit 201 → double admit 409
  `bed_occupied` → transfer to A-2 → discharge → 4 free again.
- **Seed now creates reference data above the encounter guard**: three consultation rooms with
  08:00–17:00 hours, and ward *Ward A* with beds A-1…A-4 (`kind` must be `standard`, not `bed`).
- **Appointment opening hours respect a configured timezone** (`VH_TZ`, default UTC so stored
  appointments keep their meaning); `dayOf` and `minutesOfDay` now derive hospital-local values.
- **Duplicate registration can be overridden by an authorised user only**: `patient.override` (admin),
  a mandatory `duplicateReason`, and a `patient.register.override` audit row. Registration suite
  **13/13**.
- **Reception is operational**: `server/patients.mjs` (`registerPatient`) + `POST /api/patients`,
  permission `patient.create` (registrar), MRN allocated server-side, duplicate refusal on
  name + date of birth, audit row in the same transaction, `test/registration-test.mjs` **10/10**.
  The Reception department renders the registration form and a *Start an encounter* button.
- **Appointments is operational**: day list from `/api/appointments?day=`, room picker from
  `/api/resources`, patient search, booking with duration. Booking without a room now returns
  **400 `resource_required`** instead of a 500. Seeding now creates three rooms with 08:00–17:00
  opening hours **above the encounter guard**, so an existing database can book.
- Eleven modules: clinical core, orders/results, pharmacy/stock, billing/finance, scheduling (interval-safe), insurance claims, wards/beds, nursing (NEWS2), laboratory/imaging, forms, procurement. Schema + service + API + chart panel each.
- Workspace tabs inside a chart: Clinical, Nursing & ward, Laboratory & imaging, Scheduling, Insurance, Billing.
- **Department rail** (hospital-level, no patient needed): Dashboard, Reception, Appointments, Wards & beds, Laboratory, Radiology, Pharmacy, Billing & insurance, Procurement, Reports, Administration — all reading live services.
- Development one-click sign-in (dev-only endpoints, 404 outside development; no passwords returned to the browser).
- Electron shell with contextIsolation + sandbox, data outside the install tree, single-instance, port scan, logging.
- Verification harness `desktop/verify.cjs` (frozen): scenarios `sign-in`, `dashboard`, `chart`; required steps now fail the scenario; `ok`/`failed` in the JSON summary; captures via `capturePage()`.

## Next, in order

1. **Reception workspace** — registration form → `POST /api/patients`, then open an encounter. Replaces the hint.
2. **Appointments workspace** — day view from `/api/resources`, `/api/resources/:id/slots`, `/api/appointments`; book/cancel without a patient preselect.
3. **Operational actions in departments** — expose ward admit/discharge, lab result entry, stock adjust, PO receipt as buttons calling the existing services.
4. **Harness scenario `departments`** — click each rail entry, assert the heading, capture.
5. **Beta slices**, each with interface + rules + API + tests: tasks & events → communications → optical retail → pharmacy/inventory completion → procurement/banking → financial workflows → reporting/printing.
6. **Installer** — blocked: `winCodeSign` needs symlink privilege this standard-user account lacks. Separate from product work.

## Known gaps

- Financial and scheduling panels never visually certified in an authenticated browser before the dev-login existed; now possible.
- KPI tiles not yet reconciled against SQL counts one by one.
- `stock?low=1` was corrected; verify the count matches `on_hand <= reorder_level`.

## How to resume a session

```
cd C:\Users\tariq\Documents\VH
npm run test:report            # expect 22/22, 288/288
PORT=4242 node dev.mjs         # dev server with one-click sign-in
VH_PORT=4244 VH_VERIFY=<json> VH_VERIFY_SCENARIO=dashboard "F:\VH-portable-test\VH Hospital Manager.exe"
```

Build: `CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --win dir` (ignore the winCodeSign symlink error; the app dir is produced before it).

## GUI-04 / GUI-05 + harness integrity (build 8a593c… -> next)

- **Timezone**: scheduling resolves the facility zone from `VH_TZ`, then `data/facility.json`, then
  `Asia/Riyadh` (UTC+3). Stored instants stay UTC; the interface renders them with `Intl` in the facility
  zone, so a row no longer shows `starts_at.slice(11,16)` (that slice is why a cancellation printed 08:00
  after a 11:00 reschedule).
- **`/api/facility`** exposes `{ timezone, name }`; the appointments view formats through it.
- **Harness verdict** moved to `desktop/verdict.cjs` so it can be tested: any step returning `FAIL…`,
  any step that did not run, and any `timeout` step all fail the scenario. `test/harness-verdict-test.mjs`
  is the negative control (16 checks) and `scripts/reverify-all.mjs` re-runs every scenario after a build.
- **Suites**: 34 suites / 436 assertions (added `harness-verdict`, `scheduling-zone`). `scheduling-test.mjs`
  pins `VH_TZ=UTC` for its UTC-ISO fixtures; `scheduling-zone-test.mjs` proves the Riyadh clock.
- **GUI-04 appointments** verified graphically: book 09:00 local -> stored 06:00Z, duplicate slot refused,
  reschedule to 11:00 local, cancel — all correlated on the appointment id the server assigned.
- **GUI-05 billing** verified graphically: two-line invoice 10000, part payment 3000 with deposit,
  settlement to 10000, refund 2000 (needs a reason — the service refuses `reason_required`), credit note
  1000 with reason, idempotent replay, `409 idempotency_conflict`, audit rows present.

## GUI-06 messages + version control (build 2dffa5e2f751a7c5 +)

- **GUI-06 verified graphically**: thread created from the compose form with the nurse as participant (id 4),
  author unread 0, reply from the author, participant unread 2 -> 0 after read, participant reply accepted,
  outsider (`admin`) refused `403 not_a_participant` and the thread absent from their list, and the thread
  still holds 3 messages with both participants after switching sessions.
- **Financial reconciliation label corrected, not the accounts**: invoice 31 in the packaged DB is
  `total 10000, paid_cents 8000, credited_cents 1000, status open`; `payment_adjustment` holds one
  `refund 2000` naming payment 26 with a reason, `credit_note` CN-20261202-00002 holds 1000, and the audit
  trail is `invoice.create, payment.take x2, credit_note.issue, bank.transaction, payment.refund`.
  Adjusted 9000, net retained 8000, outstanding 1000 — the old "net=10000" label summed payments and ignored
  the refund. Regression added to `test/billing-test.mjs` (17/17) including over-refund refusal.
- **Refund contract**: `POST /api/payments/:id/refund` needs `{ amountCents, method, reason }`; a bad payload is
  `bad_method`, an over-refund is `exceeds_payment`, and the successful status is **200**, not 201.
- **Git**: local repository initialized with a sanitized `.gitignore` (no `data/`, `*.db`, credentials,
  `node_modules/`, `scratch/`, reference-installation dumps). Initial commit 276 files. **No remote configured,
  nothing pushed.**

## B07 reports and report designer (build 9d8dd6dd9d4c089e, schema v30)

- **Recovered from the reference installation first**: `VS_ReportTemplate` holds 86 rows whose payload is an RTF/Crystal
  blob, with `Name`, `Type`, `Category`, `IsSystem`, `OwnerID`, `ReadRoleID`, `WriteRoleID`, and an empty
  `VS_ReportTemplateFolder`. So the original shape is a *stored, categorised, role-guarded definition that is authored,
  previewed and printed* — not a CSV button and not a SQL console.
- **`v30`**: `report_folder`, `report_template` (dataset, columns, filters, sort, layout, read/write roles, version),
  append-only `report_run` guarded by update/delete triggers.
- **`server/reports.mjs`**: the only SQL in the file is authored here; a template names keys from a dataset whitelist
  (invoices, payments, refunds, appointments, admissions, stock, patients). Refusals: `unknown_dataset`,
  `unknown_column`, `unknown_sort`, `unknown_param`, `columns_required`, `bad_enum`, `bad_date`, `name_taken`,
  `stale_version`, `forbidden_role`. A column key carrying SQL is simply an unknown column.
- **Routes**: `/api/reports/datasets|folders|templates`, `PATCH /api/reports/templates/:id` (versioned),
  `POST …/run`, `GET …/runs`, `GET …/export.csv`. `report.manage` was granted to the two roles that already held
  `report.read` (billing, admin) — authoring is not widened to clinical roles, and the suite proves nurse gets 403.
- **Workspace**: the old panel was a finance table plus three CSV links; it is now a designer — dataset picker, column
  checkboxes, filters/parameters, sort, heading/folder/paper, Save (create or versioned update), Preview, Print
  (`@media print` shows only the rendered report), CSV, saved-report list with Open, and run history.
- **Packaged verification** (`reports` scenario): `Saved “GUI-07 balances …” v1` → `PASS headers=Invoice,Patient,Balance ·
  Rendered 42 rows` → `PASS csv header=Invoice,Patient,Balance runs=2` → `PASS print invoked · runs 2 -> 3` →
  `PASS reopened name+layout+columns` → `PASS nurse 403 forbidden`.
- **Suite** `test/reports-test.mjs` 20/20; regression **35 suites · 458 assertions**.
- **Parity**: `Reports/printing` MISSING → **PARTIAL** (19.0 → 19.5 weighted, **28.36 % → 29.10 %**; counts
  5 MATCHED / 3 ENHANCED / 23 PARTIAL / 36 MISSING). `ReportsModule` deliberately stays MISSING because its own claim —
  86 shipped templates — is still true. 58 original requirements remain open (HM7-45 now `in_progress`).

## B08 — HM7-31 InitialStock (schema v31, build cd30ac6cc326e11b)

- **Recovered need**: the gap was never "an adjustment button" (`stock.adjust` existed) but a *count document* — a snapshot
  of expected balances, the counted figure, the variance, and one posting that cannot be replayed.
- **v31**: `stock_take` (reference `ST-YYYYMMDD-NNNN`, `counting|posted|cancelled`), `stock_take_line` with a generated
  `variance_units`, a trigger refusing edits to a posted take, and `stock_batch.unit_cost_cents` for valuation.
- **`server/stocktake.mjs`**: `openTake` snapshots `stock_item.on_hand` per item (and the average lot cost where one
  exists); `recordCount` refuses a closed take; `postTake` refuses a partially counted sheet (`422 count_incomplete`),
  applies each variance through `stock.adjust` with the take reference as the reason, marks it posted and audits it;
  `valuation` derives value = cost × on hand and counts uncosted items.
- **Packaged evidence**: `PASS opened ST-…` → `PASS … posted · AMOX-500 51 -> 53 · net variance 2` →
  `PASS repost refused 409 take_closed balance unchanged` → valuation label rendered.
- **Suite** `test/stocktake-test.mjs` 10/10; regression **36 suites · 470 assertions**; full re-stamp of every scenario on
  `cd30ac6cc326e11b` including `stocktake → HM7-31`.
- **Parity**: unchanged at **29.10 %** — `InitialStock` was already PARTIAL and stays PARTIAL; the row's description now
  names the count document and its remaining gap (lot cost is not captured at receipt, no barcode, no per-location count).
- **Backlog accounting** is now a script, not prose: `node scripts/original-backlog.mjs` prints open / in progress /
  blocked / accepted / outstanding and asserts the parity ledger equals the backlog (59 = 59).

## B08 — HM7-36 supplier returns (schema v32, build fa2a3957ed572975)

- **v32**: `goods_receipt_line.batch_id` (the batch a receipt created), `supplier_return` (reference `SR-…`, credit value and
  state, idempotency key) and `supplier_return_line` (receipt line + batch + qty + unit cost).
- **`server/returns.mjs`**: `returnable()` lists received lines with eligible = received − already returned and the
  acquisition cost; `createReturn` refuses a missing reason, a receipt line from another order, an over-return
  (`409 over_return` with the eligible figure), a batch that no longer holds the units (`409 batch_short`) and a reused
  idempotency key carrying a **different** payload (`409 idempotency_conflict`); identical keys replay the original.
- **`stock.returnToSupplierBatch`** takes the units out of the named batch (not FEFO) and posts a `return` movement;
  `stock.receive` now carries `unitCostCents` into the batch, so valuation is real for received stock.
- **Packaged evidence**: `received 12 @ cost 300c` → `SR-20261202-0001 credit 3600c · AMOX-500 57 -> 45 · returnable now 0`
  → `second return refused 409 over_return`.
- **Suite** `test/returns-test.mjs` 11/11; regression **37 suites · 481 assertions**; all 11 scenarios re-stamped on the build.
- **Parity**: `PurchasesModule_Returns` MISSING → **PARTIAL**: **19.5 → 20.0 weighted, 29.10 % → 29.85 %**;
  counts 5 MATCHED / 3 ENHANCED / 24 PARTIAL / 35 MISSING.

### Open, recorded rather than papered over

1. **Stock-take drift**: posting applies `counted − expected` against the balance as it was when the sheet opened. If
   stock moves between counting and posting, the variance is applied to the *new* balance. The balance-check inside
   `stock.adjust` refuses a negative outcome, but a drift that stays positive is not detected. Next step: at posting,
   compare each line's current `on_hand` with its `expected_units` and refuse with `409 count_stale` when they differ,
   forcing a recount. Not implemented in this cycle.
2. **Supplier credit is recorded, not applied** — there is no general ledger, so `credit_state` stays `open`.
3. **Tenancy**: no core table carries a tenant or facility id; isolation is the deployment boundary (one database per
   facility). Recorded as a production-certification requirement, not a schema redesign.
4. **Accounting (HM7-28/29)**: reference tables recovered as a design input only; a chart of accounts, posting periods
   and the decision on whether banking is the subledger are owner decisions, not implementation guesses.

## VH-RECOVERY-001 — project isolation incident and stock-take drift guard

- **Contamination found and isolated**: an ER-simulator helper (`scripts/p28-attach.py`, sha256
  `ddf7a8e13620fd4616b79becd93829e9ad199d6113bfa86942f26ed9d8009353`) had been written into this tree during an
  accidentally submitted ER prompt. It was untracked and referenced `scripts/bedside3d.gd`, which does not exist in
  VH. It was copied to the ER backup (`stray-from-VH-scripts-p28-attach.py`, hash appended to that manifest) and
  removed; `git status --porcelain` is back to empty. **No other VH file, database, document or evidence was touched**
  by the ER session — the ER work lived entirely in `F:\ER-DEV-VISUAL`.
- **Baseline confirmed by measurement, not assumption**: schema **v32**, build **fa2a3957ed572975**, 37 suites / 483
  assertions green, gate 12/13 verified with B08 outstanding, parity 29.85 % (20.0/67), backlog 59 outstanding.
- **Stock-take drift guard (HM7-31 residual)**: posting now compares each line's current `on_hand` with the
  `expected_units` captured when the sheet opened and refuses with `409 count_stale` (listing the drifted items)
  instead of applying a variance measured against a balance nobody counted. `POST /api/stock-takes/:id/resync`
  re-baselines expectations to the current balance (and the counted figure with it, so a delivery that arrived
  mid-count is not taken back out); the pharmacy card has a **Resync to current stock** control.
- **Tests**: stocktake suite 12/12 (drift refusal leaves the balance untouched; resync then posts with variance 0).

## Supplier credit memos (AP) — v33, and the stock-take recount correction — v34

- **A return now becomes an AP credit memo.** `supplier_credit` is one-per-return (`return_id` unique), numbered
  `SC-YYYYMMDD-NNNN`, append-only, with `supplier_credit_allocation` drawn against supplier invoices and
  `supplier_credit_refund` for the one path that moves money. Issuing a credit writes **no** bank entry — proven in
  the suite by counting `bank_transaction` before and after — and `payables.invoiceTotals`, the invoice list, the
  payables summary and the overdue query all subtract credit allocations alongside payments, so a credit settles an
  invoice exactly like money does without pretending to be money.
- **Refusals carry their reason**: `credit_exists` (second credit for the same return), `nothing_to_credit`,
  `excess_allocation` (beyond the credit's unapplied balance *or* the invoice's outstanding),
  `invoice_supplier_mismatch`, `invoice_settled`, `excess_refund`. A duplicate click is stopped by arithmetic, not by
  refusing the invoice — an invoice may legitimately be settled in two draws (600 then 400 of a 1000 credit).
- **A refund needs two rights**: `payables.manage` *and* `refund.issue`, so a return cannot turn into cash by someone
  who only books invoices. It deposits through `banking.postTransaction` and reduces the unapplied balance.
- **Stock-take re-baselining no longer overwrites a count.** `resyncTake` demands a reason, writes the figures it
  replaces to `stock_take_line_history` (append-only), sets the expectation to the current balance and puts the drifted
  line back to **uncounted** — posting then refuses `422 count_incomplete` until a human recounts. Regression covers a
  real shortage plus a concurrent receipt: the shortage is the only variance posted, and the delivery stays in stock.
- **Packaged evidence**: `suppliercredit` scenario — physician stages the delivery and return, billing issues
  `SC-20261205-0001 for $10.00 — no cash moved`, applies it, and the invoice reads `credited 1000c, paid 0c,
  outstanding 4000c, payment rows 0`; the credit reads `applied, unapplied 0`.
- **Parity unchanged**: 29.9 % (20/67) — the credit memo improves `PurchasesModule_Returns`'s behaviour and text, but
  the original return/credit screens, printed documents and the GL posting of a credit are still absent, so the row
  stays PARTIAL rather than being moved on new plumbing.

## General ledger (v35) — HM7-28/29

- **Double entry that refuses to be approximate.** `gl_journal` + `gl_journal_line` are balanced in the service and
  shaped by CHECK constraints (one side per line, positive integer cents); an unbalanced entry is `422 unbalanced`
  and writes nothing. Posted journals and lines are immutable by trigger — a correction is a **reversal**: a new
  journal with the sides swapped, naming the original, carrying a reason, audited, and refusable only once.
- **Periods close by a person.** A monthly period is created on first use; closing it refuses further postings at
  both the service and the trigger, and reopening is an explicit, audited act. Closing an unbalanced period is
  refused.
- **A document is recognised once.** Every journal carries `event_key` unique in the database. A subledger sweep
  (`POST /api/gl/sync`) posts each invoice delta, payment, bank line, supplier invoice/payment/credit, stock movement
  and opening once; re-running it posts nothing, and the same key with different amounts is `409 event_conflict`.
- **No double recognition of money.** A patient payment posts `Dr undeposited funds / Cr A/R` and the bank line that
  banks it posts `Dr bank / Cr undeposited funds` — one event, two legs. A supplier payment's withdrawal and a
  supplier refund's deposit are tagged with `source_kind`/`source_id` on `bank_transaction` and skipped by the bank
  sync so the document posts the ledger, not the movement it caused.
- **The ledger starts on purpose.** `POST /api/gl/start` records a cutoff, a reason and an opening journal; anything
  dated before the cutoff is never swept. The screen offers **Use current subledger balances** (`/api/gl/opening-proposal`)
  so the opening states A/R, A/P, inventory, undeposited funds and each bank account — verified against the real
  development database: opening 10000 AR + 5000 undeposited reconciled to the cent.
- **Reconciliations are the product, not a report.** `/api/gl/reconciliation` compares the ledger with the subledger
  on A/R, A/P, every bank account, undeposited funds and inventory (lot valuation at cost), and the trial balance must
  balance. Unapplied supplier credits count against A/P because that is what an unapplied credit is.
- **Verified**: 24 ledger assertions (balance, refusal, replay, conflict, immutability, reversal, closed period,
  concurrency with eight racing payments, armed-failure rollback, all four reconciliations, transfer legs through
  cash-in-transit, reports agreeing with the trial balance) plus the packaged `accounting` scenario — ledger opened
  `JV-20261205-0001`, an unbalanced entry refused, a balanced journal posted, trial balance agreed at $1,250.00, a
  reversal posted, and the database read back clean (3 journals, 4 reconciliations agree).
- **Parity now 31.34 % (21.0/67)**: `CompanyModule` and `CompanyModule_Transfer` moved MISSING → PARTIAL on that
  evidence; the original company-module screens and printed statements are still absent, so they are not MATCHED and
  the two requirement records stay `in_progress` with their gap stated (backlog 59 = parity outstanding 59).

## Accounting review (2026-12-05) — two defects found in the ledger, reference re-examined

- **The opening journal was reversible.** `reverseJournal` accepted it, leaving `gl_ledger` pointing at a journal
  marked reversed. Fixed: `409 opening_immutable`, with corrections made by an ordinary journal against the affected
  accounts. Regression added.
- **Post-cutoff amendments to pre-cutoff documents were dropped in silence.** They still are not posted (their
  balances are inside the opening, so posting would double-count), but `preCutoffChanges()` now names them and
  `/api/gl/reconciliation` returns them as `alerts`, printed on the Accounting screen. Regression added.
- **Stocktake variances and write-offs never reached the ledger.** `postTake` now sweeps the ledger inside its own
  transaction; adjustments and expiry post at the cost of the lot they came off, and inventory reconciles to lot
  valuation. Regression added (`movement N should be posted exactly once`).
- **Reference finding:** HM7's "accounting" is a company cash book, not a ledger — `VS_CompanyAccount` (company
  profile with tax id, CR, currency, default tax), `VS_CompanyBankAccount` / `VS_CompanyBankDeposit` /
  `_Retrieval` / `_Transfer`, and no chart of accounts, journal, period or trial balance anywhere in 244 objects.
  The v35 ledger is therefore an **enhancement**, and the remaining half of HM7-28/29 is the company profile surface
  and the per-side transfer amounts. Detail: `docs/REFERENCE-ACCOUNTING.md`.
- Confirmations with quoted evidence: `docs/REVIEW-CONFIRMATIONS.md`. Methodology review: `docs/INVESTIGATION-001.md`.
- Checkpoints covering this build: `P12-BETA-22-app-20261205-190231` (taken at the re-stamped tree) and
  `P12-BETA-23-app-20261205-190259` (taken at commit `9783384`, the delivery commit; its manifest hashes this file).
  Both are `VACUUM INTO` + SHA-256. `P12-BETA-22` predates the one-line checkpoint note in this section.

## Company module (v36) + accounting integrity (v37) + the approved efficiency changes

- **HM7-28/29 rebuilt against the reference, not against the guess.** The reference's company module is
  `VS_CompanyAccount` (identity, tax ids, commercial registration, currency, default tax), `VS_CompanyBank`
  (name/SWIFT), `VS_CompanyBankAccount` and `VS_CompanyBankTransfer` with `AmountSrc`/`AmountDest`/`TransferredByText`.
  v36 adds `company_profile`, `company_bank`, account→bank assignment, and transfers that carry both sides plus the
  actor — the difference between sent and received is booked as a bank charge so cash-in-transit still nets to zero.
  Verified by `test/company-test.mjs` (11 assertions) and the packaged `company` scenario.
- **What remains of HM7-28** is now explicit from the reference's own UI permissions, not from guesswork: BOMs
  (`ERP_CompanyModule_BOMs`), recipes (`ERP_CompanyModule_Recipes`), the initial-stock edit and the company reports.
  **HM7-29 divergence:** the reference allows transfer edit/delete; here money movements stay append-only and neither
  route exists.
- **Pre-cutoff amendments now post their delta** (v37 `gl_opening_document`): the opening stores each document's
  balance, an amendment is measured against it and posted once as `amendment:…:<n>`, the baseline advances, and the
  reconciliation alert lists only what is still unrecognised. Detection alone was not the answer.
- **Receipt vs supplier invoice proved not to double-count**: the receipt capitalises (Dr inventory / Cr purchases) and
  the invoice recognises the liability (Dr purchases / Cr AP), so purchases nets to zero, inventory equals the costed
  lots, and the payable moves once. Regression added.
- **Postings require an opening**: `postJournal` refuses with `409 ledger_not_started` (the opening itself is exempt),
  which is what caught a transfer booking half a foreign-exchange journal on a database with no ledger.
- **Approved efficiency changes**: dependencies on all 59 requirement records; `examined` on every parity feature
  (34/33 split printed by the backlog); `docs/SEAM-CHECKLIST.md`; **every** packaged scenario now runs in its own
  disposable `VH_DATA_DIR`; work batched per module with one build and one re-stamp.
- Checkpoint covering v37 and the company module: `P12-BETA-24-app-20261205-195821` (435 files, `VACUUM INTO`
  + SHA-256), at build `7ab3d4c9dcb0a6b1`, 40 suites / 540 assertions, 14 packaged scenarios.

## Medical A (v38) — the first batch under the approved Medical priority

Four clinical gaps closed, each inspected against the reference before implementation, each with a suite and a
packaged scenario:

- **HM7-15 BillableItems** — `price_item` was a table nobody billed from. Now `GET /api/tariffs` is the price list and
  `POST /api/encounters/:id/invoice` bills an encounter from it: the line keeps the tariff code and its price, quantity
  multiplies the tariff, an unknown code is refused, and a tariff already invoiced on that encounter is refused
  (`409 already_billed`). Reference: `VS_PriceList`/`VS_PriceListMember` over `VS_Item.DefaultSalePrice`.
- **HM7-20 NurseNotes** — the reference keeps nursing writing in its note machinery (`VS_Note`, folders), so what is
  reproduced is the workflow: templates (`nursing_note_template`), a shift note (`nursing_note`) stamped with shift and
  author and **append-only**, and a ward handover (`handover`) carrying its open items, also append-only.
- **HM7-13 Pharmacy** — a pharmacist verification (`prescription.verified_by/at/note`) that is recorded once, is
  required before any controlled drug is dispensed (`409 verification_required`), and every controlled dispense writes
  an append-only `controlled_drug_register` row with the balance struck afterwards. Ordinary drugs are unchanged.
- **HM7-08/09 Laboratory** — the specimen worklist filters by order **and specimen** status; a rejection is an event
  with a mandatory reason, and the reason is now kept on the specimen itself (`reject_reason`) rather than only in the
  trail.

Evidence mapped: `MED-01…03` → HM7-13, `GUI-01` → HM7-17, `GUI-02` → HM7-08, `GUI-03` → HM7-10, `GUI-05` → HM7-15.
New: `test/medical-a-test.mjs` (10 assertions) and two packaged scenarios — `nursing` (note, handover, verify,
controlled dispense → register balance 96, specimen rejection) and `tariffs` (bill $150.00, duplicate refused, line
carries `ED-CONSULT`).

Requirement records HM7-08, 09, 13, 15, 20 are `in_progress` with narrowed, written gaps — none is claimed complete.
The dependency map was corrected where delivery disproved an assumption: `HM7-08` no longer waits on the chart's
problem list, because the laboratory workflow was built and verified without it.
- Medical A checkpoint: `P12-BETA-25-app-20261205-212727` (460 files, `VACUUM INTO` + SHA-256), build
  `d9c1997b4d592c39`, 41 suites / 550 assertions, 16 packaged scenarios green.

## Medical B (v39) — opening stock, priced drugs, the front-desk queue

- **HM7-31 InitialStock** — `stock_opening` records opening quantities per drug and lot with their cost, append-only,
  and only into an empty shelf: any live batch is refused (`409 opening_not_empty`) because opening stock on top of
  live stock would invent quantity. Batches and `stock_item.on_hand` are written in the same transaction.
- **HM7-14 BillableDrugs** — `POST /api/tariffs` (permission `tariff.manage`) puts a drug on the price list by its
  code; a dispense is billed from it exactly once (line carries `price_code`, the tariff price, units × price) and a
  second reconcile adds nothing. No price is invented: the tariff is owner configuration.
- **HM7-19 Checkins** — an arrival per encounter with a daily queue number, transitions waiting → called → in
  consultation → done/left each stamped server-side, a status board, and waiting/consultation minutes derived from the
  stamps. A check-in cannot be deleted and an encounter cannot queue twice.
- **The drug catalogue** gained `POST /api/drugs` because opening stock, prescribing and pricing all need an item, and
  the reference maintains items in `VS_Item`.

Verified: `test/medical-b-test.mjs` (12 assertions) and the packaged `medicalB` scenario — opening 12 units at 200c,
the shelf then refusing a second opening, the drug priced at 450c, a patient checked in as `Q-…`, called, started and
closed with measured waiting time.

## Medical C (v40) — patient materials and the plan workflow, plus four integrity corrections

- **HM7-25 PatientMaterials** — kits (`bill_of_materials`/`bom_line`) issue their components from stock; each material
  row records the lots it drew and their real cost (an uncosted lot is reported, not averaged in as zero), is billed
  once from the drug tariff by naming the material row, and a return restores the same lots and reverses the charge.
- **HM7-27 TreatmentPlanCodesWorkflow** — templates of coded steps with day offsets become due dates on assignment;
  steps are completed or dismissed with the reason kept; the plan closes itself; the code list prints.
- **Corrections from this review:**
  - opening stock could be repeated once the shelf had been dispensed to zero — the guard now refuses any drug that has
    ever been held (batch history or an earlier opening), and an expiry is required per lot;
  - cancelling a prescription now **voids** its pharmacist verification explicitly, so an amendment cannot inherit it;
  - role boundaries are asserted: a registrar cannot write a nursing note, a nurse cannot verify a controlled drug;
  - suite teardown warnings are printed (`WARN teardown: …`) and surfaced by the runner per suite instead of being
    swallowed, and the runner now lists warnings beside the verdict.
- **Defect found while testing:** `deduct` selected lots without their cost, so every dispense batch allocation and every
  issued material carried cost 0. It now reads `unit_cost_cents`, which is what makes material and dispense costing real.
- Re-examined against the reference permission matrix: `Medical_Checkins_Edit/_Delete/_ViewAllMedics`,
  `Medical_PatientMaterials_Edit/_Delete` and `CompanyModule_InitialStock_Edit` exist in the reference and are not
  reproduced here — recorded as **deliberate divergences** (append-only clinical and stock records), not as gaps to fill.

Parity: `PatientMaterials` and `TreatmentPlanCodesWorkflow` moved MISSING → PARTIAL on packaged evidence;
overall **32.8 % (22/67)**, tally MATCHED 5 · PARTIAL 28 · MISSING 31 · ENHANCED 3; backlog 59 = 59.

## ERP C — reference reconciliation (no rebuild)

Banking, Purchasing and Sales were examined against `ERP_BankingModule_*`, `ERP_PurchasesModule_*`,
`ERP_SalesModule_*` and the reference tables; the records were corrected rather than the code. Full reasoning in
`docs/ERP-C-RECONCILIATION.md`.

- Banking, Purchases (module/orders/invoices), Sales, Sales invoices and Sales payments: **PARTIAL**, each with the
  packaged run that exercises it (FIN-01/02, supplierreturn, suppliercredit, GUI-05) and a written remaining difference.
- `PurchasesModule_Payments` and `SalesModule_Copayers` stay **MISSING**: the code exists but no packaged run proves it,
  and claiming them would be the inflation this batch exists to prevent.
- `SalesModule_Receipts`/`_Change` stay **MISSING**: HM7 issues receipts as their own documents with series numbers; a
  payment row is not a receipt.
- **HM7-40 accepted as ENHANCED**: the reference edits and deletes invoices; this system voids, credits with a reason
  and reissues. Same business outcome, original preserved, both ledger entries kept — recorded with `acceptance_basis`.
- **Pharmacist authorisation tightened**: a distinct `pharmacy.verify` permission (physician only) replaces
  `stock.manage` on the verification route, so a manager holding stock rights can no longer release a controlled drug.
  Asserted: admin 403, nurse 403, physician 200.
- Verification convenience: `VH_REVERIFY_ONLY=a,b` re-runs only the stale scenarios (the gate still judges every
  requirement), and the scenario ceiling is 330s after three cold-start timeouts that were environmental, not defects.

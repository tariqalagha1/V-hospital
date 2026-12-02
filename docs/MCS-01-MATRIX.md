# MCS-01 module completion matrix

Every module is judged against the same ten criteria. A module is **COMPLETE** only when every
applicable criterion passes; anything less is stated plainly rather than rounded up. Criteria that do
not apply are marked N/A with the reason.

| # | criterion | what proves it |
|---|---|---|
| A | schema and migrations | numbered migration, constraints, indexes in the database |
| B | backend services and APIs | routes, validation, typed errors |
| C | operational frontend | the workflow is usable by a named role without curl |
| D | business rules | tests for the rule and its refusal |
| E | permissions | role tests showing allow and deny |
| F | cross-module integration | joins/links to other modules, tested |
| G | reports, printing, exports | printable or exportable artefact |
| H | concurrency and transactional integrity | parallel writers, interrupted work, no partial rows |
| I | security and failure recovery | audit trail, failure injection, recovery path |
| J | regression and original parity | suite green, parity row updated |

## Scheduling (schema v13)

| criterion | verdict | evidence |
|---|---|---|
| A | **PASS** | `v13.sql`: 5 tables, partial unique indexes, CHECK constraints, append-only trigger; live DB at v13, integrity ok |
| B | **PASS** | `server/scheduling.mjs`, 10 routes, `HttpError` codes (`slot_taken`, `outside_hours`, `holiday`, `off_grid`, `stale_version`) |
| C | **FAIL** | **no user interface** — appointments are reachable only by API |
| D | **PASS** | 12/12 suite: grid, hours, holidays, clinician conflict, reschedule guard, cancel semantics |
| E | **PASS** | registrar/physician book, lab 403, admin manages resources |
| F | **PARTIAL** | patient and `app_user` links exist; no link from the encounter or chart to an appointment |
| G | **FAIL** | no printed appointment slip or day sheet |
| H | **PASS** | 25 concurrent requests for one slot → 1 booked, 24 refused, 1 row; version-guarded move |
| I | **PARTIAL** | audit events written; no failure-injection test for scheduling yet |
| J | **PASS** | 217/217 existing plus 12/12 new; `Office/Calendar` MISSING → PARTIAL |

**Verdict: PARTIAL.** The rule engine and its interlocks are sound; the module is not usable by a
receptionist until C and G exist.

## Financial (schema v8 + v12)

| criterion | verdict | evidence |
|---|---|---|
| A | **PASS** | invoices, lines, payments, adjustments, credit notes, shifts, price list; money as integer cents |
| B | **PASS** | `server/billing.mjs`, invoice/payment/refund/reversal/credit-note routes, print endpoint |
| C | **FAIL** | the panel exists and renders, but the tariff dropdown, new-invoice form and shift bar **could not be verified in an authenticated browser session** (harness cannot carry the session cookie) |
| D | **PASS** | 18/18 finance suite: over-refund, over-credit, discount cap, rounding, below-paid-amount guard |
| E | **PASS** | billing/admin vs lab/registrar 403s asserted |
| F | **PASS** | invoice lines reference catalogue items; dispense and stock deductions link to billing |
| G | **PARTIAL** | print endpoint and `/api/reports/finance` exist; **no CSV/PDF export** |
| H | **PASS** | concurrent payments, reversals, interrupted transactions; idempotency keys |
| I | **PASS** | append-only corrections, audit events, failure injection in `atomicity-test` |
| J | **PASS** | 15/15 billing + 18/18 finance; parity rows for invoices/payments/receipts |

**Verdict: PARTIAL**, and the reason is narrow: C is unproven rather than known-broken, and G is
missing an export.

## What would move both to COMPLETE

1. A browser session that survives navigation (or a saved vault login) so C can be exercised and
   screenshotted.
2. A calendar day view with booking from the patient chart.
3. Print templates: appointment slip, day sheet, invoice, receipt.
4. CSV export for invoices, payments and the finance report.

Nothing here needs new domain modelling; it is interface and output work on top of tested services.

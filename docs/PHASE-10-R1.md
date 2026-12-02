# Phase 10-R1 — financial lifecycle closed, HM7 mapped, certification tightened

Carried in: schema v11, 211/211, 23/23 integrity, rollback point `P10-02-app-20261128-215100`.
Carried out: **schema v12**, **217/217 across fourteen suites**, finance suite **18/18**,
HM7 schema map produced.

## Gate 1 — financial lifecycle: PASS except the UI

Schema v12 adds: `cashier_shift`, `payment_adjustment` (reversal/refund, append-only),
`credit_note` + `credit_note_sequence`, `price_item`, `patient_insurance`, and the invoice columns
`credited_cents`, `refunded_cents`, `payer_name`, `payer_cover_pct`, `payer_due_cents`,
`patient_due_cents`. Money stays integer cents.

Rules that are enforced by the database, not only by code:
- `ux_payment_idempotency` — one payment per `(invoice, idempotency_key)`; a retry returns the
  original payment instead of taking money again
- `ux_shift_one_open` — a cashier cannot have two drawers open
- append-only triggers on `payment_adjustment` and `credit_note`
- `invoice_credit_within_total` / `invoice_credit_not_below_paid` triggers on credits
- net paid is always re-derived: `sum(payments) − sum(adjustments)`; outstanding is
  `total − credited − net paid`

`test/finance-test.mjs` — **18/18**, including the failure-mode cases the brief names:

| case | result |
|---|---|
| same idempotency key twice | one payment row, second request flagged as a replay |
| **20 simultaneous identical requests** | 20 × 201, **1 payment row**, paid once |
| full reversal | payment preserved, reversal appended, balance restored, status back to `open` |
| two partial refunds | net paid −20.00, `refunded_cents` 20.00 |
| refund beyond the payment | `409 exceeds_payment` with the remaining amount |
| **25 concurrent reversals of a 50.00 payment at 10.00 each** | exactly 5 accepted, 20 refused, net 0 |
| reversal interrupted by injected failure | no adjustment row, `paid_cents` unchanged |
| credit note | numbered `CN-YYYYMMDD-00001`, reduces the balance, cannot exceed the invoice cumulatively |
| credit note edit | blocked by trigger |
| shift open/close | second open refused; expected = float + cash in − cash out; variance recorded |
| closed shift | cannot close twice |
| tariff line | priced from the price list, discount capped at the line |
| insurance | payer/patient split sums exactly to the total on a non-divisible amount |
| finance report | invoices reconcile to the ledger, difference 0 |
| printable invoice | renders number, lines, payments, adjustments, credits, balance |
| roles | nurse 403 on reverse/credit/report; billing cannot set tariffs; admin can |
| audit | `payment.take`, `payment.refund`, `credit_note.issue` all recorded with actor |

**Not done: the billing UI.** Billing and the finance lifecycle are API-only. Prices/tariffs,
reversals, refunds, credit notes and shifts have no screen. This is the one item in this gate that
is genuinely incomplete.

## Gate 2 — HM7 deep discovery: PASS for schema, partial for the rest

`scripts/hm7-schema-map.mjs` (read-only; every statement is a SELECT or a pragma read) emits
`docs/hm7/schema-map.json` and `docs/hm7/SCHEMA-MAP.md`; the existing `scripts/hm7-inventory.mjs`
covers modules, UI tree, forms, reports and permissions. Measured:

| measure | value |
|---|---|
| tables | 243 |
| indexes | 254 |
| **declared foreign keys** | **0** |
| inferred relationships (name match, hypotheses) | 316 |
| tables with a CHECK constraint | **0** |
| triggers / views | 0 / 0 |
| **money-bearing columns stored as float/DECIMAL** | **98** |
| **quantity-bearing columns stored as float** | **45** |

Consequence for VH: the reference product keeps every rule in Dotfuscated application code, which is
why the same defects recur (float money, no acceptance audit, plaintext keys). VH's decision to put
invariants in the database is not stylistic — it is what makes 23 post-run invariants assertable.

Not done: UI/workflow recovery through runtime access, per-table purpose beyond name-prefix module
grouping, and column-level business rules (they are not in the schema to recover).

## Gate 3 — reconstruction master plan: PARTIAL

Separate metrics are defined in `docs/PARITY.md` terms but **not yet frozen**: functional parity
26.9%, and the new dimensions (visual parity, clinical workflow coverage, database/business-rule
coverage, modernization, security readiness) have no measured values yet. Denominator and weighting
are unchanged from P9, so the historical scores remain comparable; no retroactive edits were made.

## Gate 4 — security verification: PARTIAL

Classified honestly:

| item | status |
|---|---|
| TOTP secrets | **encrypted** (AES-256-GCM, tested incl. raw-bytes scan, rotation) |
| Patient database at rest | **not encrypted** — SQLite file is plaintext on disk |
| Patient documents | **not encrypted** at rest (hashed for integrity only) |
| Backups | **not encrypted** |
| Key storage | passphrase via environment; no HSM/KMS |
| Key rotation (secrets) | verified; **rotation of a database-encryption key does not exist** because there is no DB encryption |
| Legacy plaintext removal | TOTP migration script exists; **no scrubbing of WAL/journal history** |
| Tenant isolation | **single-tenant only** — no org/tenant column anywhere |
| HL7/MLLP exposure | bound to loopback in dev; no TLS, no IP allowlist, no auth on the MLLP port |

## Gate 5 — transactional integrity: PASS for rows, partial for files

13/13 injected-failure scenarios (P10) plus the four new financial ones above. Failing at 14 named
points leaves no partial row, no wrong balance and no orphaned blob. Not done: abrupt process kill
during a write (needs `SIGKILL` fixtures), lock-timeout behaviour under `busy_timeout` expiry, and a
staged-write/reconciliation job for document blobs.

## Gate 6 — capacity certification: thresholds defined, re-run pending

Acceptance thresholds are now explicit in `docs/CERTIFICATION.md`. The P10 campaigns are preserved
as `docs/baseline/capacity-*.json` with their verification artifacts. Repeated/sustained/spike runs
with CPU/memory/I/O sampling were **not** performed in this round.

## Gate 7 — PostgreSQL compatibility: assessment only

No PostgreSQL server is installable on this offline host, so **no empirical comparison was run** and
none is claimed. `docs/ADR-001-database.md` defines the abstraction seam (`withTx` plus five driver
functions) and the SQL constructs that must be ported. The P10 capacity numbers are SQLite-only
evidence.

## Gate 8 — accelerated reconstruction: not started

Sequenced behind gate 1's UI, which is the honest blocker: implementing further clinical modules on
top of an API-only finance layer would multiply untested surface.

## Honest gaps

1. **Billing UI does not exist** — gate 1 is API-complete, screen-incomplete.
2. Database/documents/backups are not encrypted at rest.
3. No tenant isolation.
4. Crash-kill and lock-timeout tests are not written.
5. Capacity campaign not repeated with resource sampling.
6. PostgreSQL comparison not empirical.
7. Gates 3 and 8 are documentation/planning only.

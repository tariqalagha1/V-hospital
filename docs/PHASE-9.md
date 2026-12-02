# Phase 9 — billing, and the first real load campaign

Parity **20.9% → 24.6%** (16.5 / 67). Regression **169/169** across ten suites.
Post-load integrity: **18/18 invariants hold**, three times over.

## Part 1 — billing (schema v8)

Money is **integer cents** everywhere; floats lose pennies and "the totals don't add up" is the one
bug a finance department never forgives. Totals are always re-derived from the lines server-side —
a client-supplied `total_cents` is ignored (asserted by the suite).

Three concurrency contracts, all deliberately implemented in SQL rather than in JavaScript:

| Contract | Mechanism |
|---|---|
| No lost line edits | `invoice.version`, every mutation guarded by `where id = ? and version = ?`; 0 rows changed → `409 stale_version` with the current version |
| No duplicate invoice numbers | `invoice_sequence` bumped by one `upsert … returning`, atomic across processes |
| No overpayment | `where paid_cents + ? <= total_cents` inside the payment UPDATE; the insert of the payment row happens only if that UPDATE changed a row |

Payments are append-only (triggers refuse `UPDATE` and `DELETE`). Voiding requires a reason, is
refused once money is taken, and is refused twice. Lines cannot be changed to leave the total below
what has already been paid.

## Part 2 — the load campaign

`scripts/seed-stress.mjs` builds a **synthetic** but realistic dataset (every record marked
`SYN-`, every note carries a SYNTHETIC marker):

| | count |
|---|---|
| patients (bilingual names, ages 8–88, 5 cities) | 406 |
| encounters / notes | 359 / 360 |
| lab orders → specimens → results | 731 / 729 / 728 |
| prescriptions (≈half dispensed) | 301 |
| diagnoses | 358 |
| invoices / lines / payments | 269 / 676 / 136 |

`scripts/stress.mjs` then drives three phases **through three separate server processes sharing one
database file**, so the contention is real SQLite locking, not simulated:

1. **steady** — each worker performs its own job by role (physician: notes, orders, prescriptions,
   diagnoses, full lab flow; nurse: notes, documents, specimen collection; billing: invoices, line
   add/change/delete, payments, voids).
2. **contention** — everyone fights over single rows: 40–80 writers on one line version, payments
   that jointly exceed the balance, 40–80 deleters on one line.
3. **hotrow** — everyone writes to one encounter at once (notes, orders, the same diagnosis, the
   same drug + dispense, invoices).

A `409` is counted as a **correct answer**, not a failure — refusing a stale write or a double
dispense is the behaviour under test. What must stay at zero is `faults` (5xx / network).

### Measured

| run | load | requests | correct 409s | faults | invariants |
|---|---|---|---|---|---|
| `stress-run-8b.json` | 40 workers × 20 ops | 1555 | 276 | **0** | line-update 1/1, payments 10/10, deletes 1/1 |
| `stress-run-8c-80w.json` | 80 workers × 15 ops | 2448 | 509 | **4** | all three |
| `stress-run-8d-80w.json` (after fixes) | 80 workers × 15 ops | 2448 | 550 | **0** | line-update 1/1, payments 10/10, deletes 1/1 |

Latency at 80 workers on this 2-core box: p50 20–70 ms for most operations, p95 up to ~1 s, p99 up
to ~5 s on `document.upload` (2 MB base64 body + file write). Writes are serialised by the
filesystem lock, which is expected for SQLite and is why the queue, not the query, is the cost.

### Invariants asserted after every run (`scripts/verify-stress.mjs`)

integrity_check · foreign_key_check · WAL · totals equal their lines · paid equals its payments ·
no overpayment · line arithmetic · status agrees with money · unique invoice numbers · no orphans ·
one dispense per dispensed prescription · at most one primary diagnosis · no duplicate diagnosis ·
resulted order has a result and a specimen · unique accessions · every invoice/payment/void audited ·
session tokens hashed · no plaintext credential column.

## Bugs the pressure found — and what was broken

1. **Removing a line after a payment corrupted the invoice.** The delete committed, then the total
   recompute hit `check (paid_cents <= total_cents)` and threw — leaving an invoice whose total no
   longer matched its lines, with a 500 and no audit row. Now guarded up front:
   `409 below_paid_amount`, nothing written. *This one was only visible because the audit compared
   the data afterwards; the request itself "failed", which looks like a clean error.*
2. **Duplicate diagnoses under concurrency.** `addDiagnosis` checked then inserted; two processes
   both passed the check. Fixed with `ux_diagnosis_encounter_code` (v9) and a constraint→409 map.
3. **Accession numbers collided.** `ACC-<date>-<random 1000..9999>` has 9,000 values a day; at 80
   collectors it lost 4 specimens to `UNIQUE constraint failed`. Replaced with a per-day sequence
   (v10) seeded from existing rows.
4. **Seeded invoices had no audit rows and a stale numbering sequence**, so the first live invoice
   after seeding collided on `invoice.number`. Both sides fixed: the importer initialises the
   sequence, and `nextNumber` retries past numbers it did not issue.
5. **`seed()` returned before catalogues were inserted** (carried over from C4): only visible on a
   database that already had encounters.

## Reproduce

```
node scripts/seed-stress.mjs --reset --patients 400
PORT=4201 VH_DB=data/stress.db node scripts/serve.mjs &
PORT=4202 VH_DB=data/stress.db node scripts/serve.mjs &
PORT=4203 VH_DB=data/stress.db node scripts/serve.mjs &
node scripts/stress.mjs --bases http://127.0.0.1:4201,http://127.0.0.1:4202,http://127.0.0.1:4203 \
     --workers 80 --ops 15 --creds data/stress-credentials.txt --out docs/baseline/stress.json
node scripts/verify-stress.mjs --db data/stress.db
```

## Still missing, stated plainly

Payment reversal/refund rows, cash-shift reconciliation, price lists/tariffs, tax, insurance
splits and claims, printable invoices/receipts, pharmacy stock decrement, and any encryption of the
SQLite file at rest. `app_user.totp_secret` is stored in plaintext — required to verify TOTP codes,
but it should be encrypted with the vault key; the audit reports it rather than hiding it.

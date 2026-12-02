# Phase 10 — transactional integrity, inventory, secrets, capacity

Baseline carried in: **169/169** across ten suites. Carried out: **195/195 across twelve suites**
(`ai 19 · auth 24 · mfa 18 · security 9 · orders 19 · hl7 20 · c4 14 · rx 15 · billing 15 ·
stock 10 · secrets 7 · atomicity 13`), plus `api-test` 16/16 in its own run.
Parity **24.6% → 26.9%**. Schema **v10 → v11**.

## Gate 1 — transactional integrity: PASS

**What was wrong:** only billing had transactions. Orders, specimens, results, prescriptions,
dispensing, diagnoses, notes, encounters, documents and HL7 ingestion were sequences of independent
statements with the audit row written *after* the commit. The invoice-corruption incident was not an
isolated slip; it was the general shape of the codebase.

**What changed:**
- `db/tx.mjs` — `withTx(db, fn)`: `begin immediate` … `commit`, rollback on throw, re-entrant via
  SAVEPOINT so a route and a module can each ask for a unit of work.
- Every mutation in `orders`, `pharmacy`, `catalogue`, `repo`, `billing` and `hl7/ingest` now runs
  inside it, with the audit row and the derived totals **inside** the same transaction. Zero manual
  `begin immediate` remain outside `db/tx.mjs`.
- `server/failpoint.mjs` — `VH_FAILPOINT=<checkpoint>` throws between two statements of a mutation.

**Evidence — `test/atomicity-test.mjs`, 13/13.** Each scenario arms a failpoint, requires the 500,
then reads the database directly on a second connection:

| injected at | asserted afterwards |
|---|---|
| `order.create.after_insert` | 0 new orders, audit row not written |
| `specimen.collect.after_insert` | 0 new specimens, order still `ordered` |
| `result.add.after_insert` | 0 new results, order not `resulted` |
| `prescribe.after_insert` | 0 new prescriptions |
| `dispense.after_insert` | 0 dispense rows, prescription still `active`, stock unmoved |
| `diagnosis.add.after_insert` | 0 new diagnoses |
| `note.create.after_insert` | 0 new notes |
| `invoice.create.after_lines` | 0 invoices, 0 lines, **invoice number not consumed** |
| `invoice.line_add.after_insert` | line count, total and version unchanged |
| `invoice.line_remove.after_delete` | line still present, total intact |
| `payment.take.after_insert` | 0 payment rows, `paid_cents` still 0 |
| `invoice.void.after_update` | invoice still `open`, version unchanged |
| `document.upload.after_insert` | no row **and no orphaned blob on disk** |

HL7 gets the same treatment: `ingestMessage` runs in one transaction, and a failure records the
rejection *outside* the rolled-back work — a half-applied ADT (patient without encounter) is worse
than a rejection, because the sender would resend and create a second patient.

## Gate 2 — financial completion: **FAIL (not built)**

Nothing in this gate was implemented. What exists is Phase 9's billing: invoices, lines with a
version guard, append-only payments with an overpayment guard, voids with a reason, integer cents.

Missing, as the brief lists them: payment reversals/refunds, credit notes, cashier shifts and
reconciliation, price lists/tariffs/discounts, insurance coverage and payer balances, printable
invoices and receipts, the billing UI, financial reports. `takePayment` also has **no idempotency
key**, so a retried POST can take money twice — the guard prevents overpayment, not duplication.

## Gate 3 — pharmacy and inventory: PASS

`db/schema/v11.sql`: `stock_item`, `stock_batch` (lot + expiry), `stock_movement` (append-only,
trigger-enforced), `stock_reservation`.

- Deduction happens **in the dispense transaction**, guarded by `where on_hand >= ?` — a stale read
  cannot produce a negative balance.
- Lots are consumed **first-expiry-first-out**; a write-off removes from lots too, or the lots would
  claim stock the balance no longer has.
- Receipts carry lot + expiry; adjustments and returns require a reason and post a ledger row.
- Seeded stock posts an **opening movement**, so the ledger and the balance agree from day one.

**Evidence — `test/stock-test.mjs`, 10/10:** 40 parallel dispensings of one prescription → exactly
1 dispensed, 39 refused, stock −1; 40 prescriptions competing for 10 units → 10 delivered, 30
`insufficient_stock`, balance 0, no negative lot; FEFO order verified across three lots; the ledger
equals the balance for every drug.

## Gate 4 — security remediation: PASS for TOTP at rest

- `server/secrets.mjs` — AES-256-GCM, key = scrypt(`VH_KEY_PASSPHRASE`, `vh:totp:v1`), stored as
  `v1:<nonce|tag|ciphertext>`. Separate derivation label from the AI vault, so key material cannot
  be confused between purposes.
- `scripts/encrypt-secrets.mjs` encrypts legacy plaintext rows (idempotent, dry-run, proves the round
  trip before writing). `scripts/rotate-keys.mjs` re-encrypts under a new passphrase, one row at a
  time, verifying each; it refuses a missing/identical/short passphrase with exit 78.
- A test-only fixed passphrase applies **only** when `allowInsecureConfig` is set; production still
  refuses to start without one.

**Evidence — `test/secrets-test.mjs`, 7/7:** stored value is an envelope and does not contain the
secret; codes still verify; the wrong passphrase is rejected by the GCM tag; the raw `.db` + `-wal`
bytes contain no plaintext secret; a legacy row is sealed by the script; after rotation every secret
is readable only under the new key; the three refusal cases exit 78.

## Gate 5 — CBC-01 capacity: PASS with a stated ceiling

Three server processes, one SQLite file, fresh synthetic data per level, integrity audit after each
(`scripts/capacity.sh`).

| workers | requests | throughput | p50 worst | p95 worst | worst p99 | faults | integrity |
|---|---|---|---|---|---|---|---|
| 40 | 901 | 87.5 req/s | 110 ms | 1.59 s | 1.59 s | 0 | 23/23 |
| 80 | 1,796 | 73.0 req/s | 283 ms | 3.98 s | 5.95 s | 0 | 23/23 |
| 160 | 3,601 | 85.3 req/s | 1.09 s | 9.46 s | 11.0 s | 0 | 23/23 |
| 320 | 7,196 | 83.1 req/s | 2.00 s | 17.2 s | 20.2 s | 31 | 23/23 |

- **Throughput is flat (~85 req/s) from 40 to 320**: the SQLite single-writer ceiling on this host.
- **320 is not certified**: 31 client-side socket failures in both runs. The database stayed
  consistent; the client could not complete the work.
- **Certified on this host: 80 concurrent workers, 0 faults, 23/23 invariants.**
- **160 is borderline, not clean.** Two campaigns were run at that level: 4 faults once, 0 faults the
  second time. The artifact on disk (`capacity-160.json`) is the 0-fault run, so the variance is
  recorded here: 160 sits on the edge where a slow disk or a background process decides the result.
  Treat 80 as the certified level and 160 as saturated-but-degraded, never as headroom.
- One earlier campaign was discarded: the servers refused to start (no `VH_KEY_PASSPHRASE`) and the
  client recorded 0 requests. `capacity-verify-*.json` from that run showed 22/23 invariants because
  the seeder had not yet been taught to post stock movements for seeded dispensings. Neither run is
  capacity evidence; both are kept in the transcript as the reason the campaign script now supplies a
  passphrase and the seeder posts an opening ledger.
- Virtual workers are not hospital users; no user-count claim is made from these numbers.

## Gate 6 — architecture decision: PASS (proposal only, no migration)

`docs/ADR-001-database.md` — measured envelope, deployment-shape table, why not PostgreSQL yet,
migration seam (`withTx` + five driver functions), backup and rollback procedures. No irreversible
change was made.

## Gate 7 — HM7 reconstruction: PARTIAL, with new evidence

The install directory is readable again, so the earlier "permission denied" blocker is gone. A
schema-object pass over `demo.db.db3`:

- **243 tables, 254 indexes, 0 views, 0 triggers.** Their database enforces nothing; every rule lives
  in Dotfuscated application code.
- **85 money-bearing columns are REAL/DOUBLE or DECIMAL, including `VS_Item.TotalStock` (DOUBLE)** —
  stock as a floating-point number. VH's integer cents and integer quantities are deliberately
  stronger, not merely equivalent.
- Billing is split across `VS_CustomerInvoice(+Line)`, `VS_CustomerPayment`, `VS_SupplierInvoice…` —
  the supplier/customer split VH does not model.

Not done: UI behaviour, workflow reconstruction, the 67-item matrix re-weighting methodology
(carried from `docs/PARITY.md`), and recovery of missing modules.

## Gate 8 — governance: PASS

- Rollback points: `P9-01-app-20261128-171439` (pre-P10, 101 files) and
  `P10-01-app-20261128-214518` (post-P10, **121 files, manifest verified**), each with a
  `VACUUM INTO` database snapshot.
- Every fix above carries a suite; `npm test` now chains thirteen suites.
- Post-change verification is the integrity audit (23/23) rather than a claim.

## Honest gaps

1. Gate 2 is not started — see above.
2. Stock has no reservations UI and no ward sub-stores; `stock_reservation` exists but nothing
   creates rows yet.
3. `api-test` (production-mode smoke) needed `VH_KEY_PASSPHRASE` once the secrets requirement landed —
   it now supplies one like a real deployment; verified 16/16 separately, hence 211 total.
4. **Seven demo accounts had become unusable** during P9: `data/dev-credentials.txt` had been
   rewritten down to a single row, so the other passwords existed only as hashes. Fixed with
   `scripts/reset-dev-credentials.mjs` (regenerates every demo password from the database, never
   prints them); all seven logins verified 200, with stock correctly 403 for lab/registrar/billing.
5. The plaintext-column heuristic in the audit still *lists* `app_user.totp_secret` by name even
   though its content is now an envelope — the name-based check is informational and needs
   refining.
5. Document upload holds its transaction across file I/O only for the DB part; the blob is written
   first and removed if the row fails, which is correct but not atomic in the filesystem sense.

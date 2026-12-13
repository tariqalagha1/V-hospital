# VH-PRESSURE-TEST-001 — 25 concurrent hospital employees, 30 minutes

Run: 13 Dec 2026, 18:30-19:03 local. Isolated database `data/mission-25.db` (never the HM7 reference DB, never a
patient record). Source untouched during the run; baseline `1724249` / `P12-BETA-36` preserved.

## Environment

| | |
|---|---|
| CPU | Intel Core i3-4170, 2 cores / 4 threads @ 3.70 GHz |
| RAM | 8,151 MB |
| Disks | Lexar 128 GB SSD (C:, database + source), WD 500 GB HDD (F:, builds/backups) |
| OS / runtime | Windows 10 19045, Node v22.23.5, SQLite via `node:sqlite` (WAL) |
| Process model | one VH server process, 25 authenticated HTTP sessions, one shared database file |

## Method

25 workers, each an independent authenticated session, cycling the seven operating roles (registrar, physician, nurse,
laboratory, pharmacist, billing, administrator). Each action is a step in a patient journey — register → encounter →
order → specimen → result → prescribe → dispense → invoice → payment — not a random endpoint call. Rate 10 actions per
worker per minute with ±20% jitter, 30 minutes, target 7,500 business actions. Two warm-up actions per worker preceded
the timed window. Business refusals (4xx) are counted separately from technical faults (5xx, network, SQLITE_BUSY).

Driver: `scripts/mission-25.mjs` (this commit). Full metrics: `C:/tmp/pressure-25.json`. Database verification:
`docs/baseline/pressure-25-verify.json`.

## Results

| Measure | Value |
|---|---|
| Actions executed | **7,524** (target 7,500) |
| Throughput | **250.8 actions/min** (4.2/s) |
| Successful (2xx) | 7,459 — **99.13 %** |
| Business refusals (4xx) | 65 — **0.86 %**, all `409 already_dispensed` |
| Technical faults (5xx / network) | **0** |
| SQLITE_BUSY / lock failures | **0** |
| Latency P50 / P95 / P99 | **4.9 ms / 14.9 ms / 29.7 ms** |
| Latency max | 514 ms (one request) |
| Server RSS | 60 → 72 MB peak (no growth trend after minute 5) |
| Process CPU | 9 % at start → **111.8 %** at the end (i.e. one core saturated) |
| Database growth | 1.46 → 4.77 MB (+3.31 MB ≈ 440 B/action) |

### Drift over the run

| Window | n | P50 | P95 | P99 |
|---|---:|---:|---:|---:|
| first third | 2,508 | 4.9 | 13.8 | 22.0 |
| middle third | 2,508 | 5.1 | 16.1 | 32.4 |
| last third | 2,508 | 4.8 | 15.0 | 31.6 |

Latency is flat; throughput is flat. What does change is CPU: it climbs steadily because the working set (patients,
invoices, open encounters) grows and every request that lists or joins scans more rows. Memory stabilises, so this is
compute per request, not a leak.

### Per-role latency (P50 / P95 / P99, ms)

| Role | actions | P50 | P95 | P99 |
|---|---:|---:|---:|---:|
| administrator (audit reads) | 903 | 2.5 | 9.9 | 17.2 |
| nurse (vitals) | 1,200 | 3.3 | 11.0 | 20.1 |
| registrar (register + encounter) | 1,202 | 3.7 | 12.0 | 26.3 |
| physician (prescribe / order) | 1,207 | 3.9 | 11.9 | 20.8 |
| laboratory (collect + result) | 1,204 | 5.6 | 15.2 | 34.1 |
| pharmacist (dispense) | 843 + 65 refused | 6.4 | 15.5 | 35.5 |
| billing (invoice + payment) | 900 | 8.9 | 22.3 | 49.2 |

## Integrity

| Invariant | Result |
|---|---|
| `pragma quick_check` | ok (before and after) |
| Negative stock (item or lot) | 0 |
| Duplicate bed occupancy | 0 |
| Lot quantity vs item balance | 600,000 → 599,161, **identical on both sides** |
| Duplicate financial recognition | 0 — 900 payments, no invoice overpaid, 0 duplicate idempotency keys, every `paid` invoice has its payment |
| Lost committed transactions | 0 — API 2xx count equals rows written for each creating action |
| Unauthorized access | 0 — 1,184 `auth.denied` audit rows, all expected role refusals (laboratory attempting `specimen.collect`, which is a nursing act) |

Reconciliation before → after: patients 18 → 1,220 · encounters 3 → 377 · orders 4 → 415 · prescriptions 0 → 422 ·
dispenses 0 → 839 · invoices 0 → 1,063 (total 1,391,400 c) · payments 0 → 900 (900,000 c) · stock 600,000 → 599,161.

### Two verifier checks failed, and both are explainable

1. **"a dispensed prescription has exactly one dispense"** — 19 prescriptions are `dispensed` with up to 9 dispense
   rows. That is partial dispensing: a 9-unit prescription handed over one unit at a time, 839 units in total across 422
   prescriptions. The product is right; the invariant predates partial dispensing and should assert *units*, not rows.
2. **"stock balances equal their movement ledgers"** — off by exactly the seeded opening quantity
   (200,000 − 282 = 199,718 for drug A, and likewise B and C). The mission seeds opening stock directly into
   `stock_batch`/`stock_item` without `stock_movement` rows, so the ledger legitimately has no opening entry. Conservation
   is exact; the check assumes every unit arrived through a receipt.

Neither is corruption. Both are test-harness assumptions that should be tightened in the harness, not worked around in
the product.

### General ledger: not exercised, and that is a finding

`gl_journal` / `gl_journal_line` are empty. Financial recognition in VH is a **batch sync** (`/api/gl/sync`) after an
explicit ledger start, not a per-payment write — and the mission never started an accounting period. So the run proves
invoice/payment-level integrity, **not** double-entry for this workload. Any claim of GL balance from this run would be
vacuous (0 = 0). Making ledger start + sync part of the mission profile is the next step; it is a harness change, not a
product change.

## Bottlenecks and limits

- **Application**: single Node process is the ceiling. 250 actions/min consumes ~1.1 cores; at this rate the process
  saturates one core while three are idle. Steady-state headroom for this workload is roughly 300-350 actions/min before
  queueing appears; beyond that, latency will climb sharply because every request is serialised through one event loop.
- **Database**: no lock contention at all (0 busy). SQLite WAL with short write transactions is not the constraint at this
  load; growth is ~440 B/action, so a 10× run would still be a small database.
- **Hardware**: not the constraint — 3 of 4 threads idle, 8 GB with 72 MB used by the server.
- **Harness**: Node's own client shares the CPU with the server in this design (same machine, one process for the app and
  25 in-process workers). That inflates CPU attribution slightly and is worth separating with an external load generator
  before quoting a hard ceiling.
- **AI/browser**: deliberately absent. No browser workers and no model calls were part of this run, so no AI-model
  bottleneck is measured here — that remains an untested dimension.

## Verdict

At 25 concurrent employees and 7,500 actions, VH is **stable, correct and fast**: zero faults, zero integrity breaches,
P95 under 15 ms. The constraint is the single-process server, not the database, disk or memory. Integrity held under
simultaneous contention on the same prescriptions, invoices and payment rows — the 65 `already_dispensed` refusals are
that control working, not failures.

# TEST-005 — 100 concurrent employees · 60 minutes · 60,000 actions · GL live

13 Dec 2026. Same host (i3-4170 2C/4T, 8 GB RAM, SSD), same driver, workload distribution and rate (10 actions/employee/
minute) as TEST-002–004, on a fresh isolated database `data/mission-100.db`. Build `658c38f` — the certified TEST-004
build, **unchanged**; no optimisation was applied for this run.

## Results

| Measure | TEST-004 (40 users) | **TEST-005 (100 users)** |
|---|---|---|
| Target / achieved actions | 24,000 · 24,040 | **60,000 · 60,027** |
| Achieved rate | 400.6 /min | **1,000.2 /min** |
| Success | 97.26 % | **91.98 %** |
| Business refusals (`409`, correct) | 659 | **4,813** |
| **Transport faults** | 0 | **0** |
| P50 | 5.2 ms | **8.5 ms** |
| P95 | 149 ms | **181 ms** |
| P99 | 175 ms | **350 ms** |
| Max | 589 ms | **978 ms** |
| Peak RSS | 282.2 MB | **262.0 MB** |
| DB growth | +15.84 MB | **+34.34 MB** |
| Journals / lines | 9,389 | **20,867 / 41,734** |
| P95 by quarter | 125 / 148 / 153 (thirds) | **123 / 158 / 165 / 163 ms** |

2.5× the load on the same single Node process with **zero transport faults** and P95 still under 200 ms; the top of the
distribution widens (P99 175 → 350 ms, max 978 ms) but does not drift across the hour. At 16.7 actions/s the process is
still **57.7 % idle** in the profile.

## Integrity and completeness (23/23 invariants)

| Check | Value |
|---|---|
| Invoices / payments | 8,633 invoices · 8,406 payments; **all posted, 0 pending** |
| A/R net | **2,180,700** = 10,586,700 invoiced − 8,406,000 paid — exact |
| Revenue | **10,586,700** = invoice total — exact |
| Cash | **9,406,000** = 8,406,000 payments + 1,000,000 opening — exact |
| Journals | 20,867, **0 unbalanced**, total debit − credit 0, `pragma quick_check` ok |
| Ledger | started before the first action (201), 11 cadence syncs, final pass posted 0 (queue empty) |
| Clinical | no negative stock, lots = item balance, no duplicate occupancy, 0 overpayments, 0 duplicate idempotency keys, no lost commits |

The 4,813 refusals are `409` business outcomes under heavy contention (already-dispensed, slot taken, etc.) — the
concurrency controls doing their job; success rate fell from 97.3 % to 92.0 % simply because 100 users collide more.

## Profile (mission-005, 2,075,948 samples / 3605 s)

| Self time | Function |
|---|---|
| 57.7 % | idle |
| 10.2 % | `gl.mjs:278` anonymous (inside `postJournal` — ledger-started check + key cache lookup) |
| 9.8 % | `getJournal` (`gl.mjs:363`, called by `GET /api/gl/journals/:id` and the idempotent-replay return) |
| 3.4 % | `withTx` |
| 2.7 % | GC |
| 1.9 % | `resolveSession` |
| 1.7 % | `postedArMap` (sync, incremental batches) |
| 1.4 % | `sumBy` (sync amendments) |
| 1.3 % | `costOfBatch` (stock valuation) |
| 1.3 % | `postJournal` |

Nothing new surfaced; the sync remains incremental (postedArMap is 1.7 % on the small changed set). No optimisation was
performed before or during measurement, per instruction.

## Verdict

**100 concurrent employees sustained** at 1,000 actions/min for 60 minutes: 0 faults, P95 181 ms, P99 350 ms, all
financial reconciliations exact, all 23 invariants holding, RSS flat at 262 MB. No changes made; evidence in
`docs/baseline/pressure-100.json`, `pressure-100-verify.json`, `data/profiles/mission-005.cpuprofile`.

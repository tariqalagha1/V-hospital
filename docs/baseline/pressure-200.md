# TEST-006 — 200 concurrent employees · 60 minutes · GL live (capacity ceiling probe)

13 Dec 2026. Same host (i3-4170 2C/4T, 8 GB RAM, SSD), same build **`658c38f`** (unchanged; only the test harness gained a
`--ramp` option, commit `8b7c329`), same workload distribution, fresh isolated database `data/mission-200.db`.

**Ramp:** workers arrived evenly over the first 60 s (`--ramp 60`); each then kept its own full 60-minute deadline, so the
run lasted **61.0 min** and offered **2,000 actions/min** steady-state (target 120,000).

## Results

| Measure | TEST-005 (100) | **TEST-006 (200)** |
|---|---|---|
| Offered / achieved actions | 60,027 | **118,300** over 61.0 min · 1,938 /min achieved |
| Succeeded (business) | 55,214 | **95,755** (80.9 % of offered) |
| Correct `409` business refusals | 4,813 | **11,814** |
| **Transport faults (technical)** | 0 | **10,731 (9.07 %)** |
| P50 (all responses) | 8.5 ms | 2,830 ms |
| P95 (all responses) | 181 ms | **7,692 ms** |
| P99 | 350 ms | 10,012 ms |
| Max | 978 ms | 21,323 ms |
| Peak RSS | 262 MB | **351.5 MB** |
| DB growth | +34.3 MB | **+56.9 MB** |
| Journals / lines | 20,867 | **33,044 / 66,088** |

Latency by quarter, successful requests only (P50 / P95 / P99):

| Quarter | P50 | P95 | P99 |
|---|---:|---:|---:|
| 1 (ramping) | 15 ms | 324 ms | 549 ms |
| 2 | 51 ms | 527 ms | 765 ms |
| 3 | 130 ms | 883 ms | 1,524 ms |
| 4 | 92 ms | 740 ms | 1,242 ms |

Every one of the 10,731 technical failures is a `fetch failed` on the client (status 0, P50 4,230 ms spent waiting before the
connection died); there are **no `5xx` responses**. The server never returned an error — it could not keep up with 200
concurrent sockets opening/closing and the client's connection attempts failed. Business refusals (11,814 `409`) are counted
separately and are correct behaviour under contention.

## Integrity and completeness (23/23 invariants)

| Check | Value |
|---|---|
| Invoices / payments | 15,132 invoices · all posted, 0 pending; payments 0 pending |
| A/R net | **3,495,800** = 17,582,800 − 14,087,000 — exact |
| Revenue | **17,582,800** = invoice total — exact |
| Cash | **15,087,000** = 14,087,000 + 1,000,000 opening — exact |
| Journals | 33,044, 0 unbalanced, total debit − credit 0, `quick_check` ok |
| Ledger | started before first action (201), 12 syncs, final posted 0 |
| Clinical | no negative stock, no duplicate beds, no overpayments, no lost commits |

All 23 stress invariants held, and `verify-stress` wrote `docs/baseline/pressure-200-verify.json` (23/23). Integrity and
resource safety were not compromised at any check, so the run was allowed to complete.

## Profile (mission-006, 1,862,340 samples / 3,681 s)

| Self time | Function |
|---|---|
| 19.8 % | `gl.mjs:278` anonymous — inside `postJournal` |
| 18.9 % | `getJournal` (`gl.mjs:363` — journal reads for `GET`/replay) |
| 8.8 % | `postedArMap` (sync, per changed invoice) |
| 6.8 % | `withTx` |
| 5.4 % | **idle** (was 57.7 % at 100 users) |
| 5.4 % | `resolveSession` |
| 5.1 % | GC |

The process is now CPU-bound: idle fell from 57.7 % to 5.4 %. The single Node process saturates between the 100-user point
(1,000/min, headroom) and the 200-user point (2,000/min offered). No optimisation performed, per instruction.

## Verdict

- **Integrity: PASS** at double the certified load (23/23, all reconciliations exact, DB healthy).
- **Capacity: the 100-user/1,000-per-minute level is the last fully clean point.** At 200 users the application does not
  lose data or corrupt, but 9.07 % of requests fail at the transport layer and P95 rises to 7.7 s. This is a CPU ceiling of
  the single process, not a correctness failure.
- **Not certified at 200 users**; evidence retained in `docs/baseline/pressure-200.json`, `pressure-200-verify.json`,
  `data/profiles/mission-006.cpuprofile`.

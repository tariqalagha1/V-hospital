# TEST-004 — incremental ledger sync, 40 employees · 60 minutes · GL live (certification run)

13 Dec 2026, isolated database `data/mission-40d.db`, same host (i3-4170 2C/4T, 8 GB, SSD), same driver and rate as
TEST-002/003. Build `d428154`, **53/53 suites · 638/638 assertions** green before the run.

## What changed since TEST-003 (profile-driven, no migration)

The TEST-003 profile showed the ledger had moved off `postedFor`/seeding and onto three costs, all inside posting:

| TEST-003 profile hotspot | Fix |
|---|---|
| `gl_journal WHERE event_key = ?` — 17.1 % (full journal scan per post, no index) | in-process event-key Set, loaded once per database, updated on insert |
| `gl_account WHERE code = ?` per line — 8.4 % | account cache per database, invalidated by `createAccount` |
| `getJournal()` re-reading each posted journal — 17.6 % | the result is built from the rows just written; one pk read for `posted_at` |
| whole-book rescan every 5 minutes (`pages()` over invoices/payments/credit notes + full A/R aggregate) | **incremental watermarks** in the existing `gl_setting` table: invoices by `(updated_at, id)`, payments and credit notes by id; opening-covered pass now joins `gl_opening_document` only |

No schema change: watermarks live in `gl_setting` (`sync:cursor:<source>`), so no migration was needed. Idempotency and
D1's bounded budget are unchanged; `test/gl-sync-test.mjs` 7/7 and `gl-test` 28/28 still pass, including restart safety
and the D3 populated-history case.

## Results

| Measure | TEST-002 | TEST-003 | **TEST-004** | target |
|---|---|---|---|---|
| Actions / rate | 24,062 · 400.5 | 24,053 · 400.7 | **24,040 · 400.6** | 24,000 |
| Success | 96.03 % | 96.81 % | **97.26 %** | — |
| Business refusals (`409`) | 646 | 666 | **659** | — |
| **Transport faults** | 305 | 101 | **0** | 0 ✓ |
| **P50** | 89.5 ms | 35.2 ms | **5.2 ms** | — |
| **P95** | 4,821 ms | 2,452 ms | **149 ms** | < 500 ms ✓ |
| **P99** | 6,259 ms | 5,918 ms | **175 ms** | — |
| Max | 8,619 ms | 9,987 ms | **589 ms** | — |
| Peak RSS | 330.6 MB | 291.8 MB | **282.2 MB** | — |
| DB growth | +12.28 MB | +15.80 MB | **+15.84 MB** | — |
| P95 by third | 922 / 1,952 / 4,854 | 360 / 759 / 1,904 | **125 / 148 / 153 ms** | flat |

The latency staircase is gone: last-third P95 is 153 ms against 4,854 ms in TEST-002. Peak RSS fell to 282 MB. The
TEST-004 profile is now **85.7 % idle** — the sync no longer competes for the event loop (highest single function 3.5 %).

## Accounting completeness and integrity (23/23 invariants)

| Check | Value |
|---|---|
| Invoices / payments | 3,221 invoices · 2,983 payments, all posted (0 pending) |
| A/R net | **1,778,100** = 4,778,100 invoiced − 3,000,000 paid — exact |
| Revenue | **4,778,100** = invoice total — exact |
| Cash | **4,000,000** = 3,000,000 payments + 1,000,000 opening — exact |
| Journals | 9,389, **0 unbalanced**, every document posted once (max delta chain intact, idempotent) |
| Ledger | started before first action (201), 11 cadence syncs, final pass posted 2 stragglers, queue empty |
| Integrity | no negative stock · lots = item balance · no duplicate occupancy · 0 overpayments · 0 duplicate idempotency keys · no lost commits |

## Residuals and honest notes

- 659 business refusals are all `409 already_dispensed` — correct control.
- `gl.mjs:278` (3.5 %) and `getJournal` (3.4 %) remain the top functions, but from ad-hoc journal reads/postings by
  clinical actions, not the sync job. No further optimisation was attempted; it is not needed for the target.
- Watermark safety: sync advances the cursor only after each document is processed, and a failed post leaves the cursor
  behind (retry is idempotent via `event_key`), verified by the restart/idempotency tests. Concurrent inserts carry a
  later `(updated_at, id)` and are picked up by the next pass; the final sync pass posting 2 documents is that path
  working.

## Certification

- **40-user workload: CERTIFIED at 400.6 actions/min** — zero transport failures, P95 149 ms (< 500 ms), P99 175 ms,
  flat across the hour.
- D2 from TEST-003 is now fully resolved; D1/D3 correctness unchanged.
- No architecture change, no migration, no new functionality.

# VH-PRESSURE-TEST-002 — 40 employees, 60 minutes, ledger live

Run 13 Dec 2026, 19:56–20:57. Isolated synthetic database `data/mission-40.db`. Source unchanged during the run.

Same host as TEST-001: Intel i3-4170 (2C/4T, 3.7 GHz), 8,151 MB RAM, Lexar 128 GB SSD, Windows 10 19045, Node 22.23.5, one
VH process, WAL SQLite.

## Headline

| Measure | TEST-001 (25 users) | **TEST-002 (40 users)** |
|---|---|---|
| Actions | 7,524 | **24,062** (target 24,000) |
| Throughput | 250.8/min | **400.5/min** |
| Successful | 99.13 % | **96.03 %** |
| Business refusals | 65 | **646** (all `409 already_dispensed`) |
| **Transport faults** | 0 | **305 `fetch failed` (1.27 %)** |
| P50 / P95 / P99 | 4.9 / 14.9 / 29.7 ms | **89.5 / 4,821 / 6,259 ms** |
| Peak RSS | 72 MB | **330.6 MB** |
| DB growth | +3.31 MB | **+12.28 MB** (7.6 MB final) |

Latency by third of the run — this is the actual finding:

| Window | n | P50 | P95 | P99 |
|---|---:|---:|---:|---:|
| first third | 6,666 | 7.9 ms | 922 ms | 1,795 ms |
| middle third | 6,666 | 61.8 ms | 1,952 ms | 2,762 ms |
| last third | 6,666 | 185.6 ms | **4,854 ms** | 5,930 ms |

Throughput stayed on target while latency collapsed: the workload completed, but queueing grew monotonically. 40
employees at 10 actions/min (6.7 actions/s) is **beyond** the single-process ceiling on this hardware; TEST-001 at 4.2
actions/s was inside it.

## Integrity — 23/23 invariants

`docs/baseline/pressure-40-verify.json`: SQLite `integrity_check`/`quick_check` ok, foreign keys clean, no negative
stock, no duplicate bed occupancy, lots never exceed the item balance, every dispense has a movement, every invoice and
payment mutation audited, no plaintext secrets, sessions hashed, and the two corrected invariants now pass at 24k actions:

- **dispensed units** — 2,923 dispense rows handing over 2,923 units, every dispensed prescription at its full quantity;
- **stock = ledger + opening lots** — 600,000 → 597,077 on both the item and lot sides, reconciled through receipt
  movements (the mission now loads opening stock as a real receipt).

Financial: 3,226 invoices (4,827,600 c), 2,983 payments (2,983,000 c), 0 overpaid invoices, 0 duplicate idempotency keys.

## General ledger — live, balanced, and one real defect

Ledger activated mid-run (the harness `--gl` start call was refused with `nothing_to_open` because it supplied no opening
balances; it was started over HTTP at minute ~13 and the 5-minute sync cadence then ran unattended).

| Ledger fact | Value |
|---|---|
| Journals | 3,396 (1 opening, 1,391 invoice, 1,018 amendment, 500 payment, 486 stock) |
| Lines | 6,792 |
| Debits = Credits | **157,499,860 = 157,499,860** |
| Unbalanced journals | **0** |
| Duplicate document recognition (same document posted whole twice) | 0 — amendments are deltas, each balanced |

**D1 — GL sync cannot page, so recognition silently stalls.** `server/gl-sync.mjs` enumerates each source with
`select * from invoice order by id limit ?` (limit 500) and has no cursor. Once the book exceeds the limit, everything
above the first 500 documents is never examined again. Observed: A/R recognised 1,869,400 c against 4,827,600 c of
invoices, and a drain loop of 60 sync passes posted **0** further documents — the sync reports success while work remains.
This is not a load artefact; it is reproducible on any book larger than the limit. Root cause: enumeration without
pagination, and no "documents pending" count to make the shortfall visible.

**D2 — `postedFor()` is the hottest function in the whole process.** CPU profile (3,610 s, 1,984,612 samples):
`postedFor` 29.4 % self time, `seedMap` (account mapping) 14.7 %, `getJournal` 6.5 %, journal insertion 6.3 %,
GC 5.1 %. The sync job, not the clinical endpoints, dominates CPU; it queries journals per document per account with no
`(source_kind, source_id)` index. Its 5-minute cadence on a growing book explains the latency staircase and the transport
faults: when a sync pass blocks the event loop, in-flight HTTP requests stall for seconds and the client sees
`fetch failed`.

## Fault classification

| Class | Count | Judgement |
|---|---|---|
| Business refusals (`409 already_dispensed`) | 646 | Correct concurrency control — two pharmacists, one prescription |
| Transport (`fetch failed`) | 305 | **Product-side** event-loop starvation, correlated with sync passes; not a business refusal |
| 5xx | 0 | — |
| SQLITE_BUSY | 0 | Database never contended |

CPU percentage recorded by the harness (27,410 %) is an artefact of timer starvation during those same stalls; the
profile and RSS are the reliable figures.


## D3 (recorded during the repair, separately) — activating the ledger on a populated book double-counts pre-start payments

Observed on the TEST-002 database after the pagination repair: net A/R **2,455,400** against invoices **4,827,600** and
payments **2,983,000**, an excess of **610,800**. Cause: `startLedger` records each pre-existing invoice's opening
baseline as *total − paid + refunded − credited* (a net figure), while the invoice pass posts the **gross** total because
posted A/R starts at zero. Invoices paid before activation are therefore recognised at full value and the payment that
already reduced them is never posted (payments before the cutoff are filtered out). Nothing is lost or duplicated at the
journal level — every journal balances, and total debits equal total credits — but the A/R and revenue balances are
overstated by exactly the pre-activation payments.

This is distinct from D1: D1 made documents beyond 500 unreachable; D3 mis-measures the documents that are reachable when
the ledger is started against a book that already has money in it. It does not affect TEST-003, where the ledger is
activated on an empty book before the first invoice exists.

Repair direction (authorised, applied after TEST-003): store the **gross** document total as the opening baseline, skip
normal posting for documents the opening covers, and let the amendment pass post only changes in the gross total, with
payments/refunds/credits recognised solely as post-cutoff events.

## Verdict

- **Capacity**: 25 employees / 250 actions-per-minute is sustainable with P95 under 15 ms. **40 employees / 400 per
  minute is not**: it completes, but at 4.8 s P95 with 1.3 % transport failures — past the single-process ceiling, and
  with the GL sync competing for the same event loop.
- **Integrity**: held at every level — zero corruption, zero duplicate recognition at document level, zero negative
  stock, zero duplicate occupancy, no lost commits (2xx == rows written).
- **Defects found**: D1 (sync cannot page → permanent under-recognition) and D2 (unindexed `postedFor` + per-5-minute full
  scan stealing the loop). Both are small, local fixes; neither requires architecture change. They are reported, not
  fixed, in this mission because the brief was measurement with no architecture change.

Evidence: `docs/baseline/pressure-40.json`, `pressure-40-verify.json`, profile `data/profiles/mission-002.cpuprofile`,
driver `scripts/mission-25.mjs` (`--gl`), drain probe `scripts/mission-gl-drain.mjs`.

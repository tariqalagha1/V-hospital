# VH-PRESSURE-003 — GL repair, correctness proof, and the same 40-user load repeated

13 Dec 2026. Repairs applied to product code (authorised for D1/D2/D3 only), regression run, then the identical TEST-002
workload on a fresh isolated database with the ledger active from the first action.

## 1. Repairs

**D1 — pagination (`server/gl-sync.mjs`).** Each document table is now walked with an id cursor in pages of 500 instead of
`order by id limit 500` from zero. The per-call `budget` bounds **postings**, not reachability: a pass that exhausts its
budget stops and returns `more: true`, and the next pass continues because the state that matters (what is already
posted) has moved. Proof on the TEST-002 book: the drain went from **0 documents posted** to **5,209**, and all 3,226
invoices carry a journal.

**D2 — hot path (`server/gl.mjs`, `server/gl-sync.mjs`, v51).**
Mapping seeding now happens once per database instead of 39 `insert or ignore` per lookup; mapping rows are cached and the
cache is invalidated by `setMapping`. Per-document `postedFor()` lookups were replaced by one A/R aggregate per pass and
one payment-count map; amendment passes prefetch paid/refunded/credited sums instead of four queries per invoice. New
indexes: `ix_gl_journal_source(source_kind, source_id)`, `ix_gl_journal_line_journal(journal_id, account_code)`.

**D3 — historical activation (`server/gl.mjs`, `server/gl-sync.mjs`).** The opening baseline for an invoice is now its
**gross** total, documents the opening covers are skipped by the normal posting pass, and amendments compare gross to
gross; payments, refunds and credits are recognised only as their own post-cutoff events. This removes the observed
610,800 c overstatement without reposting or ignoring history.

## 2. Correctness proof

New suite `test/gl-sync-test.mjs` (registered as **gl sync**, 7/7):

| Check | Result |
|---|---|
| 1,200 invoices (past the old 500 ceiling) fully recognised | A/R 1,200,000 c = book |
| Second sync | 0 postings, journal count unchanged |
| Fresh process on the same file (restart safety) | 0 postings, A/R unchanged |
| Historical amendment | exactly one delta of 500 c, once |
| Bounded passes (budget 200) | 4 passes reach all 700 documents, A/R 140,000 c = book |
| Journals balance | 2,200,500 c each side |
| **D3 — populated history, one invoice prepaid** | A/R = 3,000 − 1,000 = 2,000 c; later amendment +250 c once |

Full regression after the repairs: **53/53 suites · 638/638 assertions** green (`general ledger` 28/28 unchanged).

End-state reconciliation on the TEST-003 database (`docs/baseline/pressure-40b-verify.json`, 23/23 invariants):

| Account | Ledger | Book | Match |
|---|---|---|---|
| A/R (1100) net | 1,817,300 c | 4,800,300 invoiced − 2,983,000 paid | **exact** |
| Revenue (4000) net | 4,800,300 c | invoice total | **exact** |
| Cash (1010+1020) net | 3,983,000 c | 2,983,000 payments + 1,000,000 opening | **exact** |
| Journals | 9,344 (18,688 lines) | 0 unbalanced | **exact** |
| Documents posted | 3,214 of 3,214 invoices; every payment | 0 pending | **complete** |

## 3. Same workload, repaired build

| Measure | TEST-002 (before) | **TEST-003 (after)** | Change |
|---|---|---|---|
| Actions / rate | 24,062 · 400.5/min | 24,053 · **400.7/min** | same load |
| Success | 96.03 % | **96.81 %** | +0.78 pp |
| Business refusals | 646 | 666 | correct `409`s |
| **Transport faults** | 305 | **101** | **−67 %** |
| P50 | 89.5 ms | **35.2 ms** | **−61 %** |
| P95 | 4,821 ms | **2,452 ms** | **−49 %** |
| P99 | 6,259 ms | 5,918 ms | −5 % |
| Peak RSS | 330.6 MB | **291.8 MB** | −12 % |
| DB growth | +12.28 MB | +15.80 MB | more journals recognised |
| Ledger at start | started mid-run | **started before the first action (201)** | — |

Latency drift by third of the run:

| Window | TEST-002 P95 | **TEST-003 P95** |
|---|---:|---:|
| first third | 922 ms | **360 ms** |
| middle third | 1,952 ms | **759 ms** |
| last third | 4,854 ms | **1,904 ms** |

The slope remains (a growing book costs more per scan) but it is roughly half as steep and starts from a much lower
floor. The 5-minute sync passes no longer dominate the event loop: the previous profile put `postedFor` at 29.4 % and
seeding at 14.7 % of all CPU; both are now single aggregate queries and one-time seeding.

## 4. What is still true

- 101 transport faults remain (0.42 %). They still bunch at sync passes; the sync is cheaper but not free, and a single
  Node process is still the ceiling at 6.7 actions/s on this i3.
- 666 refusals are `409 already_dispensed` — concurrency control working.
- CPU percentage recorded by the harness during stalls is unreliable (timer starvation); the profile and RSS are the
  trustworthy figures. No new profile of TEST-003 was interpreted here beyond confirming the sync is no longer hot, and
  that claim rests on the timing change plus query removal, not on a fresh symbol-level profile.
- Business refusals rose slightly (646 → 666) because the faster build completed slightly more contention.

## 5. Certification

- **D1: closed.** Every eligible document is reachable and recognised; proven past 500, across bounded passes, and after
  restart.
- **D2: fixed and measured.** Probe cost removed (aggregate + index + cached mappings); P95 halved, faults down two
  thirds, RSS down 12 %.
- **D3: fixed with regression protection.** Historical activation recognises the outstanding balance once; amendments
  post gross deltas only.
- **Integrity:** unchanged and verified — 23/23 invariants, zero negative stock, zero duplicate occupancy, zero
  duplicate idempotency keys, zero unbalanced journals, A/R and revenue exactly equal to the subledger.

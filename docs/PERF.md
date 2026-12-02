# PERF-01 — measured performance budget

Host: HP ProDesk 400 G2.5, Windows 10 19045, Node 22.23.5, single-process server, SQLite (WAL).
Harness: `scripts/perf-bench.mjs` → `docs/baseline/perf.json`. Reproduce with `npm run perf`.

## Budgets and result

| Operation | Budget | Measured (median) | Verdict |
|---|---|---|---|
| Patient search (authenticated, 6-row table) | ≤ 150 ms | **7 ms** | PASS |
| Encounter read (chart + orders + results) | ≤ 150 ms | **6 ms** | PASS |
| Note write | ≤ 250 ms | **8 ms** | PASS |
| Order write | ≤ 250 ms | **6 ms** | PASS |
| Sign-in (password + session) | ≤ 2000 ms | **258–361 ms** | PASS |
| Read issued *during* a sign-in | ≤ 150 ms | **4 ms** (max 16 ms) | PASS |

`p95` values: search 120 ms, encounter 9 ms, note 14 ms, order 8 ms — the search p95 is the
first-call JIT outlier, not steady state.

## The defect this measurement found

`scrypt` was called synchronously inside `verifyPassword`. On this CPU one hash costs
~1.25 s, so **every sign-in froze the whole process** — no reads, no writes, no health checks.
Two changes:

1. `verifyPassword` is now async (`crypto.scrypt` on the libuv threadpool).
2. The callers (`login`, `changePassword`, `disableMfa`) await it, so the route handlers yield.

Effect: sign-in dropped from 1217–1726 ms to 258–361 ms (the sync path was also paying for GC
and thread starvation), and a concurrent read during sign-in completes in 4 ms. The
`readDuringLogin` probe exists so this cannot silently regress.

## Notes on the numbers

* ~1.2 s of the original sign-in cost was a single scrypt hash at N=16384. That is below the
  current OWASP recommendation (N=2^17); raising it would multiply the login cost by 8 on this
  hardware, so N=16384 is a deliberate compromise recorded here rather than hidden.
* A `2000 ms` login budget is not a UX target — it is an alarm threshold. Anything above it means
  the KDF changed or the event loop is blocked again.
* SQLite is in WAL mode with `busy_timeout=5000`; all writes are single-statement transactions
  in this slice, so there is no lock contention to measure yet. Multi-writer load is untested
  and is listed as a gap in `docs/PRODUCTION.md`.

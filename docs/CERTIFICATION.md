# CBC-01 capacity certification — explicit thresholds

A fault count of zero is necessary, not sufficient. A level is **certified** only when every
threshold below is met in a campaign that also passes the post-run integrity audit (23/23).

## Thresholds

| dimension | single-site certified | degraded (usable, not certified) | unacceptable |
|---|---|---|---|
| server faults (5xx / socket) | 0 | 0 | ≥ 1 |
| client-side request failures | 0 | ≤ 0.1 % | > 0.1 % |
| p50, worst operation | ≤ 300 ms | ≤ 1,000 ms | > 1,000 ms |
| p95, worst operation | ≤ 2,000 ms | ≤ 6,000 ms | > 6,000 ms |
| p99, worst operation | ≤ 3,000 ms | ≤ 10,000 ms | > 10,000 ms |
| post-run integrity | 23/23 | 23/23 | < 23/23 |
| correct 409 rate | any (refusals are correct behaviour) | — | — |
| sustained window | 10 min at the level | — | — |
| recovery after kill -9 | resumes, integrity 23/23 | — | corruption |

Write latency budgets are per operation on the development host (2-core HP ProDesk 400 G2.5). A
different host invalidates the absolute numbers but not the method.

## What the P10 campaigns measured

| workers | faults | p50 worst | p95 worst | p99 worst | integrity | verdict |
|---|---|---|---|---|---|---|
| 40 | 0 | 110 ms | 1.59 s | 1.59 s | 23/23 | **certified** |
| 80 | 0 | 283 ms | 3.98 s | 5.95 s | 23/23 | **degraded** (p95 over the 2 s budget) |
| 160 | 0 / 4 | 1.09 s | 9.46 s | 11.0 s | 23/23 | **degraded, borderline** |
| 320 | 31 | 2.00 s | 17.2 s | 20.2 s | 23/23 | **not certified** |

The P10 report said "certified: 80 workers". Under these thresholds that claim is **wrong**: 80
workers produced a 3.98 s p95, which is outside the certified band. The corrected statement is:

- **40 concurrent workers is the certified level on this host.**
- 80 and 160 are degraded: usable, every invariant intact, but a clinician waits seconds.
- 320 is not certified: the client could not complete 31 requests.

## Not yet done

- repeated campaigns (variance is currently inferred from two runs at 160)
- sustained 10-minute load
- spike load (0 → N in seconds) and recovery
- CPU, memory, disk I/O, SQLite lock duration, busy retries, queue depth sampling
- process-kill recovery drill

Until those exist, the certified level is provisional and labelled as such.

## Virtual workers are not staff

A worker issues requests back-to-back. A person thinks between actions. Converting request rates to
simultaneous staff requires a workload model (actions per role per hour, think time, shift mix) that
has **not** been built, so no staff number is stated anywhere in these documents.

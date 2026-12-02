# ADR-001 — SQLite or PostgreSQL for VH

**Status:** proposed (owner approval required before any migration)
**Date:** 2026-11-28
**Evidence:** `docs/baseline/capacity-{40,80,160,320}.json`, `capacity-verify-*.json`

## Context

VH runs on `node:sqlite` with WAL, one writer at a time, several server processes sharing one file.
The question is not "which database is better" but "which deployment shapes can this design carry,
and at what point does it stop being true".

Measured on the development host — **HP ProDesk 400 G2.5, 2 cores, Win10 19045, SATA SSD** — three
server processes, one database file, synthetic data (400 patients, ~1,000 orders, ~300 invoices),
mixed clinical + pharmacy + financial + document workload:

| concurrent workers | requests | throughput | p50 (worst op) | p95 (worst op) | worst p99 | faults | integrity |
|---|---|---|---|---|---|---|---|
| 40 | 901 | 87.5 req/s | 110 ms | 1.59 s | 1.59 s | 0 | 23/23 |
| 80 | 1,796 | 73.0 req/s | 283 ms | 3.98 s | 5.95 s | 0 | 23/23 |
| 160 | 3,601 | 85.3 req/s | 1.09 s | 9.46 s | 11.0 s | 0 | 23/23 |
| 320 | 7,196 | 83.1 req/s | 2.00 s | 17.2 s | 20.2 s | 31 | 23/23 |

Two facts matter more than the table:

1. **Throughput is flat from 40 to 320 workers (~83–87 req/s).** That is the single-writer ceiling of
   SQLite on this host, not a bug in VH. More workers buy queueing, not work.
2. **Latency is what breaks.** p95 goes 1.6 s → 4.0 s → 9.5 s → 17.2 s. At 320 the *client* starts
   failing to complete requests (31 socket-level failures in both runs of that level). The database
   stayed consistent at every level — 23/23 invariants, including the stock ledger and the
   below-paid guard — but a clinician at 320 concurrent workers waits 20 seconds for a result.

`nurse.specimen.collect` and `nurse.document.upload` are consistently the slowest operations: the
first does a sequence allocation plus two writes plus a lot allocation; the second writes a file and
a hash for up to 2 MB of base64.

## Decision

**Stay on SQLite for single-site deployments up to the measured envelope; move to PostgreSQL before
multi-branch or high-throughput integration.**

Concretely:

| deployment shape | database | basis |
|---|---|---|
| Standalone clinic / single ED, ≤ 60 concurrent staff | SQLite, one process per CPU core | 40-worker run: 0 faults, p95 ≤ 1.6 s |
| Single hospital, ≤ 120 concurrent staff, one site | SQLite, 3 processes, `busy_timeout` 5 s | 80-worker run: 0 faults, p95 ≤ 4 s |
| Multi-branch, or > 150 concurrent staff, or HL7/fax burst ingestion | **PostgreSQL** | 160-worker p95 9.5 s; 320 workers exceeds this host outright |
| Anything with a second writer site | PostgreSQL | SQLite has no network protocol; a shared file over SMB is corruption Roulette |

**Certified capacity on this host: 80 concurrent virtual workers** (0 faults, all invariants). 160 is
"sustained but degraded" (latency beyond what a clinician should wait). 320 is **not certified** —
the client could not complete 31 requests.

**Virtual workers ≠ hospital users.** Each worker issues a request as fast as the server answers; a
person thinks for seconds between actions. A rough conversion for a 5 s think time at 80 req/s is
on the order of 400 interactive users — but that number is a model, not a measurement, and it must
never be quoted as a certification.

## Why not PostgreSQL now

- **Deployment is a file copy.** VH's zero-dependency contract exists because the target machines
  are offline Windows boxes; a Postgres service means an installer, a service account, a backup
  agent and a DBA.
- **The measured envelope covers the reference product's market**: HM7 is sold to single-site
  clinics and small hospitals that run it on one Windows PC.
- **Correctness was not the limiter.** Every invariant held at 320 workers; the limiter is latency.

## Migration strategy (when triggered)

1. Extract a schema generator that emits PostgreSQL DDL from `db/schema/v*.sql` — the SQL is already
   conservative (no SQLite-specific types beyond `integer primary key`).
2. Replace `db/lib.mjs` open/migrate with a driver abstraction of five functions: `prep`, `tx`,
   `migrate`, `backup`, `restore`. Every module already goes through `withTx`, which is the seam.
3. Port the guards that live in SQL deliberately:
   `where paid_cents + ? <= total_cents`, `where on_hand >= ?`, `version` compare-and-set, the
   `invoice_sequence`/`accession_sequence` upserts (→ `insert … on conflict … returning`), and the
   append-only triggers (→ rules or `revoke update/delete`).
4. Dual-write is **not** proposed: two sources of truth for money is how reconciliation projects
   are born. Cut over in a maintenance window with a freeze.
5. Backups: `pg_dump -Fc` nightly + WAL archiving; VH's `scripts/backup.mjs` becomes a wrapper.

## Backup strategy (today)

`scripts/backup.mjs` takes a `VACUUM INTO` snapshot (consistent while the server runs) plus an
application-tree manifest with SHA-256 hashes. Restores are proven by `pragma integrity_check` and
row counts recorded in `docs/baseline/restore-verification-*.json`.

## Rollback procedure

1. Stop the servers.
2. Restore `data/vh.db` from the last `VACUUM INTO` snapshot (never copy a live file).
3. Run `node scripts/verify-stress.mjs --db data/vh.db` — 23/23 means the restore is coherent.
4. Restart; `/api/ready` must report the expected migration number.

A migration is only sanctioned by the owner, with a snapshot taken immediately before, and a
verified restore performed afterwards on a copy.

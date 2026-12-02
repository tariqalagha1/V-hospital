# Backup and recovery register

A backup is certified only when a restore has been performed from it and the restored database
passes `pragma integrity_check` with matching row counts. A successful copy is not a backup.

## Rule learned the hard way

**Never copy a live SQLite file.** The database runs in WAL mode; `vh.db` on its own can be a
4,096-byte header while every page sits in `vh.db-wal`. The P11-00 checkpoint was first taken that
way and would have restored an empty hospital. Use `VACUUM INTO` (as `scripts/backup.mjs` does) or
the online backup API.

## Register

| id | created | contents | db snapshot | manifest | restore drill |
|---|---|---|---|---|---|
| P8-01 | 2026-11-28 14:41 | 81 files | `P8-01-db.db` | verified | integrity ok, migration 7, counts match (`restore-verification-p8.json`) |
| P9-01 | 2026-11-28 17:14 | 101 files | `P9-01-db.db` | verified | integrity ok |
| P10-01 | 2026-11-28 21:45 | 121 files | `P10-01-db.db` | verified | integrity ok |
| P10-02 | 2026-11-28 21:51 | 122 files | `P10-02-db.db` | verified | integrity ok |
| P10R1-01 | 2026-11-28 22:45 | 130 files | `P10R1-01-db.db` | verified | integrity ok |
| P11-00 | 2026-11-28 22:55 | 131 files | `data/vh.db` (VACUUM INTO) | verified after re-take | **drill performed**: 495,616 bytes, integrity ok, 7 patients / 1 invoice / 1 payment match live |

Location: `C:\Users\tariq\Documents\VH-backups\<id>-app-<timestamp>\` with `MANIFEST.sha256`
(which excludes itself) and the database snapshot alongside.

## Procedure

1. `node scripts/backup.mjs` for the application tree and a `VACUUM INTO` snapshot.
2. Regenerate the manifest **excluding** `MANIFEST*` (it cannot hash itself), then `sha256sum -c`.
3. Perform a drill: copy the snapshot to a scratch path, open it read-only, run
   `pragma integrity_check`, compare counts for patient/encounter/invoice/payment/stock against the
   live database, and record the numbers in this register.
4. Only then label the checkpoint as a rollback point.

## Gaps

- Backups are **not encrypted**; the snapshot contains patient-identifiable fields.
- No off-host copy and no retention policy.
- The recovery-time objective is unmeasured: a drill has been timed only informally.
- Restores of patient documents (the `data/documents` tree) are covered by the file manifest but the
  blobs themselves are not stored in the snapshot structure.

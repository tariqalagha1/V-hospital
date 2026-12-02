# Phase 7 — C4 parity recovery: catalogues and documents

Parity **17.2% → 18.7%** (12.5 / 67): Diagnoses `PARTIAL → MATCHED`, PatientDocuments
`MISSING → PARTIAL`, Laboratory re-described with catalogue-backed ranges.

## What was built

| Piece | Where | Notes |
|---|---|---|
| Diagnoses catalogue | `db/schema/v6.sql`, `db/seed.mjs` | `diagnosis_catalogue`, 20 hand-authored ICD-10 entries |
| Test catalogue | same | `test_catalogue`, 14 tests with unit, reference low/high, specimen, kind, turnaround |
| Document store | `server/catalogue.mjs` | metadata in SQLite, bytes content-addressed on disk (SHA-256 filename) |
| Routes | `server/index.mjs` | `/api/diagnoses`, `/api/tests`, `POST /api/encounters/:id/diagnoses`, `/api/patients/:id/documents`, `GET|DELETE /api/documents/:id` |
| Catalogue-backed ordering | `server/index.mjs` | `POST /api/encounters/:id/orders` accepts `catalogueCode` and fills code/label/kind |
| UI | `web/app.js`, `web/styles.css` | diagnosis picker with live search, documents card with upload/list/download |
| Suite | `test/parity-c4.mjs` | **14/14** |

### Why the catalogues are small, and why that is stated

The reference product ships a ~10 MB ICD-10 compilation and 169 lab tests. Those are its
licensed data and are **not** copied. VH ships the *mechanism* (searchable catalogues, codes
resolve to labels, ranges flow into results) plus a starter set, and the parity matrix records
the content gap explicitly rather than hiding it behind a MATCHED row.

### Documents

* content-addressed: the stored name is `<sha256>.<ext>`, so a directory listing leaks nothing
  and the same bytes are stored once
* MIME allowlist (PDF, JPEG, PNG, text), 2 MB cap, duplicate detection per patient
* read is audited (`document.read`) and re-verified against the recorded hash — a tampered file
  on disk fails loudly (`integrity_failure`) instead of being served
* soft delete only; a trigger refuses `DELETE`

### Verified (14/14)

Catalogue search by code, label and chapter; a physician records `R07.9` and the label comes from
the catalogue; unknown code → 400; duplicate on one encounter → 409; setting a new primary clears
the old; nurse and registrar → 403; order by catalogue code alone resolves label and kind;
document upload is content-addressed and audited; download is byte-identical and audited;
duplicate upload → 409; unsupported MIME → 415; oversize → 413; nurse may upload, registrar may
only read; soft delete keeps the row and the download then 404s.

## Bugs found while building it

1. **Catalogue seeding was unreachable on an existing database.** `seed()` returns early when
   encounters already exist, and I had added the catalogue block *after* that return — so a live
   install would never receive the reference data. Moved the idempotent reference-data inserts
   above the guard. (Prompts had the same latent flaw; fixed with it.)
2. **The diagnosis autocomplete silently did nothing.** My `el()` helper binds `on*` props as
   event listeners, so the handler received the `Event`, not its value: `value.trim()` threw and
   the datalist stayed empty. Now reads `ev.target.value`.
3. **The HTTP body cap spoke before the document cap.** A 3 MB upload hit `body_too_large`
   instead of the meaningful `document_too_large`; the document route's body limit was raised so
   the domain rule reports first.
4. A duplicate row in the parity matrix (I replaced a row with two and forgot the original) —
   caught by a duplicate-name check, removing it changed 18.4% → 18.7%.

## Regression

Suite is now eight files; see `docs/baseline/regression-baseline.txt` for the recorded run.

## Next

**C5 — remaining modules**, in the order that raises clinical value per unit of work:
pharmacy (prescription → dispense, drug catalogue + interaction check), then billing
(invoice → claim), then inpatient (ward/bed/admission), then a report renderer for the
86-template surface.

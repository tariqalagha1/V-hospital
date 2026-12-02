# Phase 11-R1 — HM7 discovery at table level, and the first missing module

Continues the VH-P11 master mission. Storage recovery, repository work and the ER mission are not
part of this document; VH is the active project and nothing here touches another project.

## 1. What the 243 tables actually contain

The P10 schema map classified **133 of 243 tables as "other"**, which is not a classification. A
name-evidence classifier (`tools/hm7_inventory.py`) now assigns **240 of 243** tables to 19
functional domains, using the live VH database for coverage.

| domain | HM7 tables | VH tables | ratio | status |
|---|---|---|---|---|
| Clinical records | 46 | 5 | 0.11 | THIN |
| Procurement & banking | 28 | 0 | 0.00 | **MISSING** |
| Documents & content | 13 | 1 | 0.08 | THIN |
| Billing & finance | 13 | 7 | 0.54 | PARTIAL |
| Pharmacy | 12 | 6 | 0.50 | PARTIAL |
| HR & access control | 12 | 4 | 0.33 | PARTIAL |
| Insurance & claims | 11 | 1 | 0.09 | THIN |
| Optical retail | 11 | 0 | 0.00 | **MISSING** |
| Orders, lab & imaging | 11 | 5 | 0.45 | PARTIAL |
| Inventory & procurement | 11 | 3 | 0.27 | PARTIAL |
| Tasks & events | 11 | 0 | 0.00 | **MISSING** |
| Forms & templates | 10 | 0 | 0.00 | **MISSING** |
| Patient & registration | 16 | 2 | 0.13 | THIN |
| Scheduling & resources | 7 | 1 | 0.14 | THIN |
| Communication | 5 | 0 | 0.00 | **MISSING** |
| AI | 4 | 4 | 1.00 | COVERED |
| System & configuration | 18 | 4 | 0.22 | THIN |
| Reporting & audit | 1 | 1 | 1.00 | COVERED |
| unclassified | 3 | 0 | — | UNCLASSIFIED |

**Ratio is VH tables ÷ HM7 tables, not functional parity.** One VH table can carry several HM7
tables, and many HM7 tables are link or child rows. The number is a sizing signal, nothing more.

### Discovery that changes the plan

HM7 is not only a hospital PM system. The table names show three business lines that the parity
matrix has been under-counting:

* **Optical retail** — `ContactLens*`, `SpectacleLens*`, `HardContactPrescription`,
  `SoftContactPrescription`, `RetailSale(Line)`, `SpecialOffer*` (11 tables).
* **Procurement and banking** — `Supplier*`, `PurchaseOrder*`, `Transfer*`, `CompanyBank*`,
  `BankAccount`, `ExchangeRate`, `PriceList*`, `CostCentre` (28 tables).
* **Forms and messaging** — `FormTemplate*`, `Questionnaire`, `ReportTemplate`, `MedicalChannel*`,
  `MedicalMessage*`, `WebSync*` (15 tables).

Any claim of "100% parity" that ignores these is false. They are now visible in
`docs/hm7/MODULE-INVENTORY.md` and `docs/hm7/module-inventory.json`.

## 2. First module built from that inventory: scheduling

`schema v13` + `server/scheduling.mjs` + 10 routes + 3 permissions, chosen because HM7 ships
`Calendar`, `WorkHour`, `Room`, `Resource`, `Bed`, `PublicHoliday` and VH had only `location`.

Concurrency is enforced by the schema, not by a read-then-check:

```sql
create unique index ux_appointment_resource_slot on appointment(resource_id, starts_at)
  where status = 'booked';
create unique index ux_appointment_clinician_slot on appointment(clinician_id, starts_at)
  where status = 'booked' and clinician_id is not null;
```

`appointment_event` is append-only and trigger-protected against update and delete.

### Test evidence — `test/scheduling-test.mjs`, 12/12

| assertion | result |
|---|---|
| resource created, duplicate name refused 409 `name_taken` | PASS |
| 3 opening hours → 6 half-hour slots derived | PASS |
| holiday closes the day and refuses booking 409 `holiday` | PASS |
| off-grid 400 `off_grid`, outside hours 409 `outside_hours` | PASS |
| slot booked once, second attempt 409 `slot_taken` | PASS |
| same clinician in two rooms at once → 409 | PASS |
| **25 simultaneous requests for one slot → 1 booked, 24 refused, 1 row** | PASS |
| reschedule frees the old slot, version 1 → 2, 2 history rows | PASS |
| reschedule onto a taken slot → 409 and the row is untouched | PASS |
| cancel frees the slot, second cancel 409, 3 history rows | PASS |
| history update and delete refused by trigger | PASS |
| lab role 403 on booking, admin can list the day | PASS |

Two defects were found and fixed while writing it: `listAppointments` selected a non-existent
`p.full_name` (the patient table uses `given_name`/`family_name`), and the first version of the test
took the clinician id from the credentials object rather than the database, so the clinician-conflict
assertion was vacuous until corrected.

## 3. Parity

| | before | after |
|---|---|---|
| weighted | 18.00 / 67 | **18.50 / 67** |
| percent | 26.87 % | **27.61 %** |
| counts | MATCHED 5, PARTIAL 20, MISSING 39, ENHANCED 3 | MATCHED 5, **PARTIAL 21**, MISSING 38, ENHANCED 3 |

`Office/Calendar` moved MISSING → PARTIAL. Methodology unchanged: same 67 surfaces, same weights.
The gap text records what is still absent: no calendar UI, no recurrence, no reminders, no
drag-and-drop, fixed 30-minute slots.

## 4. Next, in the order the inventory implies

1. Appointment UI (calendar day view, book/reschedule from the chart) — closes the PARTIAL gap.
2. Insurance claims (11 tables, 1 VH table) — clinical financial risk.
3. Forms engine (10 tables, none) — HM7 forms drive intake and consent.
4. Procurement and banking (28 tables, none) — ERP line, largest single gap.
5. Communication and messaging (5 tables, none).

Storage: check `free` before each checkpoint; VH checkpoints are code-only (14 MB) and do not move
the needle the way the ER checkpoints did.

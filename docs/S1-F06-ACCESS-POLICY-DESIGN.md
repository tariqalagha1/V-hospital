# S1-08 — F-06 patient access-scope model (DESIGN — awaiting owner approval)

**Status:** design only. No code, schema or route change until the owner replies `APPROVED — implement F-06`.
**Owner requirement (H3):** before implementing patient-level authorization, produce the access-policy design covering department, care-team and encounter relationships, administrative access, and break-glass (reason, time limit, supervisor alert, audit); include the endpoint map and every clinical workflow affected.
**Control mapping:** F-06 / SEC-05 (authorization enforcement & object-level checks). Existing route-level RBAC (`requirePermission`) stays; F-06 adds an object-level patient/encounter scope check after the permission check.

## 1. Policy model

### 1.1 Entities

| Entity | Purpose | Key fields |
|---|---|---|
| `department` | Organisational unit owning clinical work (e.g., ED, Ward 3, OPD-A, Laboratory, Pharmacy, Radiology) | `id`, `code`, `name`, `kind` (`emergency\|ward\|clinic\|laboratory\|pharmacy\|radiology\|administration`), `active` |
| `user_department` | Staff assignment to one or more departments (replaces nothing; complements `staff_profile` role) | `user_id`, `department_id`, `role_in_department` (`attending\|resident\|nurse\|clerk\|technician\|manager`), `active` |
| `care_team_member` | Explicit per-patient or per-encounter care relationship | `patient_id`, `encounter_id` (nullable = longitudinal), `user_id`, `relationship` (`attending\|consulting\|primary_nurse\|pharmacist\|care_coordinator`), `started_at`, `ended_at` |
| `patient_access_grant` | Break-glass or explicit delegated access with expiry | `id`, `patient_id` (nullable for encounter), `encounter_id`, `user_id`, `granted_by`, `reason`, `scope` (`read\|read_write`), `starts_at`, `expires_at`, `revoked_at`, `supervisor_alerted_at`, `source` (`break_glass\|supervisor_delegation`) |

Relationships:
- **Encounter relationship:** an encounter carries `patient_id`, `location_id` (existing) and after this change `department_id` (derived from location or set explicitly), `attending_user_id` (new), `created_by` (existing `encounter.created_by` or equivalent). The encounter creator and attending are automatically care-team members for that encounter's active period.
- **Care team:** explicit rows grant access to the patient while the encounter is open (or longitudinal for chronic care); ending an admission/transfer closes the encounter relationship.
- **Department scope:** a user assigned to a department may access patients with an encounter currently in that department — read and the write actions their role already permits — while the encounter is open. Cross-department access requires an explicit care-team row or break-glass.
- **Registration/administration scope:** registrar/front-desk roles may create and view patient demographics and appointment/encounter index data needed for registration (name, MRN, DOB, contact, insurance eligibility) without a clinical care relationship; they do not gain access to notes, results, prescriptions, documents or clinical timeline. The existing permissions (`patient.create`, `patient.search`, `patient.read`) are split in implementation into `patient.demographics.read` vs clinical `patient.read` (or a purpose flag on the scope check) so registration remains workable.
- **Laboratory/pharmacy/billing scope:** these roles act on work items routed to them (order→specimen→result; prescription→dispense; invoice/payment). Access is granted through the work item's own relationship (order's encounter, prescription's encounter, invoice's encounter) checked by the same helper, not by unrestricted patient search. Existing search/list behaviour is preserved for worklists but chart/document reads require the relationship.
- **Administrative access:** a hospital/system administrator does **not** silently gain clinical read access. Administrative operations (user/role management, audit review, configuration, billing ops) use their own permissions. Any administrator who needs to open a patient record must either be a care-team member, assigned to the owning department, or take break-glass with reason and audit; a designated privacy officer may be granted `audit.read` and audit export without chart content.

### 1.2 Access decision (single helper)

```
assertPatientAccess(db, actor, patientId, { encounterId?, purpose: 'clinical'|'demographics'|'worklist'|'billing'|'admin' })
```
Evaluation order (deny by default):
1. Route permission already passed (`requirePermission`); `must_change_password` handled.
2. `actor` is active and not disabled.
3. If an active `patient_access_grant` exists for this patient (or encounter) and actor — allow within its `scope`; every use writes `patient.access.breakglass_used`.
4. Purpose `demographics` (registrar/front-desk permission set) — allow minimal demographic fields only.
5. Care-team row (active, matching patient/encounter) — allow `clinical` / role-permitted writes.
6. Department assignment matches encounter's open department — allow `clinical` (read; writes as role permits within department policy).
7. Worklist purpose: the actor owns the work item (order assigned to lab, prescription in pharmacy queue, invoice in billing queue) — allow that item and its patient context.
8. Otherwise `403 not_authorised_for_patient` (audited; no existence leak beyond the authorised route shape).

Lists and searches filter by the same predicate (SQL join), not post-filter only in JavaScript: a search returns only patients the actor can access for the stated purpose. Counts and report datasets use the same scoping view/CTE.

### 1.3 Break-glass

- **Permission:** `patient.breakglass` granted to clinical roles (physician, nurse, maybe lab/pharmacist for their workflow) — explicitly not admin by default; a supervisor/privacy officer can be granted it separately.
- **Request:** patient id + encounter id (if any) + mandatory free-text `reason` (minimum length; no default text) + requested scope (`read` default; `read_write` requires supervisor approval or is restricted).
- **Time limit:** configurable `VH_BREAKGLASS_MINUTES` (default 60); `expires_at = now + limit`; not extendable; a new request after expiry requires a new reason and is separately audited. Active grant list and auto-expiry checked on every access.
- **Supervisor alert:** on grant, the server writes a high-priority alert row (system notification to the department supervisor/privacy officer; delivered by the S4 notification channel; until then visible in an admin/audit list) AND an `audit_event` with actor, patient, reason, scope, expiry. Alert threshold: any break-glass outside the user's department or after hours always alerts; in-department break-glass still audited and shown on the supervisor dashboard.
- **Audit:** `patient.breakglass.grant`, `patient.breakglass.denied` (invalid reason/expired), `patient.breakglass.used` (per access), `patient.breakglass.expired`, `patient.breakglass.revoked`. Audit rows written in the same transaction as the access where possible; read access is logged before returning data.
- **Kill switch / emergency:** if a supervisor revokes a grant (`revoked_at`), subsequent requests deny immediately.

## 2. Endpoint map (routes that read or write patient-identifiable data)

| Route group (examples) | Current permission | Scope check after F-06 | Purpose |
|---|---|---|---|
| `GET /api/patients` (search) | patient.search | filtered to accessible patients | clinical / worklist / demographics |
| `GET /api/patients/:id`, `GET /api/patients/:id/chart`, `/problems`, `/documents` | patient.read | assertPatientAccess(patientId, clinical or demographics) | clinical |
| `POST /api/patients`, patient update/override | patient.create / patient.override | registration purpose; no existing patient needed | demographics |
| `GET/POST /api/encounters`, `/api/encounters/:id/*` (notes, diagnoses, orders, prescriptions, invoice, consultation, materials, treatment-plan, summary, documents) | role perms (note.create, order.create, prescribe, …) | assert on encounter→patient + encounter department/care team | clinical; writes require care team/department + role |
| `GET/POST /api/orders/:id/*` (collect, results, cancel, studies) | specimen/result/order perms | worklist or encounter relationship | clinical/worklist |
| `GET/POST /api/prescriptions/*`, `/dispense`, `/return`, `/verify`, `/pending` | prescribe/dispense/pharmacy.verify | encounter relationship for prescriber; worklist for pharmacy queue | clinical/worklist |
| `GET /api/lab/*`, `/api/orders` worklist | specimen.process/result.enter | work-item relationship (order encounter) | worklist |
| `GET/POST /api/admissions`, `/api/wards/*` | admit.* | encounter/ward department relationship | clinical |
| `GET/POST /api/appointments`, `/api/resources`, `/api/patients/:id/appointments` | appointment.* | demographics/registration purpose for scheduling; clinical relationship for detail | demographics |
| `GET /api/documents/:id`, `POST /api/patients/:id/documents`, DELETE document | patient.read / document.upload/delete | patient relationship (documents fetched **by ID** must resolve patient_id and enforce the same scope — explicit owner requirement) | clinical |
| `GET/POST /api/invoices`, `/payments`, `/credit-notes`, `/balance`, `/api/payments/*`, `/api/finance/*` | invoice/payment/refund perms | billing worklist relationship via invoice→patient/encounter; billing staff see financial data needed for their invoices, not full clinical chart | billing |
| `GET/POST /api/insurance/*`, `/api/claims/*` | claim.* | billing/insurance relationship via invoice/patient | billing |
| `GET /api/audit` | audit.read | admin/privacy role; returns audit rows; patient filters restricted | admin |
| `GET /api/reports/*` run/export | report.read / template read_roles | dataset predicates scoped by patient access view; a report over a patient dataset excludes inaccessible patients and records the scope in `report_run` | reporting |
| `GET /api/patients/:id/biometrics` / identify | biometric.* | identity lookup returns candidates only; patient view needs access check | clinical |
| `POST /api/ai/*` / encounter summary | ai.suggest | encounter relationship | clinical |

Non-patient routes (auth, users, tariffs, company/GL without patient identifiers) are unchanged.

## 3. Clinical workflows affected

1. **Registration / front desk:** create patient, search, book appointment, start encounter, print forms — must work without a care relationship for demographics; opening the clinical chart requires encounter creation/relationship.
2. **Triage and consultation:** nurse/physician opens the encounter they created or are assigned to; any clinician in the owning department can pick up an unassigned ED patient; after transfer to a ward, ED access ends unless care-team or break-glass.
3. **Orders → specimen → result:** laboratory sees ordered work items routed to lab; result visible to the ordering encounter's care team and department; critical result alert is addressed to the ordering team.
4. **Prescribing / dispensing / returns:** prescriber has encounter relationship; pharmacy sees pending prescription work items and dispenses/dispenses return without chart-wide access; pharmacist verification remains permission-based.
5. **Admission / transfer / discharge:** ward department relationship while admitted; transfer closes source department access and opens target department; discharge closes access except longitudinal care-team rows.
6. **Billing / payments / refunds / credit notes / deposits:** billing operates from invoices/worklist; patient demographics/documents access restricted unless purpose billing or relationship; no chart access.
7. **Documents and imaging:** upload/download/list by patient or document id uses the same patient relationship; a document fetched by id cannot bypass scope (explicit check on resolved patient).
8. **Reports and exports:** dataset queries filtered through the access predicate; aggregate reports without patient identifiers unaffected; CSV export records actor and scope.
9. **Nursing tasks / vitals / handover:** department/ward relationship; handover transfers care-team memberships on shift change (manual or via roster integration later).
10. **Communications:** thread membership already restricts messages; adding a patient context requires the same access check.
11. **EMR timeline/chart summary:** only accessible encounters/notes/results/prescriptions appear; break-glass extends view for its window and is visibly marked.
12. **AI summary/suggestions:** AI may only summarise encounters the requester can access; accepted output inherits the encounter's scope.

## 4. Data migration & compatibility plan (for implementation after approval)

- New tables in one migration (tentatively v53): `department`, `user_department`, `care_team_member`, `patient_access_grant`; backfill one `department` per existing `location` and assign active users to a default department based on `staff_profile`/role; create encounter creator/attending rows from existing `encounter.created_by`/`appointment`/`admission` data where present.
- Add `encounter.department_id` (backfilled from `location.department_id` or default); add `attending_user_id` if not already present.
- Enforcement rollout: implement helper + apply to routes; seed and test fixtures auto-enrol users/departments/care teams; existing suites updated only where the workflow legitimately crosses scope, with cross-patient denial tests added (IDOR matrix). No weakening of permission checks.
- Owner decision requested on default behaviour for a single-department hospital (e.g., all clinical staff in one department see all open encounters) vs strict care-team-only; design supports both by configuration `VH_ACCESS_SCOPE_STRICT` (default strict once backfill complete).
- Performance: scope predicate joins on indexed `encounter(patient_id)`, `care_team_member(patient_id,user_id)`, `user_department(user_id,department_id)`, `patient_access_grant(patient_id,user_id,expires_at)`; list/search queries filtered in SQL; index review in migration.

## 5. Explicit owner decisions needed before implementation

1. **Default scope for single-department hospitals:** department-wide access to open encounters vs care-team-only (proposed: department-wide read for the owning department, writes as role permits; care-team adds cross-department).
2. **Registrar/front-desk clinical visibility:** demographics + appointment/encounter index only (proposed) vs broader read.
3. **Billing/insurance chart access:** worklist/financial context only (proposed) vs full chart.
4. **Administrative access:** no silent chart access; break-glass required (proposed) — or named privacy-officer role with audited read.
5. **Break-glass limits:** default 60 minutes, read-only unless supervisor approves write, supervisor alert channel/recipient list.
6. **Care-team maintenance:** who assigns attending/primary nurse (auto on encounter create/admit, editable by physician/nurse with permission).

**This design stops here. Awaiting `APPROVED — implement F-06` before any implementation commit.**

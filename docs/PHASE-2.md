# Phase 2 — the vertical slice, built and running

Working artifact: patient search → encounter chart → AI-drafted summary → clinician
acceptance → audit row. Verified by 12 API assertions and by driving the UI in a real browser.

## Gate status

| # | Gate | State | Evidence |
|---|---|---|---|
| 1 | Reference app installed and running | **PASS** | `HospitalManager.exe`, "Hospital Manager - TY - Trial" |
| 2 | Readable copy for analysis | **PASS** | `Documents\HM7-binary\app`, 659 files / 559 MB |
| 3 | REA evidence ledger | **PASS** | `docs/EVIDENCE.md`, DDL in `docs/evidence/` |
| 4 | AI core, 12 providers, vault, tools | **PASS** | `ai/test/self-test.mjs` — 19/19 |
| 5 | Provider CLI | **PASS** | `node ai/bin/vh.mjs provider\|key\|doctor\|chat` |
| 6 | Application shell + first clinical slice | **PASS** | `test/api-test.mjs` — 12/12; browser run of draft → accept → audit |

## What was built

```
VH/
├── db/
│   ├── schema/v1.sql        our DDL: 14 tables, append-only triggers
│   ├── lib.mjs              openDb / migrate / audit helper / ageFrom
│   └── seed.mjs             staff, locations, 6 patients, 3 encounters, prompt library
├── server/
│   ├── index.mjs            HTTP API + static shell (zero deps)
│   ├── repo.mjs             every clinical read/write, audit wired in
│   └── ai.mjs               facts → prompt → staged suggestion
├── web/                     index.html · app.js · styles.css (no build step)
├── test/api-test.mjs        12 end-to-end assertions
└── dev.mjs                  launcher against the loopback mock provider
```

### Schema decisions that differ from the reference product

| Their model | Ours | Why |
|---|---|---|
| `ReadRoleID` / `WriteRoleID` / `SynchronizeRoleID` on ~200 tables | none on business tables; access is a separate concern | three permission columns on every row is not a security model, it is 600 places to get wrong |
| `VS_PatientAIChatSession.Messages` is one blob | `ai_message` rows, one per turn, with tokens and latency | a blob cannot be audited, redacted, or costed per turn |
| no link from AI output to the audit trail | `ai_suggestion.decided_by` + `ai.accept` audit row + `note_id` | a clinician's signature on AI text is the whole governance point |
| `VS_AIModel.ApiKey` plaintext | key vault outside the DB (`ai/src/keystore.mjs`) | a database backup must never be a credential leak |
| deletes are ordinary | `note` and `audit_event` are append-only by trigger | the chart must be reconstructable |

### The slice, step by step

1. `GET /api/patients?q=` — search by MRN, given/family name, full name, phone.
2. `GET /api/encounters/:id` — patient header with allergies and triage, latest value per vital
   code, notes, diagnoses, and any AI suggestions for that encounter.
3. `POST /api/encounters/:id/summary` — builds a *facts object* (not a transcript), takes the
   system prompt from `ai_prompt` (versioned, in the DB), calls the provider, and stores
   `ai_session` + `ai_message` rows + an `ai_suggestion` with status `proposed`.
   The chart is not touched.
4. `POST /api/suggestions/:id/decision` — `accepted` writes a `note` with `source='ai'`,
   records `decided_by`/`decided_at`/`note_id`, and appends `ai.accept` to the audit with the
   model identity. `rejected` records the decision and writes nothing clinical.
5. Re-deciding an already-decided suggestion returns `409 already_decided`.

### Verified behaviour (12/12)

```
PASS  health reports seeded counts                 6 patients, 3 encounters
PASS  search by name, MRN and phone                3 query shapes
PASS  patient detail carries allergies+encounters  Yusuf Karam, 65y, 1 allergy
PASS  encounter shows latest value per vital       6 vitals, 2 notes, 0 dx
PASS  draft summary stages a suggestion            18 tokens, 16ms, no chart write
PASS  accepting writes an ai note and audit link    note #5, audit #7
PASS  decided suggestion cannot be decided twice    409 already_decided
PASS  reject path leaves the chart untouched        audit recorded, no note
PASS  notes and audit are append-only at DB level   triggers fired
PASS  manual note creation is audited               note #6 audited
PASS  missing API key is a 503, not a crash         points at `vh key set`
PASS  AI turns stored per-message with usage        6 messages across 2 turns
```

Browser verification (1440×900, real Chromium): suggestion card renders with
`openai/gpt-4.1 · proposed`; Accept produces a note in the chart badged
`AI-drafted · accepted` attributed to Dr. Layla Haddad, an audit box showing
`ai.accept Dr. Layla Haddad` above `ai.suggest clinical assistant`, and a decision history
entry `accepted · openai/gpt-4.1 → note #5`. Reject produced zero chart writes. No horizontal
overflow at that width; the panel stacks below 900 px.

## Run it

```bash
cd C:\Users\tariq\Documents\VH
node dev.mjs            # http://127.0.0.1:4173 — mock provider, no key needed
node test/api-test.mjs  # 12/12
node ai/bin/vh.mjs key set openai   # store a real key (hidden prompt), then VH_REAL=1
```

## Known gaps (deliberate, not overlooked)

* **No authentication.** `app_user` and the "signed in as" selector stand in for a session.
  Before any real deployment this needs real auth and per-role authorisation on every route.
* **Web shell, not Electron.** `desktop/` is not written yet; the UI is served by the local API
  so the slice could be verified today. Electron packaging downloads ~100 MB and changes
  nothing about the domain layer.
* **No streaming in the UI.** The agent streams (`onToken`), the endpoint waits. Wiring SSE to
  the summary card is a half-hour job and belongs with the Electron shell work.
* **Mock provider by default in `dev.mjs`.** It returns a fixed sentence, which proves the
  plumbing but not the model quality; a real provider run needs a stored key and `VH_REAL=1`.
* **Only the spine exists.** Vitals/notes/diagnoses/AI. No orders, results, prescriptions,
  billing, wards, HL7 or DICOM — those are the next phases, mapped from `docs/evidence/`.
* **No i18n.** The reference product is bilingual (Arabic/English) and so is the mission; the
  UI is English-only so far and needs RTL layout work.

## Next phase proposal

1. **Auth + authorisation** — sessions, roles, and a route guard, because an audit trail with
   no verified actor is decoration.
2. **Orders and results** — `order`, `specimen`, `result` tables and the lab loop, since that is
   the busiest path in a real ED.
3. **Electron shell** — wrap `web/` with a preload bridge, move the key vault to
   `safeStorage`, package.
4. **Bilingual/RTL** — Arabic UI with `dir="rtl"`, and the AI assistant answering in the chart's
   language.

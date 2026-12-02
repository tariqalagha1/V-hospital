# Phase 1 — evidence, AI core, and the rebuild plan

## Objective

Turn the running Hospital Manager 7 into an evidence ledger we can build against, ship a
working multi-provider AI core, and fix the architecture of the rebuild before any clinical
screen is written.

## Gate status

| # | Gate | State | Evidence |
|---|---|---|---|
| 1 | Reference app installed and running | **PASS** | `HospitalManager.exe` pid 8080, window "Hospital Manager - TY - Trial", installed 22:53 |
| 2 | Readable copy of the binary for analysis | **PASS** | 659 files / 559 MB mirrored to `Documents\HM7-binary\app`; source `C:\Users\Win10\AppData\Local\Vertikal Systems\Hospital Manager 7` |
| 3 | REA evidence: modules, dials, data model | **PASS** | `docs/EVIDENCE.md` — platform, 244-table schema, AI surface; DDL in `docs/evidence/` |
| 4 | AI core: multi-provider, keys, streaming, tools | **PASS** | `ai/test/self-test.mjs` — 19/19 |
| 5 | Provider CLI usable by the user | **PASS** | `node bin/vh.mjs provider|status|doctor` verified |
| 6 | Application shell + first clinical slice | **PASS** | `test/api-test.mjs` 12/12; browser run of draft → accept → audit (`docs/PHASE-2.md`) |

## How gate 2 was resolved

The installer requests `requireAdministrator`, and UAC here elevates with the **other admin
account**, so the whole product tree and its trial database live under `C:\Users\Win10`.

The elevated copy job (`copy2.ps1`) asks the live process for its `ExecutablePath`
(`C:\Users\Win10\AppData\Local\Vertikal Systems\Hospital Manager 7`), mirrors that folder to
`C:\Users\tariq\Documents\HM7-binary\app`, then grants `tariq` full control. One UAC approval;
the installed app was not modified.

Rejected alternatives: re-installing as `tariq` per-user (vendor setup has no such option we
could see), and proxying the bootstrap download (needless once a readable copy existed).

## Evidence we want from REA once the copy lands

Ordered by what unblocks the rebuild fastest. Each item is a question with a required
evidence type, per REA's rule that observations, inferences and unknowns stay separate.

| Question | REA route | Why it matters |
|---|---|---|
| What is the executable's composition (Delphi/VCL, linked modules, third-party libs)? | `open_binary` → `binary_overview`, `inspect_pe_imports`, `inspect_binary_layout` | decides whether the rebuild mirrors module boundaries |
| Which DB engine and connection model does it use (BDE/ADO/FireDAC, SQL Server/embedded)? | strings + import table on `sqlncli`/`oledb`/`sqlite3`, then `inspect_native_api` | determines our storage layer and migration path |
| What are the entity/table names and key relationships? | string extraction of schema/SQL literals, cross-checked against any `.ini`/`.cfg` found near the install | gives us the data model without touching trial data |
| How is the trial/licence gate enforced? | compare `apply_trial`-style code paths; `trace_feature` | we ship our own licence model — must not accidentally reuse theirs |
| What is the module/menu surface (patients, appointments, billing, pharmacy, LIS, wards)? | resource/menu tables + string groups | feature checklist for the rebuild |
| Which report/print formats does it emit? | resource inventory + any `.fr3`/`.rtm`/crystal files | reporting parity is the hardest part of an HIS rebuild |

Everything above is behavioural. Nothing in `VH/` will contain their code, resources or
schema dumps verbatim.

## Rebuild architecture (confirmed against evidence)

Evidence overturned my first guess: HM7 is **not** Delphi. It is .NET Framework 4.7.2 WinForms +
DevExpress 17.1, with CefSharp embedded and all data in SQLite (MySQL provider optional) — see
`EVIDENCE.md`. That makes the following the low-risk shape:

* **Shell / UI** — Electron + React + TypeScript, one process per module, offline-first.
* **Storage** — SQLite (better-sqlite3, WAL) per install, with a server mode for multi-seat
  deployment; schema is ours, mapped from the 244 observed entities and *without* their
  `ReadRoleID`/`WriteRoleID` columns baked into every table.
* **Domain** — patients, encounters, orders, results, prescriptions, billing claims, inventory,
  wards, HL7 in/out, DICOM — each a module with its own repository and audit hooks.
* **AI layer** — `ai/` as built here: provider-agnostic, key-vaulted, tool-calling, every
  suggestion staged for clinician acceptance. Their equivalent is OpenAI-only with plaintext
  keys and no audit linkage; both gaps are already closed on our side except the audit row.
* **Audit** — append-only event log; every AI suggestion stores model, prompt version, and
  the accepting user.

Node 22.23.5 is present; the bundled Node 26.12.1 under `%LOCALAPPDATA%\hermes\tools` is
available for tooling. No .NET SDK on this machine, so a C#/WPF clone is not the low-friction
choice — and matching DevExpress would mean licensing DevExpress.

## Deliberate non-goals for phase 2

* Byte-for-byte UI parity with HM7 (we are not shipping their look).
* Importing their trial database.
* Any offline licence-bypass work.

## Next phase (on approval)

1. Run REA over the copied binary; write `docs/EVIDENCE.md` with IDs and confidence.
2. Generate the entity model from step 1 and freeze `schema/v1.sql`.
3. Scaffold the Electron shell with the AI panel already wired to `ai/`.
4. First vertical slice: patient search → encounter note → AI-drafted summary → clinician accept.

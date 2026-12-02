# Evidence ledger — Hospital Manager 7 (reference product)

All rows below are **observations from shipped artifacts**, with the REA evidence id that
produced them. Inferences are marked `(inferred)`. Nothing here was executed, decompiled to
source, or copied into `VH/` code.

## 1. Target identity

| Fact | Value | Evidence |
|---|---|---|
| Executable | `C:\Users\Win10\AppData\Local\Vertikal Systems\Hospital Manager 7\HospitalManager.exe` | live process `ExecutablePath`, elevated copy log |
| Exe size / version | 40,528 bytes · `7.0.9824.24816` | file version info |
| Exe SHA-256 | `C0D71650F2F96E97870D97B7126E9F613098F4391F5642D500B90990051060CA` | `Get-FileHash` |
| Install tree | 659 files, 559 MB, 321 PE images | robocopy inventory |
| Install scope | per-user, under the **Win10** profile — no HKLM uninstall key, no `Program Files` dir, no start-menu shortcut | install watcher + registry sweep |
| Runtime identity | UAC elevation uses the `Win10` admin account, so the app runs High-integrity in that profile | `consent.exe` + UIPI refusal from agent driver |

The 40 KB exe is a loader: the product is .NET assemblies beside it.

## 2. Platform

`.NETFramework,Version=v4.7.2`, WinForms, x86 (`pe32`, `machine 0x014c`, IL-only) —
`ev_2047ee5970e2dd576e67b46a443806417e9ee0f57b67f86ddcc97fd6d28f4954`.

Third-party stack observed in the install tree:

| Dependency | Why it matters for the rebuild |
|---|---|
| **DevExpress WinForms v17.1** (Grid, XtraBars, Reports, RichEdit, Spreadsheet, Charts, PivotGrid, Diagram) | UI + reporting parity is a DevExpress-shaped problem; we replace it with web components and a report engine of our own |
| **CefSharp 95** (`libcef.dll` 137 MB) | they embed Chromium for HTML content — so a web-based rebuild is not a foreign concept to this product |
| **NHapi** (V25, V251) | HL7 v2.x in/out, already modelled in `VS_MedicalMessage*` |
| **fo-dicom**, `VertikalSystems.Dicom*` | imaging integration and DICOM storage in the patient record |
| **BouncyCastle** | crypto/signing (likely claims + licence) |
| **OpenAI.dll** (official .NET SDK) | AI calls go through OpenAI only |
| **Select.HtmlToPdf**, PDF viewers | report/document output pipeline |

Product module assemblies: `Module.Base`, `Module.Medical`, `Module.ERP`, `Module.Communication`,
`Module.AI`, `Module.Biometrics`, `Module.Forms`, plus `Data` (with `SQLite1` and `MySQL1`
providers), `FormsEngine`, `HL7`, `Dicom`, `Messaging`, `Controls`, `Application.PatientManager`.

## 3. Storage model — 244 tables, complete schema

`demo.db.db3` — 5,459,968 bytes, SHA-256 `18aa85e8570162b510851a57da0efd7f2924982810de455ada259bbc187899a3`,
schema completeness **complete**, 244 tables / 2,916 columns.
Evidence `ev_238e2338a269e5dc70ce4851918d7b321af6e48f031e0e3589eefadd6c0b7dda`.
Full DDL retained at `docs/evidence/schema.demo.db3.sql`, column inventory at
`docs/evidence/columns.demo.db3.csv`.

`system.db.db3` — 4,333,568 bytes, SHA-256 `0c6540b59706902108f787b43c2996436073a3d0d2c395b5e9974b3b51ee301c`,
same 244-table schema (it is the seed/template database).

Storage is **SQLite by default with a MySQL provider available** — so a single-file
per-install database, upgraded to a server DB for multi-seat deployments. Every business table
carries `Guid`, `LastModifiedTime`, `OwnerID`, and most carry `ReadRoleID` / `WriteRoleID` /
`SynchronizeRoleID`: row-level permissions and change tracking live in the schema itself.

### Clinical core (selected, with column counts)

| Table | Cols | Note |
|---|---|---|
| `VS_Patient` | 56 | demographics + identifiers |
| `VS_PatientConsultation` | 39 | the encounter; links findings, treatments, management |
| `VS_PatientAdmission`, `VS_InPatient`, `VS_Ward`, `VS_Room`, `VS_Bed` | 20/15/4/6/7 | inpatient/ward flow |
| `VS_MedicalRecord`, `VS_PatientFinding`, `VS_PatientDiagnostic`, `VS_Allergy`, `VS_OtherDisease` | 17/17/17/11/13 | the chart |
| `VS_DrugPrescription`, `VS_DrugInteraction`, `VS_DrugDosage`, `VS_DrugFrequency` | 22/15/10/8 | e-prescribing incl. interaction checks |
| `VS_MedicalTest`, `VS_PatientTestRequest`, `VS_PatientTestCase`, `VS_PatientTestSpecimen` | 14/14/22/16 | orders → specimen → result |
| `VS_PatientClaim`, `VS_PatientClaimLine`, `VS_ClaimsProcessorConfig` | 29/13/15 | insurance claims with processor credentials |
| `VS_PatientForm`, `VS_PatientFormValue`, `VS_FormTemplate`, `VS_FormTemplateField` | 20/15/12/5 | **data-driven clinical forms** (XML templates, see `Content.Medical.DefaultForm.*.xml`) |
| `VS_PatientDicomDocument`, `VS_PatientDocument` | 21/21 | imaging + documents on the patient |
| `VS_MedicalMessage`, `VS_MedicalMessagePayload`, `VS_MedicalDataProvider` | 26/6/7 | HL7 messaging in/out |
| `VS_Permission`, `VS_Role`, `VS_UserRole`, `VS_GroupUIPermission`, `VS_LocationDataEntryPermission` | 11/7/5/6/5 | authorization model |
| `VS_CommitLog` | 10 | the audit trail |
| `VS_Briefcase`, `VS_BriefcaseSyncItem`, `VS_WebSyncLog` | 9/13/8 | offline briefcase + web sync |

## 4. Their AI integration (the thing we are told to build)

Four assemblies plus the OpenAI SDK: `VertikalSystems.AI.dll` (54,864 B, 70 types, 351 methods),
`VertikalSystems.AI.Implementations.dll`, `VertikalSystems.Controls.AI.dll`,
`VertikalSystems.Module.AI.dll` (36,432 B, 22 types, 135 methods).
Evidence: `ev_b7ce852d924270417a72af51fc41444825f973ca4d5b1bb70d467cc62d2514e2`,
`ev_ba5f79b2d2fcf36574e00ade9446e44eaffc40d4ee1fc93f269545fcff3995f0`.

**The AI assembly is Dotfuscator-protected**: a `DotfuscatorAttribute` is present and 60-odd
type names are reduced to `s`, `t`, `u`, `aa`, `ab` … Only the model types survive as names:
`AIChatMessage`, `AIChatRole`, `AIChatSession`, `Model`, `Prompt`. Interpretation (inferred):
they renamed *types* for obfuscation but kept the serialization-facing model classes readable.

Schema surface:

```sql
VS_AIModel(ID, Guid, LastModifiedTime, DisplayName, ApiName, UriString, ModelName, ApiKey)
VS_AIPrompt(ID, Guid, LastModifiedTime, DisplayName, Template, ContextName, PromptType, OwnerID)
VS_AIChatSession(ID, Guid, LastModifiedTime, Name, TargetIdentifier, ContextName, CreateDate, Messages, OwnerID)
VS_PatientAIChatSession(ID, Guid, LastModifiedTime, PatientID, AIChatSessionID)
```

Observations worth acting on:

1. **API keys are stored in a plaintext `ApiKey` column.** Any backup, sync replica or support
   bundle of `demo.db3` exposes the customer's OpenAI key. Our vault (`ai/src/keystore.mjs`)
   is the direct answer.
2. Provider support is effectively **one**: `UriString` + `ApiName` + `ModelName` with the
   OpenAI SDK. Adding Gemini/Anthropic/local models would mean new code, not new rows. Our
   registry is 12 providers × 3 dialects behind one interface.
3. Prompts are **first-class rows** (`VS_AIPrompt.Template` + `ContextName` + `PromptType`),
   scoped by `OwnerID`. That is a good design and we keep it — prompts belong in the DB, not in
   source.
4. Conversations persist as a `Messages` blob per session, with `TargetIdentifier`/
   `ContextName` binding a session to a record (patient, consultation…). `VS_PatientAIChatSession`
   is the join to the patient chart. We model the same, but store messages as rows so they can
   be audited and redacted individually.
5. No audit linkage from AI output to `VS_CommitLog` is visible in the schema — the accepting
   clinician and model identity are not recorded. That is a clinical-governance gap we should
   not reproduce.

## 5. Licence / trial

Title bar reads `Hospital Manager - TY - Trial`; the trial gate is enforced in the obfuscated
crypto path (BouncyCastle + `VS_System`). Not investigated further: we ship our own licence
model and will not touch their gate.

## 6. What this means for the rebuild (`VH`)

1. **Platform choice is now well-founded**: their own product embeds Chromium and stores
   everything in SQLite, so Electron + React + SQLite mirrors the shape they already ship,
   minus DevExpress.
2. **The domain model is recoverable and complete** (244 tables). We do not need to invent an
   HIS schema; we map the observed entities into our own DDL, normalised and without their
   role columns baked into every table.
3. **Their form engine is XML-driven** (`Content.Medical.DefaultForm.*.xml`,
   `Content.ERP.System.xml` 1.6 MB). To match clinical configurability we need a form definition
   format too — the XML files describe the field surface and are worth a dedicated evidence pass.
4. **AI is the differentiator**: multi-provider, encrypted keys, tool-calling, per-suggestion
   audit. Our `ai/` package already covers the first three; the audit linkage is the next build
   step.
5. Obfuscation means there is nothing worth lifting from their AI code even if we wanted to —
   the clean-room boundary costs us nothing here.

## Open questions for the next evidence pass

* Form engine grammar: parse `Content.Medical.DefaultForm.Vitals.xml` + `HPI.xml` to recover the
  field/widget vocabulary (choice lists, validation, section nesting).
* Menu/module surface: which `VS_UIModule` / `VS_Module` rows exist, and how `VS_Permission`
  gates them — this gives the real navigation tree.
* Report inventory: `VS_ReportTemplate` rows reference what format (DevExpress REPX?), and what
  the top 20 reports are.
* HL7: message-type coverage in `VS_MedicalMessage` and the `NHapi` version pins (V25 / V251).
* Audit: what `VS_CommitLog` actually records (who, what, before/after?).

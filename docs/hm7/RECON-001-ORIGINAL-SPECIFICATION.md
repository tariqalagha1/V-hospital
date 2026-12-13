# RECON-001 — Original HM7 specification, recovered evidence, and comparison with VH

Status: investigation record, 13 Dec 2026. No VH code, schema or requirement was changed for this document.
Every claim below carries its source class: **[B]** direct binary/metadata evidence, **[R]** shipped resource
definition, **[D]** database evidence, **[X]** runtime observation, **[I]** inference. There is no **[X]** in this pass —
runtime access is still blocked (§6), and nothing here should be read as behavioural equivalence.

Baseline preserved: commit `1724249`, checkpoint `P12-BETA-36-app-20261205-…` (52 suites / 631 assertions).

---

## 1. REA repair — what was wrong, what was done, what proves it

**Fault.** `config.yaml` registered the `rea` MCP server against
`C:\Users\tariq\AppData\Local\npm-cache\_npx\af752b90495482d7\node_modules\rea-agents\scripts\rea.mjs`.
That directory contained only `native/` — no `scripts/`, no `package.json` — so the entry script did not exist and the
server could not start. `tool_search` returned no REA tool in any query. `GHIDRA_INSTALL_DIR` also pointed at
`C:\Ghidra\ghidra_12.2_PUBLIC`, which does not exist.

**Action.**

```
cp config.yaml config.yaml.bak-20261213-180733        # backup, kept
npm i -g rea-agents@7.1.0                             # node 26.12.1, npm 11.20.0
which rea            -> ...\node-26.12.1-win32-x64\rea
rea --version        -> 7.1.0
```

`config.yaml` `mcp_servers.rea.args[0]` was repointed to
`C:\Users\tariq\AppData\Local\hermes\tools\node-26.12.1-win32-x64\node_modules\rea-agents\scripts\rea.mjs`, and the dead
`GHIDRA_INSTALL_DIR` line was removed (it is irrelevant for managed assemblies; nothing native is in scope).

**Verification.** The CLI analysed real HM7 artifacts in this session — 11 assemblies, evidence written to
`hermes/cache/scratch/recon/*.evidence.json`; e.g.
`VertikalSystems.Module.Medical` → `ev_6a71552e65cc9c5866dde12b5b1ddf499c9214f3fb09d4ead8e87f55ceaefce1`,
sha256 `ba71411f7ade951f8225e2c42ead85d6456117498e04b444b16db1a60903f78e`.

**MCP registration** takes effect on the next Hermes start (the running gateway does not hot-reload `mcp_servers`). Until
that restart, the same analysis is available through the `rea` CLI as used here. This is a known, bounded gap, not a
workaround.

## 2. Recovered module inventory [B]

| Assembly | Types | Methods | Evidence id |
|---|---:|---:|---|
| VertikalSystems.Module.Medical | 1,119 | 9,213 | `ev_6a71552e…` |
| VertikalSystems.Module.Medical.Forms | 1,415 | 12,338 | `ev_f2607b0a…` |
| VertikalSystems.Module.ERP | 646 | 4,784 | `ev_b7e4ec2d…` |
| VertikalSystems.Module.Base | 368 | 2,723 | `ev_a75057f4…` |
| VertikalSystems.Module.Office | 131 | 994 | `ev_d6e03af7…` |
| VertikalSystems.Module.Messaging | 60 | 457 | `ev_7d300d77…` |
| VertikalSystems.Module.Forms | 39 | 248 | `ev_c99de503…` |
| VertikalSystems.Module.Biometrics | 23 | 114 | `ev_35d98f65…` |
| VertikalSystems.Module.AI | 22 | 135 | `ev_dc38a679…` |
| VertikalSystems.Module.Imaging | 21 | 160 | `ev_0427fbe6…` |
| VertikalSystems.Data | 101 | 659 | `ev_7dc9936e…` |

**Obfuscation finding.** Dotfuscator is applied: `Module.Medical` type inventory reads `a, b, c, …` with
`DotfuscatorAttribute` present and only public contract descriptors legible (`PatientContractDescriptor`). Static
metadata therefore yields **shape** (counts, signatures, dependencies, literals), not readable algorithms. Semantic
recovery has to come from string literals, resources, data, and observation — §3 and §4 show each of those works.

**String literals are readable.** 5,337 UTF-16 literals in `Module.Medical.dll` alone, e.g. `PatientAmount`,
`INPATIENT_ACCOMM`, `DrugDose`, `Path["CustomerInvoiceID"] = {0}`, and an insurance status vocabulary
`Approved · Needs Confirmation · Needs Prior Approval · Rejected`. That vocabulary is a specification of a state machine
that VH currently models only partially.

## 3. Shipped content definitions — the reference carries its own specs [R]

`C:\Users\tariq\Documents\HM7-binary\app\Content*.xml` (24 files) are ADO.NET DataSet dumps of the reference's own
configuration tables. They are original authored definitions, not inferences.

| File | Content (table row counts) |
|---|---|
| `Content.Medical.DefaultForm.*.xml` (9) | Clinical form definitions: Vitals, HPI, PhysicalExam, ReviewOfSystems, MedicalHistory, SurgicalHistory, FamilyHistory, SocialHistory, Lab, BMI, CTCalciumScore |
| `Content.Forms.System.xml` | `VS_FormTemplate` 7, `VS_FormTemplateField` 51, categories 6 |
| `Content.Medical.System.xml` | `VS_QuestionnaireTemplate` 7, `VS_ReportTemplate` blobs (47) |
| `Content.Medical.Demo.xml` | Drug groups, frequencies, applications, locations, items, units — 99 table shapes |
| `Content.Medical.Demo.Patient1/2/3.xml` | Three complete synthetic patients: prescriptions (16-17 rows each), treatments, history documents, management plans |
| `Content.ERP.Demo.xml` / `System.xml` | Currencies, documents, roles, users |
| `Content.Office.Demo/System.xml` | Events, categories, documents |
| `Content.Communication.System.xml` | Communication accounts and templates |

**Form-engine grammar (recovered, [R]):**

```xml
<FormTemplate Name="Vitals" SectionsLayout="1">
  <Sections>
    <SectionTemplate Name="Columns" SectionType="0">
      <Sections>
        <SectionTemplate Name="Column 1" SectionType="1" PercentageWidth="50.00">
          <Fields>
            <FieldTemplate Name="BP Systolic" ControlType="3" ID="…">
              <Field Name="BP Systolic" ID="…"/>
            </FieldTemplate>
```

with field definitions carrying their own type and category:

```xml
<Field Name="BP Systolic" DefaultControlType="3">
  <FieldCategory Name="Vitals" ID="108"/>
  <FieldType Name="Integer" ID="3" IsValueField="1"/>
</Field>
```

Measured across the nine default clinical forms: **150 fields**, section types `0` (layout container) and `1`
(column, 17 of 24 carrying `PercentageWidth`), `FieldType` ∈ {Text 132, Decimal 13, Integer 5}, and six observed
`ControlType` values `{2:13, 3:5, 4:3, 5:41, 8:22, 9:88}`. Control-type semantics are **[I]** until the Forms module is
decompiled or observed; the distribution and the pairing rules are **[R]**.

## 4. Database and configuration evidence [D]

`demo.db.db3` — 244 tables; `VS_Module` 10 rows with versions: Base 6.0.8.0, Biometrics 4.6.0.32371, Office 7.0.1.0,
ERP 7.0.6.0, Imaging 6.2.1.0, **Medical 7.0.27.0**, Communication 5.2.0.0, Forms 4.6.0.0, Messaging 4.6.0.0, AI 7.0.3.0.
`VS_ReportTemplate` **86 rows** (`BlobData`, `Name`, `Type`: `.doc`, `.rtfmm`, `Category`, role-gated read/write/sync).
`VS_GroupUIPermission` 2,475. `VS_FormTemplate`, `VS_FormTemplateField`, `VS_FormField`, `VS_DataEntryTemplateCategory`,
`VS_TreatmentPlanTemplate`, `VS_PlanActionTemplate` all present.

**A table name is not a workflow.** `VS_Module` proves ten modules exist and are versioned; it does not describe what
`Medical` does. That is the discipline this document applies to every row below.

## 5. Comparison with VH — what to preserve, correct, extend, reconstruct

Grades: **A** = recovered from binary/resource/data; **B** = partially recovered; **C** = designed in VH, not recovered.

| Area | HM7 evidence | VH today | Verdict |
|---|---|---|---|
| Data model (patients, encounters, orders, stock, billing) | [D] 244 tables, 316 inferred relations | 91 VH tables mapping the medical/ERP core | **Preserve.** Mapping is evidence-led; keep as the base and extend per §5.1 |
| Permission model | [D] 2,475 `VS_GroupUIPermission` keys | `ROLE_PERMISSIONS` table + `requirePermission` | **Preserve, then correct**: VH has ~40 permission names against HM7's 2,475 surface keys — coverage is a subset, not parity |
| Clinical forms engine | [R] FormTemplate/Section/FieldTemplate/Field grammar, 150 fields | none (`Forms & templates: MISSING`) | **Reconstruct.** The grammar is fully recovered; implement it as a definition format and port the nine default forms verbatim |
| Clinical forms screens | [B] `Module.Medical.Forms` 12,338 methods | VH has bespoke pages | **Reconstruct** layout from the recovered `PercentageWidth`/section model |
| Report engine | [D] 86 templates, `.doc`/`.rtfmm`, role-gated | VH has its own renderer, B07 | **Extend**, do not claim parity: original format is DevExpress-based, VH output is independent |
| Insurance claim state machine | [B] strings: Approved / Needs Confirmation / Needs Prior Approval / Rejected | partial modelling | **Correct**: adopt the recovered four-state vocabulary and its transitions |
| Prescriptions / dispensing / returns | [D] `VS_DrugPrescription` rows in three demo patients; [B] `DrugPrescriptionStorage`, `INPATIENT_ACCOMM` | implemented, tested (medical G–J) | **Preserve behaviour, verify wording and state names** against the demo patients |
| Ward/transfer, nurse requests | [I] — no direct evidence yet | implemented (HM7-23/24) | **Treat as designed**: useful, but not yet demonstrated original functionality |
| Inventory locations | [I] | implemented with invariants | **Preserve**; still no original evidence that HM7 splits stock by location the same way |
| Biometrics | [B] `Module.Biometrics` 114 methods + `ZKTecoFPReader.exe` | simulated adapter (HM7-26) | **Preserve**, keep hardware certification outstanding |
| Arabic/localisation | [R] `ar-SA` resources shipped | none | **Reconstruct** — original ships Arabic resources; VH does not |
| AI | [B] `Module.AI` 135 methods; [D] VS_AIChatSession | VH has its own provider layer | **Extend**, no equivalence claim |

### 5.1 Concrete corrections indicated by the evidence

1. **Forms**: VH's clinical notes are free text plus fixed fields; HM7's are template instances with `FieldType`-typed
   values (`Text/Integer/Decimal`) and `ControlType` presentation. This is the largest true functional gap, and the
   specification for it is already in hand.
2. **Report count**: 86 authored templates exist; VH has a handful. Not a defect in itself, but "reports parity" cannot
   be claimed from one rendered report.
3. **Insurance states**: four named states with different authority (prior approval vs confirmation) — VH collapses them.
4. **Demo patients**: three complete patient histories shipped as data. They are the natural acceptance fixture for
   comparing VH against original behaviour once runtime capture exists.

## 6. Runtime access [X] — blocked, and honestly so

The application runs High-integrity under the **Win10** profile; the previous attempt recorded `consent.exe` + UIPI
refusal (`docs/EVIDENCE.md` §1). No bypass was attempted and none will be. What is required is owner participation:
launch HM7 as Win10, then either

* run `rea capture-native-ui-scenario` against the window under that session, or
* have the owner click a scripted path while a capture runs.

Until that happens, **no screen or workflow claim in this document is observed**. This remains the binding limitation on
the whole reconstruction, exactly as the audit said.

## 7. What was unused before and is now partly used

| Resource | Before | Now |
|---|---|---|
| Module assemblies (11) | unexamined | inventoried with evidence ids (§2) |
| `Content*.xml` (24 files) | unparsed | form grammar + table inventory recovered (§3) |
| `VS_ReportTemplate` 86 rows | unknown | counted and typed (§4) |
| String literal vocabulary | unexamined | sampled; insurance states recovered (§2) |
| `VS_Module` versions | unknown | recovered (§4) |

Still unused: full string harvest per module, `inspect-managed-native-boundaries`, `ModulesInitValues.txt`,
`system.db.db3`, the ERP/Base/Office bodies, `.rtfmm` template bodies, `ar-SA` resources.

## 8. Conclusion

The data model and access model are genuinely HM7-shaped. The **behaviour** is largely VH's own design, and the largest
genuine gaps — the clinical form engine and the report corpus — now have recovered specifications rather than guesses.
The next evidence pass is: full literal harvest per module, form-engine port specification, then runtime capture under
the Win10 session to convert inferred surfaces into observed ones.

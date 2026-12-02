# HM7 insurance and claims — discovery record (R2 module 1)

Source: `docs/hm7/schema-map.json` (243 tables, read-only copy of the licensed demo database).

## 1. What the evidence supports — and what it does not

| finding | status |
|---|---|
| 14 tables concern coverage, practitioner tariffs or claims | **verified** (schema) |
| every one of them holds **0 rows** in the demo database | **verified** (row counts) |
| their purpose, as inferred from names and columns | **inference** |
| actual HM7 behaviour: validation rules, status transitions, rounding, tax handling | **not observed — no data, no captured screens** |

This matters for R2 §7 directly: a table is evidence of a schema entity, not proof that the licensed
HM7 configuration exposes a working module. With zero rows and no captured UI, **VH must not claim
functional parity for insurance claims on the strength of these tables.** What follows is a design
derived from schema semantics plus published claim practice, and every number in it is a modelling
decision, not a recovered rule.

## 2. The shape the schema describes

**Coverage side** (payer → plan → member → item):

```
VS_Copayer            payer/insurer, with ReadRoleID/WriteRoleID/SynchronizeRoleID
VS_CopayerAffiliate   named affiliates of a payer
VS_CopayerPlan        per-plan defaults: CoveredAmount, CoveredPercent, DiscountAmount,
                      DiscountPercent, CustomInvoiceTaxPercent, CoveredAmountHandling
VS_CopayerPlanItem    per-item overrides of the plan defaults (FixedAmount, CoveredPercent…)
VS_CopayerEligibleItem eligibility of a specific item under a payer (Eligibity flag)
VS_CopayerPlanMember  member on a plan: MemberNumber, ExpiryDate, IsDefault, MaxAgeOfDependentInMonths
VS_CopayerPlanMemberDependant  dependants attached to a member
```

Three-level fallback is explicit in the schema: **plan default → plan-item override → eligibility**.
`CoveredAmountHandling` implies a choice between paying a percentage and paying to a cap, which is the
one behavioural rule the column names justify.

**Claim side** (config → claim → line):

```
VS_ClaimsProcessorConfig  ProviderCode, credentials, CardReaderID, ClaimCurrency,
                          BillAutomatically, MandatoryDiagnosisCode, BackgroundProcesing*
VS_PatientClaim           ClaimIdentifier, ContractNo/Plan/Description, RequestID,
                          RequestDate, PriorApprovalRequestDate, ApprovalDate,
                          ClaimCurrency, PatientClaimStatus
VS_PatientClaimLine       LineNo, ItemCode, QuantityClaimed, AmountClaimed, LineStatus,
                          LineMessage, PatientShareAmount, ClaimableItemURI
```

`ApprovalDate`, `LineStatus`, `LineMessage` and `PatientShareAmount` together describe the standard
lifecycle **draft → prior authorisation → submitted → approved / partially approved / rejected**, with
per-line outcomes and a patient share. That is an inference from four column names; it is not an
observed workflow.

**Practitioner tariffs**: `VS_MedicPercent`, `VS_MedicItemPercent`, `VS_MedicItemCatPercent` — percent
*and* fixed amount per practitioner, per item, per item category, with `CompanyPercent` and
`AddressingMedicPercent` variants. This is a tariff engine for paying clinicians, not for billing
patients.

## 3. Defects in the original that VH will not copy

| HM7 | defect | VH decision |
|---|---|---|
| `VS_CopayerPlan`: 6 money columns typed REAL/DOUBLE | floating-point currency | **integer cents**, everywhere |
| `VS_CopayerPlanItem`: 5 money columns REAL/DOUBLE | same | integer cents |
| `VS_PatientClaimLine`: 3 money columns REAL/DOUBLE | same | integer cents |
| `VS_ClaimsProcessorConfig.UserPassword` | plaintext credential in the database — the same defect class as `VS_AIModel.ApiKey` | never stored; reference a key id only |
| `CoveredPercent` and `CoveredAmount` in one row with no constraint | two sources of truth for one payment | explicit `basis` enum, one authoritative amount |

## 4. Proposed VH model (design, not yet built)

```
insurance_plan(id, payer_name, plan_name, basis ('percent'|'cap'|'fixed'), default_percent,
               default_cap_cents, discount_percent, tax_percent, valid_from, valid_to)
insurance_plan_item(plan_id, item_code, percent, cap_cents, fixed_cents, discount_percent)
insurance_member(id, plan_id, patient_id, member_number, expiry, is_primary, max_dependent_age_months)
insurance_member_dependant(member_id, patient_id)
claim(id, patient_id, invoice_id, payer_ref, contract_no, currency, status, requested_at,
      approved_at, total_claimed_cents, total_approved_cents, patient_share_cents, version)
claim_line(id, claim_id, line_no, item_code, qty, claimed_cents, approved_cents,
           patient_share_cents, line_status, message)
claim_event(id, claim_id, kind, note, at, actor_id)      -- append-only, like appointment_event
```

Rules that must live in SQL, not JavaScript (the pattern proven in billing and scheduling):

- one claim per invoice line set, enforced by a partial unique index;
- `approved_cents <= claimed_cents` and `patient_share_cents + approved_cents = claimed_cents`
  as CHECK constraints;
- claim totals re-derived from lines, never trusted from the client;
- `claim_event` trigger-protected against update and delete.

## 5. What is deliberately deferred

- **Payer connectivity** (the `ClaimsProcessorConfig` provider codes, card readers, background
  processing) — there is no protocol evidence in the database, and inventing an integration would be
  fiction. VH will support export and manual status entry, and say so.
- **Practitioner tariff engine** (`MedicPercent*`) — separate concern from patient billing; it belongs
  with HR/payroll, not finance.
- **Multi-currency** — `ClaimCurrency` exists in HM7; VH stays single-currency until a real
  requirement appears, recorded in the parity gap rather than silently ignored.

## 6. Certification impact

Nothing here raises functional parity. The `Cross-cutting | Insurance claims` row stays **MISSING**
until a claim can move draft → submitted → adjudicated in the product with evidence, and the
`SalesModule_Copayers` row stays MISSING because copayer plans are only half of that surface.

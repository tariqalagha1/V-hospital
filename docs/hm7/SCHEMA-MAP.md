# HM7 schema map (read-only forensic scan)

Generated 2026-11-28T19:39:26.747Z from `demo.db.db3`. No statement in this scan writes.

| measure | value |
|---|---|
| readOnly | true |
| tables | 243 |
| indexes | 254 |
| views | 0 |
| triggers | 0 |
| declaredForeignKeys | 0 |
| inferredRelationships | 316 |
| tablesWithCheckConstraints | 0 |
| tablesWithUniqueConstraints | 2 |
| floatMoneyColumns | 98 |
| floatQuantityColumns | 45 |

## Modules (grouped by table-name prefix)

| module | tables | rows | example tables |
|---|---|---|---|
| other | 133 | 3078 | VS_AIChatSession, VS_AIModel, VS_AIPrompt, VS_Agent, VS_AgentCommission, VS_Bed … |
| clinical | 34 | 275 | VS_Allergy, VS_Note, VS_NoteFolder, VS_Patient, VS_PatientAIChatSession, VS_PatientAdmission … |
| identity | 18 | 16 | VS_CompanyAccount, VS_CompanyBank, VS_CompanyBankAccount, VS_CompanyBankDeposit, VS_CompanyBankRetrieval, VS_CompanyBankTransfer … |
| inventory | 18 | 2 | VS_InventoryRemovalDocument, VS_InventoryRemovalDocumentLine, VS_Item, VS_ItemCategory, VS_ItemLocation, VS_ItemLocationPrice … |
| financial | 16 | 0 | VS_Bank, VS_BankAccount, VS_CustomerInvoice, VS_CustomerInvoiceCustomFieldsSet, VS_CustomerInvoiceLine, VS_CustomerInvoicePayment … |
| platform | 13 | 373 | VS_FormField, VS_FormTemplate, VS_FormTemplateField, VS_FormTemplateUIModule, VS_Module, VS_Permission … |
| pharmacy | 9 | 53 | VS_DrugApplication, VS_DrugDosage, VS_DrugFrequency, VS_DrugGroup, VS_DrugGroupCategory, VS_DrugInteraction … |
| scheduling | 1 | 0 | VS_Resource |
| laboratory | 1 | 7 | VS_TestSpecimenSource |

## Where integrity does not live

- declares **0** foreign keys across 243 tables
- **0** tables carry a CHECK constraint
- **0** triggers and **0** views
- consequence: the schema enforces almost nothing; the rules sit in Dotfuscated application code,
  which is why the same defects (float money, no acceptance audit) recur across the product.

## Money and quantity storage

- **98 money-bearing columns are floating point or DECIMAL.**
- **45 quantity-bearing columns are floating point** (stock levels included).
- VH uses integer cents and integer quantities; this is the evidence behind that decision.

| table | column | type | module |
|---|---|---|---|
| VS_CompanyAccount | DefaultTax | DOUBLE | identity |
| VS_CompanyBankAccount | AccountAmount | DECIMAL(15,4) | identity |
| VS_CompanyBankDeposit | Amount | DECIMAL(15,4) | identity |
| VS_CompanyBankRetrieval | Amount | DECIMAL(15,4) | identity |
| VS_CompanyBankTransfer | AmountSrc | DECIMAL(15,4) | identity |
| VS_CompanyBankTransfer | AmountDest | DECIMAL(15,4) | identity |
| VS_CopayerPlan | DefaultCoveredAmount | DECIMAL(15,4) | other |
| VS_CopayerPlan | DefaultDiscountAmount | DECIMAL(15,4) | other |
| VS_CopayerPlan | DefaultDiscountPercent | DECIMAL(15,4) | other |
| VS_CopayerPlan | CustomInvoiceTaxPercent | DECIMAL(15,4) | other |
| VS_CopayerPlan | CoveredAmountLimit | DECIMAL(15,4) | other |
| VS_CopayerPlanItem | CoveredAmount | DECIMAL(15,4) | other |
| VS_CopayerPlanItem | DiscountAmount | DECIMAL(15,4) | other |
| VS_CopayerPlanItem | DiscountPercent | DECIMAL(15,4) | other |
| VS_CopayerPlanItem | FixedAmount | DECIMAL(15,4) | other |
| VS_CustomerEstimate | CashDiscAmount | DOUBLE | other |
| VS_CustomerEstimateLine | UnitPrice | DOUBLE | other |
| VS_CustomerEstimateLine | TaxPercent | DOUBLE | other |
| VS_CustomerEstimateLine | Discount | DOUBLE | other |
| VS_CustomerInvoice | CashDiscAmount | DOUBLE | financial |
| VS_CustomerInvoiceLine | UnitPrice | DOUBLE | financial |
| VS_CustomerInvoiceLine | TaxPercent | DOUBLE | financial |
| VS_CustomerInvoiceLine | Discount | DOUBLE | financial |
| VS_CustomerInvoiceLine | CopayerSubAmount | DOUBLE | financial |
| VS_CustomerInvoiceLine | ServiceBuyPrice | DECIMAL(15,4) | financial |
| VS_CustomerInvoiceLine | LineCostsCompCurr | DECIMAL(15,4) | financial |
| VS_CustomerInvoicePayment | Amount | DOUBLE | financial |
| VS_CustomerInvoicePayment | AmountCompCurr | DOUBLE | financial |
| VS_CustomerInvoicePayment | CopayerSubAmount | DOUBLE | financial |
| VS_CustomerInvoicePayment | CopayerSubAmountCompCurr | DOUBLE | financial |

## Relationships

Declared: 0. Inferred (name match only, hypotheses not facts): 316.
Both sets are in `schema-map.json`, labelled; only the declared set is trustworthy as schema truth.

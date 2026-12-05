# What the reference actually holds for "accounting" — HM7-28/29

Read-only, immutable open of `C:\Users\Win10\AppData\Local\Vertikal Systems\Hospital Manager 7\demo.db.db3`
(244 objects). The purpose is to answer the question the parity matrix had been guessing at: **what is the original
company-module accounting?**

## The finding: it is a company cash book, not a general ledger

Objects whose names touch accounts, banking, company or transfer (10 of 244):

| object | rows | what it holds |
|---|---|---|
| `VS_CompanyAccount` | 1 | the company's own record: `CompanyName`, `LegalName`, address, phone/fax/email, `Bank`, `SWIFT`, `BankAccount1/2`, `GovernmentTaxID`, `CommercialRegistration`, `CurrencyID`, `DefaultTax`, `BlobData`, plus read/write/synchronise role IDs |
| `VS_CompanyBankAccount` | 0 | an account the company banks with: `CompanyBankID`, `AccountName`, `AccountNo`, `AccountAmount`, `CurrencyID` |
| `VS_CompanyBank` | 0 | bank master: `BankName`, `BankSWIFT` |
| `VS_CompanyBankDeposit` | 0 | money in: `FinancialDateTime`, account, `ReceivedFromText`, `RefNo`, `PaymentMethod`, `Amount`, `IsLinkedToFinancialDoc` |
| `VS_CompanyBankRetrieval` | 0 | money out: same shape, `RetrievedByText` |
| `VS_CompanyBankTransfer` | 0 | account to account: `CompanyBankAccountSrcID`/`DestID`, `AmountSrc`, `AmountDest`, `TransferedByText`, `RefNo` |
| `VS_BankAccount` | 0 | a contact's bank account (payee side): `ContactID`, `BankID`, `AccountNo` |
| `VS_MedicalAccountLine` | 0 | third-party payer allocation: `CreditCompCurr`, `DebitCompCurr`, `AppliedPercent`, links to invoice/sale lines |
| `VS_MedicalDataProviderAccount` | 0 | provider enrolment identifiers |

There is **no chart of accounts, no journal, no journal lines, no accounting period, no trial balance, no ledger
account balance** anywhere in the 244 objects. `VS_CompanyBankTransfer` is the "transfer" surface: two account ids,
two amounts (source and destination, which is what an FX or fee-bearing transfer needs), a reference and a free-text
actor name.

## What that means for HM7-28 / HM7-29

- **HM7-28 (CompanyModule)** is the company's own standing data plus its bank accounts and cash-book movements. Our
  system already has bank accounts and a full double-entry journal that records deposits, withdrawals, transfers and
  their effect on liabilities and revenue — i.e. we hold *more* accounting than the original, but we do **not** hold
  the company profile (legal name, tax id, commercial registration, default tax, reporting currency) as a surface.
- **HM7-29 (CompanyModule_Transfer)** is account-to-account movement with source/destination amounts and a
  free-text "transferred by". Our transfer writes both legs atomically through a cash-in-transit account and is
  reconciled; it lacks the per-side amount (FX/fee) and the textual actor field.

## Consequence, stated plainly

The v35 general ledger is an **approved enhancement**, not a reconstruction of HM7 accounting: the original has no
double-entry model to match. That is why both parity rows stay **PARTIAL** — and the remaining half of each row is now
specific and small rather than vague:

| row | held | outstanding |
|---|---|---|
| `CompanyModule` | bank accounts with derived balances, deposits/withdrawals/fees, supplier and patient money flows, a double-entry ledger (enhancement) | company profile surface (legal name, tax ids, registration, default tax, reporting currency), bank master with SWIFT, cash-book listing per bank account |
| `CompanyModule_Transfer` | atomic two-leg transfer, reconciled through cash-in-transit, audited | per-side amounts (source/destination) for FX or fee-bearing transfers, free-text "transferred by", transfer listing in the cash book |

## Correction carried into the matrix

Before this inspection the two rows described their gap as "no accounting", and the GL was recorded as if it
partly *were* the original feature. The `vh`/`gap` text now says what is actually true: the enhancement exists and is
verified, the original surfaces are the company profile and the cash book, and those are what remain.

## UI permission evidence for the same conclusion

`VS_GroupUIPermission` (2,475 rows) is the reference's menu/screen permission matrix. The rows whose keys mention the
company, banking or transfers are the executable confirmation that this module is a *company cash book*, and they also
enumerate what the module contains beyond the profile:

| permission key | what it implies |
|---|---|
| `ERP_CompanyModule_Access` | the module itself is a screen |
| `ERP_CompanyModule_BOMs` | bill-of-materials maintenance inside the company module |
| `ERP_CompanyModule_Recipes` | recipe maintenance (compounded items) |
| `CompanyModule_InitialStock_Edit` | opening stock is edited from this module, not from purchasing |
| `ERP_CompanyModule_Transfer_Create` / `_Edit` / `_Delete` | transfers are created, **edited and deleted** — the one place the reference reverses a money movement by deleting it |
| `Base_ReportsCompanyModule_Access` | company reports are their own permission |
| `ERP_BankingModule_Access` | banking is a separate module from the company one |

Consequences recorded in the parity matrix: `CompanyModule` stays PARTIAL because BOMs, recipes, the initial-stock edit
and the company reports are not reproduced; `CompanyModule_Transfer` stays PARTIAL for a deliberate reason — the
reference edits and deletes transfers, and this system keeps money movements append-only, so the absence is a recorded
divergence rather than an oversight.

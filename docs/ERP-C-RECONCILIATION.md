# ERP C — reference reconciliation

Build `0680004de9bf2c12` preserved; this batch changes no shipped behaviour except tightening one permission. It
examines what Banking, Purchasing and Sales already do against the reference's table and permission evidence, corrects
the records, and classifies the deliberate divergences by their business outcome.

Sources: `VS_GroupUIPermission` keys `ERP_BankingModule_*`, `ERP_PurchasesModule_*`, `ERP_SalesModule_*`; the reference
tables `VS_Supplier*`, `VS_Item*`, `VS_PriceList*`; and the code that actually ships (`server/banking.mjs`,
`procurement.mjs`, `payables.mjs`, `finance.mjs`, `insurance.mjs`).

## What the reference contains, and what we have

| surface | reference permissions | what ships here | evidence |
|---|---|---|---|
| BankingModule | `ERP_BankingModule_Access` | accounts with kinds and balances, postings, fees, transfers, manual statement reference on reconcile, cash position, patient-payment deposit | FIN-01, FIN-02 |
| PurchasesModule | `_Access`, `_Create` | suppliers with terms, POs, goods receipts comparing ordered vs delivered, three-way match, approval | supplierreturn |
| PurchasesModule_Orders | `_Create/_Edit/_Delete` | draft → ordered → partially/fully received, with comparison | supplierreturn |
| PurchasesModule_Invoices | `_Create/_Edit/_Delete` | supplier invoice matched to order **and** receipt, approval, outstanding, credits | suppliercredit |
| PurchasesModule_Payments | `_Create/_Edit/_Delete` | `paySupplier` with allocations exists; **no packaged run exercises it**, so it is not claimed | — |
| SalesModule | `_Access`, `_Create`, `_AccessDashboard`, `_AccessTodayTransactionsOnly` | patient billing: invoices from lines or tariffs, payments, refunds, credit notes, voids, shift takings | GUI-05 |
| SalesModule_Invoices | `_Create`, `_BuildCustomClaims`, `_Set*Adjustments` | numbered invoices, tariff-backed lines, voids, credit notes, company default tax | GUI-05 |
| SalesModule_Invoices_Change | `_Change_InvoiceUnitPrice/_Tax/_Discount/_No/_Series`, `_Delete` | **void + credit note + reissue** — no destructive edit | GUI-05 |
| SalesModule_Payments | `_Create/_Edit/_Delete` | part payment, settlement, refund against a named payment with reason, reversal, shift summary | GUI-05 |
| SalesModule_Copayers | `_Create` | insurance plans with per-item percent/cap, members, claims and adjudication exist in code | — |
| SalesModule_Receipts | `_Create/_Edit/_Delete`, `_Change_Receipt*` | **no receipt document**; a payment is recorded against its invoice | — |

## Classification decisions

- **PARTIAL** for Banking, Purchases (module/orders/invoices), Sales, Sales invoices, Sales payments: the capability
  exists and is exercised by a packaged run, with a written remaining difference (no statement import, no requisition
  chain, no POS dashboard, no drawer reconciliation screen).
- **MISSING kept** for `PurchasesModule_Payments` and `SalesModule_Copayers`: code exists but no packaged run proves it,
  and claiming either would be exactly the inflation this reconciliation exists to prevent.
- **MISSING kept** for `SalesModule_Receipts` and `_Receipts_Change`: the reference issues receipts as their own
  documents with their own series. Ours does not, and no wording makes a payment row into a receipt.

## Divergence assessed as ENHANCED — HM7-40, invoice change

The reference lets an operator change an invoice's unit price, tax, discount, number and series, and delete invoices
outright (`ERP_SalesModule_Invoices_Change_*`, `_Delete`). This system refuses destructive editing: a wrong invoice is
**voided**, a **credit note** carries the correction and the reason, and a replacement is issued. The patient is billed
the corrected amount — the same business outcome — while the original number, its lines, the reason and both ledger
entries remain. That is superior to a delete that leaves no trace, which is the approved ENHANCED test, so
`SalesModule_Invoices_Change` is **ENHANCED** and requirement **HM7-40 is accepted** on that basis, with `GUI-05`
(credit note, refund, conflict handling) as the packaged evidence. Recorded on the requirement as
`acceptance_basis`, so the decision can be argued with rather than buried.

No other divergence qualifies: HM7-29's transfer edit/delete has no compensating workflow here (an opposite transfer
would be unattributed), so it stays PARTIAL rather than being dressed up as an enhancement.

## Pharmacist authorisation tightened

The verification route required `stock.manage`, which meant a hospital manager could release a controlled drug. A
distinct clinical permission now exists:

- `pharmacy.verify` is held by **physician only**;
- `stock.manage` is held by physician and admin — the admin no longer passes;
- asserted in `medical-a-test`: admin `403`, nurse `403`, physician `200`.

## Result

Parity **36.6 % (24.5/67)** — MATCHED 5 · PARTIAL 31 · MISSING 27 · ENHANCED 4. ERP module weighted **41 %**.
Original backlog: HM7-40 accepted, so 58 outstanding and 58 = 58 reconciled. Nothing was rebuilt, and no ERP row was
moved without a packaged run behind it.

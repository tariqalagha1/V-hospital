# ERP reconciliation — what the code actually contains

The ERP rows in `docs/original-requirements.json` were written when almost nothing ERP-shaped existed, and several
of them still say "no banking", "no purchasing" or "no stock". That prose is now false. This file records, row by row,
what the tree contains, and moves a row to **in_progress** only where code exists that a graphical verification could
pass. Nothing here is accepted: acceptance needs packaged evidence, which none of these rows has yet.

Inspected: `db/schema/*.sql` (v30), `server/*.mjs`, `desktop/verify.cjs` scenarios.

## Rows whose stated gap is stale — implementation exists, evidence pending

| ID | Requirement | What exists now | Status |
|---|---|---|---|
| HM7-30 | BankingModule | v26 `bank_account`, `bank_transaction` (append-only), `bank_reconciliation`; `server/banking.mjs`; Banking workspace with deposit / withdrawal / fee / transfer and per-entry reconcile; `FIN-01`/`FIN-02` accepted correctively and the `banking`/`deposits` scenarios re-run on every build | in_progress |
| HM7-32 | PurchasesModule | v20 suppliers, purchase orders, goods receipts that move stock through `stock.mjs`; `server/procurement.mjs`; Procurement workspace | in_progress |
| HM7-33 | PurchasesModule_Invoices | v27 `supplier_invoice` (unique per supplier + number), three-way match verdict per line | in_progress |
| HM7-34 | PurchasesModule_Orders | v20 purchase order + line tables and the receive transition | in_progress |
| HM7-35 | PurchasesModule_Payments | v27 `supplier_payment` with `idempotency_key` and `supplier_payment_allocation`, paying through `banking.postTransaction` | in_progress |

## Rows whose gap is real

| ID | Requirement | Evidence of absence | Status |
|---|---|---|---|
| HM7-28 | CompanyModule (accounting) | no `gl_account`, `journal_entry`, `journal_line` or period table in any migration; no trial balance or posting rule anywhere in `server/` | open |
| HM7-29 | CompanyModule_Transfer (inter-company) | same: no second company, no inter-company clearing account | open |
| HM7-31 | InitialStock | stock moves through `stock_movement`, but there is no stock-take document (counted vs expected, variance, posting) and `stock_batch` carries no cost, so no valuation | open |
| HM7-36 | PurchasesModule_Returns | no `supplier_return` table, no return path in `server/payables.mjs` or `server/procurement.mjs` | open |
| HM7-37 | SalesModule | optical retail (v23) sells frames/lenses but there is no general sales module | open |
| HM7-38 | SalesModule_Copayers | no `copay` table; `server/insurance.mjs` (v15) models plans, members and claims — not copayment splits per line | open |
| HM7-39 | SalesModule_Invoices | tariffs exist in `price_item`; tax, multi-currency and a printed invoice layout do not (`tax_rate` absent from every migration) | open |
| HM7-40 | SalesModule_Invoices_Change | `credit_note` stores an amount and a reason, not per-line changes; no approval workflow | open |
| HM7-41 | SalesModule_Payments | refunds and reversals exist (v12, v26) but there is no cash-drawer or shift reconciliation document | open |
| HM7-42 | SalesModule_Receipts | `payment` rows exist; there is no receipt number series and no receipt document (a report template can print one, but no series backs it) | open |
| HM7-43 | SalesModule_Receipts_Change | no receipt to change, therefore no change path | open |

## Adjacent correction

`Messaging/MessagingModule` says "no transport yet". `server/hl7/` and `server/mllp.mjs` exist, so the row's
*gap* text is stale even though the row's **status stays MISSING**: scaffolding is not a verified interface-engine
flow, and no scenario exercises an inbound or outbound message. Gap corrected, status unchanged.

## Order of work

1. **HM7-31 InitialStock** — first genuinely actionable ERP row: it depends only on stock, which exists, and it is
   the prerequisite for costing the purchases rows already in progress.
2. **HM7-36 supplier returns** — completes the purchases cluster alongside rows already in progress.
3. **HM7-28/29 accounting** — needs a chart-of-accounts and period decision (an owner-facing design choice), so it is
   not started by inventing one.
4. Sales cluster (HM7-37…43) after accounting, because receipts and credit notes without a ledger become a second
   book of accounts.

### Supplier credit memos — implemented (AP), now posted by the ledger

The return already recorded its value with `credit_state='open'` because there was no ledger to credit. The owner
decision was to implement the **AP credit memo** now and not wait for the general ledger. That is what v33 does: the
credit is its own append-only document tied one-for-one to the return, it draws down against supplier invoices, and a
refund is a separately authorised deposit. When the GL arrives it must post from these documents — the credit carries
its own identity (`supplier_credit.id`, `number`, `return_id`) and its allocations carry invoice and amount — so the
ledger can recognise each credit exactly once instead of re-deriving it from returns.

Still open here, and recorded as such: the original HM7 credit-note screen and printed credit note, the GL posting
itself (HM7-28/29 configurable double-entry), and supplier-credit ageing in the original payables reports.

### The general ledger (v35) and what it does not claim

Accounting now exists: a synthetic chart of accounts, monthly periods that close, balanced journals, reversals as
new journals, a trial balance, an income statement, a balance sheet, editable event mappings, a controlled opening
with a cutoff, and live reconciliations of A/R, A/P, banking and inventory. Receivables, payables, banking, supplier
credits and stock all post through one posting service keyed on the document, so nothing is counted twice and a
failed posting rolls the document back with it.

What is deliberately **not** claimed: the original company-module screens, their printed statements and the reference
system's own account taxonomy have not been compared, so the parity rows are PARTIAL rather than MATCHED and the two
requirements stay open with that gap recorded. The chart ships with generic defaults; a hospital's production account
mapping is owner configuration, and no hospital-specific policy was invented.

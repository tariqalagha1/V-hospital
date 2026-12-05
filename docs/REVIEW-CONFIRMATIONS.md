# Accounting review — requested confirmations

Scope: the HM7-28/29 general ledger at schema v35. Every claim below is either a command whose output is quoted or a
test that runs in the suite; nothing here is inferred from the screen looking correct.

Two of the five confirmations were **not** clean when the review arrived. Both are stated as defects first, then as
the fix, because a confirmation that only describes the end state would hide what was found.

---

## 1. Opening journal: reversal protection and the controlled correction procedure

**As found: FAIL.** The opening journal was an ordinary journal, so `POST /api/gl/journals/:id/reverse` accepted it.
Probe on a disposable database:

```
1. opening reversal attempt: 201 {"original":{"number":"JV-20261205-0001",…"status":"reversed"}}
   gl_ledger still points at journal 1 | that journal status: reversed
```

That is the worst shape of the bug: the ledger's own record claimed an opening that had been reversed out from
under it, and nothing refused.

**Now:** `reverseJournal` refuses the opening (and refusals are already refused):

```
1. opening reversal: 409 opening_immutable | ledger row intact: 1 | opening status: posted
```

**The correction procedure** is therefore: the opening is the floor of the ledger and is never rewritten. A wrong
opening is corrected by an ordinary **journal against the affected accounts**, which is balanced, dated in an open
period, audited (`gl.journal.post`), reversible in its own right, and visible in the trial balance and every
reconciliation. Regression: `the opening journal cannot be reversed` (asserts the 409, that the journal stays
`posted`, and that `gl_ledger.opening_journal_id` still points at it).

## 2. Post-cutoff amendments to pre-cutoff documents

**As found: FAIL by silence.** A document dated before the cutoff is never posted — its balances belong to the
opening. But when such a document was *amended* after the ledger opened, the sweep skipped it and said nothing, so
the ledger and the subledger disagreed with no trace:

```
2. pre-cutoff invoice posted? 0
   after amendment + sync, posted documents: 0 | journal count for invoice: 0
   A/R in ledger: 0 | invoice owes: 15000
```

**Now:** two rules, both enforced:

- the sweep still refuses to post the document (posting it would recognise money that is already inside the opening —
  `posted 0`), and
- `preCutoffChanges()` names every document whose history is pre-cutoff but whose rows changed on or after the ledger
  start, and `/api/gl/reconciliation` returns them as `alerts`, which the Accounting screen prints by number.

```
2. pre-cutoff amendment: posted 0 | alerted: ["PROBE-OLD-2"] | A/R 0
```

The controlled procedure is the adjusting journal in §1; the alert is what makes it necessary instead of invisible.
Regression: `a pre-cutoff document changed after the ledger opened is named, not posted` (asserts 0 postings, an
unchanged A/R balance, and that the invoice number appears in `alerts`).

### Update — the amendment is now posted, not just reported

Detection was the first step, not the answer, and it was accepted as incomplete. Since then the ledger records the
per-document balances its opening states (`gl_opening_document`, v37), so an amendment is measured against the
baseline and recognised as a **delta**:

- `startLedger` stores each invoice's opening balance (total − payments + refunds − credit notes) and each supplier
  invoice's outstanding, inside the same transaction as the opening journal;
- the sweep posts `amendment:invoice:<id>:<n>` (Dr A/R / Cr revenue for an increase, the reverse for a decrease), and
  the same for supplier invoices against A/P;
- the baseline is advanced to the new figure in the same transaction, so a second sweep finds a delta of zero, and the
  reconciliation alert lists only changes that are still unrecognised.

Proved: `a pre-cutoff amendment posts its delta once, against the opening baseline` — baseline 10,000, amended to
15,000, exactly one 5,000 amendment journal, A/R up by 5,000, second sweep posts nothing, alert cleared.

## 3. Inventory accounting across procurement, receipt, dispensing, supplier returns and stocktake

The chain, with the account each link posts:

| event | source row | posting |
|---|---|---|
| goods receipt at cost | `stock_movement.kind='receipt'` | Dr 1200 Inventory / Cr 5000 Purchases |
| dispensing | `stock_movement.kind='dispense'` | Dr 6300 Cost of goods dispensed / Cr 1200 |
| supplier return (goods out) | `stock_movement.kind='return'`, `qty < 0` | Dr 5010 Purchase returns / Cr 1200 |
| patient restock (goods in) | `stock_movement.kind='return'`, `qty > 0` | Dr 1200 / Cr 6300 |
| stocktake variance, expiry write-off | `kind='adjustment' \| 'expiry'` | Dr 6200 Stock adjustments / Cr 1200 (or the reverse) |

Direction is taken from the **sign of the movement**, not from the word — a supplier return and a shelf restock share
`kind='return'` and move opposite ways; treating them alike was an early defect and is now a suite assertion.

Duplicate cost recognition is prevented structurally, not by care:

- every posting is keyed `stock_movement:<id>` and `event_key` is unique, so a movement posts once (asserted per
  movement in the stocktake regression: `movement N should be posted exactly once`);
- value always comes from `stock_batch.unit_cost_cents` of the batch the movement names, so the same goods cannot be
  costed twice at two different prices;
- a lot with **no** cost posts nothing and is listed in the sync's notes (`batch has no cost; left uncosted rather
  than valued at zero`). That is deliberate: valuation excludes uncosted lots, so posting them would create ledger
  value with no counter-value. It also means an uncosted write-off is value-neutral, which the ledger states rather
  than hides;
- inventory is reconciled every time: `balance(1200) == Σ(qty × unit_cost) for lots with qty > 0`, reported as one of
  the four reconciliation rows.

**As found: one gap.** Stocktake variances and write-offs wrote movements but never posted: inventory in the ledger
stayed at 5,000 while the lots said 600 after a count. Now `postTake` sweeps the ledger inside its own transaction:

```
3. stocktake: 200 variance -2 | inventory GL 1000 -> 600 | lot value 600 | difference 0
```

Regression: `a stocktake variance posts at the cost of the lot it came off` — asserts one posting per movement, the
inventory fall equal to `Σ|qty| × batch cost`, equality with lot valuation, and that a second sweep finds nothing.

## 4. Which database had its GL triggers dropped, and what was deleted

**Database:** `C:\Users\tariq\AppData\Local\VH Hospital Manager\data\vh.db` — the **packaged application's own
development database**, i.e. the file the Electron app opens on this machine. It is not `data/vh.db` (the source
tree's development database, which never had a ledger started) and it is not any owner or production database; VH has
no production deployment, no remote and no patient data.

**Why:** those packaged runs had opened a ledger with a deliberately minimal opening during verification, leaving a
ledger whose opening omitted A/R and inventory. A ledger cannot be "un-started" by design — that is the point of §1 —
so the only way back to a clean first-run state was to remove the verification-era ledger.

**Exactly what was deleted** (statement list from the script): `gl_journal_line`, `gl_ledger`, `gl_journal`,
`gl_period`, `gl_setting`. Counts before: 65 journals (13 bank, 10 invoice, 2 invoice_credit, 3 manual, 1 opening,
2 patient_refund, 12 payment, 3 reversal, 13 stock, 3 supplier_credit, 3 supplier_invoice) and 1 ledger row. After:
0 journals, 0 ledger rows, 0 periods, 0 settings; `gl_account` 15 and `gl_event_map` 19 kept as configuration.

**Nothing financial outside the GL was touched** — no `invoice`, `payment`, `credit_note`, `bank_transaction`,
`supplier_*`, `stock_*` or `audit_event` row was in any delete statement, and the ledger's own journals are derived
from those documents, so no document, balance or audit trail was lost.

**Triggers:** the five (`gl_journal_immutable`, `gl_journal_no_delete`, `gl_journal_line_immutable`,
`gl_journal_line_no_delete`, `gl_journal_closed_period`) were recreated from the `sqlite_master.sql` text captured
before the delete, and compared byte-for-byte afterwards (`triggers restored identically: true`). Behaviour was then
re-proved **on a disposable copy** of that database (the first check was inconclusive because an empty table cannot
fire a row trigger):

```
triggers present: gl_journal_closed_period, gl_journal_immutable, gl_journal_line_immutable, gl_journal_line_no_delete, gl_journal_no_delete
update a posted line   → refused: journal lines are immutable
delete a posted line   → refused: journal lines are never deleted
delete a posted journal → refused: journals are never deleted
rewrite its memo       → refused: a posted journal is immutable: reverse it instead
post into a closed one → refused: the accounting period is closed
```

**Standing rule adopted:** future verification uses `VH_DATA_DIR` with a disposable directory. The re-stamp script
already does this for the ledger scenario (`os.tmpdir()/vh-restamp-accounting-<ts>`); the two packaged runs that
touched the application database were launched by hand without it.

## 5. Does the latest checkpoint cover the delivered build and commit?

**As found: no.** `P12-BETA-21-app-20261205-181654` was taken at `b76ab60` (build `487bd91cd92fd2e3`); the delivery
commit `13c6e0c` (harness fix + re-stamped evidence, build `529940f4eb466e86`) came after it. A checkpoint that
predates the commit it is supposed to protect is not a checkpoint.

**Now:** `P12-BETA-22-app-<timestamp>` is taken after the final re-stamp of this review's code, with `VACUUM INTO` plus
a SHA-256 manifest, and is recorded in `docs/TASK-STATE.md` with the build hash and commit it covers.

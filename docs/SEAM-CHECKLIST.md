# Integration seam checklist

Every defect that reached packaging in the ledger work was a seam defect: two modules agreeing on paper and
disagreeing in the database. This list is the review gate for any change that connects one module's rows to another
module's rows (documents → ledger, stock → ledger, payments → banking, returns → payables, transfers → banking).

Run it **before** the packaged scenario, and record the answers in the pull/commit note. It is a checklist, not a
framework: five questions, each with the test that answers it.

## 1. Double recognition — can the same economic event post twice?

Ask: does any other path post the same money, stock or liability? Then assert the *combined* effect, not each side:
post the payment and bank the deposit and check A/R once; approve the invoice and receive the goods and check
inventory once.

Caught by this: payment + deposit both crediting A/R; supplier payment's withdrawal posting a second bank entry;
a receipt capitalising cost that the invoice already booked.

## 2. Direction and sign — does the code know which way the goods or money went?

Ask: is the direction carried by a property I actually read (sign of a movement, source vs destination account), or
by a *name* that two different flows share? Then assert both directions explicitly.

Caught by this: `stock_movement.kind='return'` covering both a supplier return (goods out) and a patient restock
(goods in).

## 3. Idempotency — what happens on the second identical call?

Ask: is there a stable key derived from the document, is it unique in the database, and does a *different* payload
under the same key conflict rather than replay? Then call it twice and once more concurrently.

Caught by this: an invoice delta that re-posted its full total on every sweep because it summed the whole journal
instead of the receivable account.

## 4. Cutoff and history — what happens to documents that predate the ledger/period?

Ask: which date decides membership (created, posted, amended), what happens to a change *after* the boundary, and
does the system say so? A silent skip is a defect even when posting would be wrong.

Caught by this: post-cutoff amendments to pre-cutoff invoices being dropped without trace.

## 5. Reversal and immutability — can a posted record be edited, deleted, or undone?

Ask: is there a trigger, a permission and an audit row for each of those three, and is the sanctioned correction a
*new* record naming the original (never an edit)? Then attempt all three and read the refusals.

Caught by this: the opening journal being reversible, leaving the ledger's own record pointing at a reversed journal.

## Recording

For each seam touched, the commit note states: the two sides, the direction property, the idempotency key, the
cutoff rule, and the reversal path — plus the test names that prove each. If any answer is "not applicable", say why.

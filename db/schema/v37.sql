-- v37 — the opening's per-document baselines.
--
-- An opening balance states totals. When a document that those totals include is amended after the ledger opens, the
-- change has to be recognised as a *movement from the baseline*, not by posting the document again (which would
-- double-count history) and not by ignoring it (which is what a reconciliation alert alone does: it reports the
-- disagreement without resolving it). Storing the baseline per document is what makes the delta computable.

create table gl_opening_document (
  kind text not null check (kind in ('invoice', 'supplier_invoice')),
  doc_id text not null,
  amount_cents integer not null,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  primary key (kind, doc_id)
);

-- Supplier credit memos (AP): a return that reduces what we owe, not cash coming back.
--
-- The credit is its own document with its own number. It references the supplier return it came from one
-- for one, so the same return cannot produce a second credit, and it is allocated against supplier invoices
-- through an append-only allocation trail. Nothing here touches the bank: only an explicitly authorised
-- supplier refund moves money, and that refund reduces the unapplied balance of the credit.
--
-- Amounts are whole cents. `applied` is never stored — it is the sum of the allocations and refunds, so a
-- balance cannot drift from its own history.

create table supplier_credit (
  id integer primary key autoincrement,
  supplier_id integer not null references supplier(id),
  return_id integer unique references supplier_return(id),
  number text not null unique,
  amount_cents integer not null check (amount_cents > 0),
  currency text not null default 'SAR',
  reason text not null,
  idempotency_key text unique,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  created_by integer references app_user(id)
);
create index supplier_credit_supplier on supplier_credit(supplier_id);

create table supplier_credit_allocation (
  id integer primary key autoincrement,
  credit_id integer not null references supplier_credit(id),
  invoice_id integer not null references supplier_invoice(id),
  amount_cents integer not null check (amount_cents > 0),
  allocated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor_id integer references app_user(id)
);
-- no unique (credit, invoice) pair: an invoice may be settled in more than one draw (a 600 then a 400 against a
-- 1000 credit), and the caps — never more than the credit's unapplied balance, never more than the invoice's
-- outstanding — are what make a duplicate impossible rather than a schema constraint that blocks a legitimate
-- second draw.
create index supplier_credit_allocation_invoice on supplier_credit_allocation(invoice_id);

create table supplier_credit_refund (
  id integer primary key autoincrement,
  credit_id integer not null references supplier_credit(id),
  account_id integer not null references bank_account(id),
  amount_cents integer not null check (amount_cents > 0),
  reference text,
  refunded_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor_id integer references app_user(id)
);
create index supplier_credit_refund_credit on supplier_credit_refund(credit_id);

-- Append-only: a credit memo and its allocations are a record of what happened, not a form to edit.
create trigger supplier_credit_no_update before update on supplier_credit
begin select raise(abort, 'a supplier credit is append-only'); end;
create trigger supplier_credit_no_delete before delete on supplier_credit
begin select raise(abort, 'a supplier credit is append-only'); end;
create trigger supplier_credit_allocation_no_update before update on supplier_credit_allocation
begin select raise(abort, 'a supplier credit allocation is append-only'); end;
create trigger supplier_credit_allocation_no_delete before delete on supplier_credit_allocation
begin select raise(abort, 'a supplier credit allocation is append-only'); end;
create trigger supplier_credit_refund_no_update before update on supplier_credit_refund
begin select raise(abort, 'a supplier refund is append-only'); end;
create trigger supplier_credit_refund_no_delete before delete on supplier_credit_refund
begin select raise(abort, 'a supplier refund is append-only'); end;

-- VH schema v26 — banking.
--
-- A bank account holds money; a bank transaction moves it. The ledger is the truth and the balance is
-- derived, never stored, so it cannot drift from its own history. Transactions are append-only: a
-- mistake is corrected by a reversing entry, not by editing the past. Reconciliation is recorded in its
-- own table so the ledger itself stays immutable.

create table if not exists bank_account (
  id                   integer primary key autoincrement,
  name                 text not null unique,
  kind                 text not null default 'bank' check (kind in ('cash', 'bank', 'card', 'mobile')),
  currency             text not null default 'SAR',
  opening_balance_cents integer not null default 0,
  active               integer not null default 1 check (active in (0, 1)),
  created_at           text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists bank_transaction (
  id            integer primary key autoincrement,
  account_id    integer not null references bank_account(id),
  at            text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  kind          text not null check (kind in ('deposit', 'withdrawal', 'transfer_in', 'transfer_out', 'fee', 'refund')),
  amount_cents  integer not null check (amount_cents > 0),   -- always positive; kind carries direction
  reference     text,
  payment_id    integer references payment(id),              -- when the money came from a patient payment
  invoice_id    integer references invoice(id),
  note          text,
  actor_id      integer references app_user(id),
  -- the two accounts of a transfer must both be named by the pair written by the service
  created_at    text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index if not exists ix_bank_tx_account on bank_transaction(account_id, at desc);
create index if not exists ix_bank_tx_payment on bank_transaction(payment_id);

create trigger if not exists bank_transaction_no_update
before update on bank_transaction
begin
  select raise(abort, 'bank_transaction is append-only; post a reversing entry');
end;

create trigger if not exists bank_transaction_no_delete
before delete on bank_transaction
begin
  select raise(abort, 'bank_transaction is append-only; post a reversing entry');
end;

create table if not exists bank_reconciliation (
  id             integer primary key autoincrement,
  transaction_id integer not null unique references bank_transaction(id),
  statement_ref  text not null,
  reconciled_at  text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor_id       integer references app_user(id)
);
create index if not exists ix_bank_recon on bank_reconciliation(transaction_id);

create trigger if not exists bank_reconciliation_no_update
before update on bank_reconciliation
begin
  select raise(abort, 'bank_reconciliation is append-only');
end;

create trigger if not exists bank_reconciliation_no_delete
before delete on bank_reconciliation
begin
  select raise(abort, 'bank_reconciliation is append-only');
end;

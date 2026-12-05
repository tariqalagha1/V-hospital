-- v35 — General ledger: chart of accounts, periods, journals, exactly-once posting.
--
-- The ledger is the only place a rupee of revenue or cost is recognised twice or not at all, so the tables are
-- deliberately narrow and the guarantees live in the database as well as in the service: a journal may not be
-- edited once posted, a posted journal cannot be deleted, and no journal may enter a closed period.

-- a bank line now names the document that caused it, so the ledger can post the document once and not also
-- post the movement it produced (a patient payment and its deposit are one economic event, not two)
alter table bank_transaction add column source_kind text;
alter table bank_transaction add column source_id integer;

create table gl_account (
  code text primary key,
  name text not null,
  type text not null check (type in ('asset','liability','equity','income','expense')),
  normal_side text not null check (normal_side in ('debit','credit')),
  synthetic integer not null default 0,
  active integer not null default 1
);

create table gl_period (
  id integer primary key autoincrement,
  code text not null unique,
  starts_on text not null,
  ends_on text not null,
  status text not null default 'open' check (status in ('open','closed')),
  closed_by integer references app_user(id),
  closed_at text
);

create table gl_journal (
  id integer primary key autoincrement,
  number text not null unique,
  period_id integer not null references gl_period(id),
  entry_date text not null,
  memo text not null,
  source_kind text not null,
  source_id text,
  event_key text not null unique,
  status text not null default 'posted' check (status in ('posted','reversed')),
  reversal_of integer references gl_journal(id),
  posted_by integer references app_user(id),
  posted_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index gl_journal_period on gl_journal(period_id);
create index gl_journal_source on gl_journal(source_kind, source_id);

create table gl_journal_line (
  id integer primary key autoincrement,
  journal_id integer not null references gl_journal(id),
  account_code text not null references gl_account(code),
  debit_cents integer not null default 0 check (debit_cents >= 0),
  credit_cents integer not null default 0 check (credit_cents >= 0),
  memo text,
  -- one side only: a line that is both debit and credit is a line nobody can read
  check ((debit_cents > 0 and credit_cents = 0) or (credit_cents > 0 and debit_cents = 0))
);
create index gl_journal_line_journal on gl_journal_line(journal_id);
create index gl_journal_line_account on gl_journal_line(account_code);

-- the ledger's own record of when it began, and the journal that opened it. Nothing dated before the cutoff is
-- ever posted automatically: historical subledger documents need a reconciliation decision, not a batch job.
-- event kind -> accounts. The chart is configuration: an accountant edits these rows, the code never hard-codes
-- a hospital's policy beyond the generic default
create table gl_event_map (
  kind text primary key,
  debit_code text references gl_account(code),
  credit_code text references gl_account(code),
  description text
);

-- small key/value store for ledger configuration that is per-installation (a bank account's own GL account, for
-- instance). Kept separate from gl_account so renaming an account never means rewriting a setting
create table gl_setting (
  key text primary key,
  value text not null
);

create table gl_ledger (
  id integer primary key check (id = 1),
  cutoff text not null,
  opening_journal_id integer references gl_journal(id),
  reason text not null,
  started_by integer references app_user(id),
  started_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create trigger gl_journal_immutable before update on gl_journal
when old.number <> new.number
  or old.entry_date <> new.entry_date
  or old.memo <> new.memo
  or old.period_id <> new.period_id
  or old.event_key <> new.event_key
  or old.source_kind <> new.source_kind
  or coalesce(old.source_id, '') <> coalesce(new.source_id, '')
  or coalesce(old.reversal_of, 0) <> coalesce(new.reversal_of, 0)
begin
  select raise(abort, 'a posted journal is immutable: reverse it instead');
end;

create trigger gl_journal_no_delete before delete on gl_journal
begin select raise(abort, 'journals are never deleted'); end;

create trigger gl_journal_line_immutable before update on gl_journal_line
begin select raise(abort, 'journal lines are immutable'); end;

create trigger gl_journal_line_no_delete before delete on gl_journal_line
begin select raise(abort, 'journal lines are never deleted'); end;

create trigger gl_journal_closed_period before insert on gl_journal
when (select status from gl_period where id = new.period_id) = 'closed'
begin select raise(abort, 'the accounting period is closed'); end;

create trigger gl_account_code_immutable before update of code on gl_account
begin select raise(abort, 'an account code cannot be renamed'); end;

-- synthetic accounts hold the mapping defaults, so they exist before any configuration
insert into gl_account (code, name, type, normal_side, synthetic) values
  ('1010', 'Undeposited funds',            'asset',     'debit',  0),
  ('1020', 'Cash in transit',              'asset',     'debit',  0),
  ('1100', 'Accounts receivable',          'asset',     'debit',  0),
  ('1200', 'Inventory',                    'asset',     'debit',  0),
  ('2000', 'Accounts payable',             'liability', 'credit', 0),
  ('3900', 'Opening balance equity',       'equity',    'credit', 0),
  ('4000', 'Patient service revenue',      'income',    'credit', 0),
  ('4020', 'Revenue adjustments',          'income',    'debit',  0),
  ('4100', 'Other income',                 'income',    'credit', 0),
  ('5000', 'Purchases',                    'expense',   'debit',  0),
  ('5010', 'Purchase returns',             'expense',   'credit', 0),
  ('6100', 'Sundry expense',               'expense',   'debit',  0),
  ('6200', 'Stock adjustments',            'expense',   'debit',  0),
  ('6300', 'Cost of goods dispensed',      'expense',   'debit',  0);

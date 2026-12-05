-- v36 — the original company module: the company's own record, its bank master, and transfers that carry
-- source and destination amounts.
--
-- The reference installation settles this scope by name: `ERP_CompanyModule_Access`, `ERP_CompanyModule_BOMs`,
-- `ERP_CompanyModule_Recipes`, `CompanyModule_InitialStock_Edit` and `ERP_CompanyModule_Transfer_Create/_Edit/_Delete`
-- are all UI permissions in `VS_GroupUIPermission`, and the data lives in `VS_CompanyAccount`,
-- `VS_CompanyBank`, `VS_CompanyBankAccount` and `VS_CompanyBankTransfer` (AmountSrc, AmountDest, TransferedByText).
-- There is no chart of accounts or journal in that model at all — the general ledger in v35 is an enhancement.

create table company_profile (
  id integer primary key check (id = 1),
  company_name text not null,
  legal_name text,
  tax_id text,
  commercial_registration text,
  phone text,
  fax text,
  email text,
  website text,
  address text,
  city text,
  state text,
  zip text,
  country text,
  default_tax_bp integer not null default 0 check (default_tax_bp between 0 and 10000),
  currency text not null default 'SAR',
  updated_by integer references app_user(id),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table company_bank (
  id integer primary key autoincrement,
  name text not null unique,
  swift text,
  active integer not null default 1
);

-- an operational account now says which bank it is held at, and under what number: the reference keeps these in
-- VS_CompanyBankAccount, separate from the bank itself, and so do we
alter table bank_account add column company_bank_id integer references company_bank(id);
alter table bank_account add column account_no text;

-- a transfer is one movement with two sides, and the reference lets the sides differ (FX, charges, rounding).
-- `transfer_group` ties the two bank lines together so they can be read and reversed as a unit.
alter table bank_transaction add column transfer_group text;
alter table bank_transaction add column amount_src_cents integer;
alter table bank_transaction add column amount_dest_cents integer;
alter table bank_transaction add column transferred_by text;

create index bank_transaction_transfer_group on bank_transaction(transfer_group);

insert into company_profile (id, company_name, legal_name, currency)
values (1, 'Hospital Manager', 'Hospital Manager', 'SAR');

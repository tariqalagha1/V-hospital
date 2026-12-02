-- VH schema v15 — insurance coverage and claims.
--
-- Modelled from HM7's schema (VS_Copayer, VS_CopayerPlan, VS_CopayerPlanItem, VS_CopayerEligibleItem,
-- VS_CopayerPlanMember, VS_PatientClaim, VS_PatientClaimLine) — all of which hold ZERO rows in the
-- demo database, so the workflow below is a design derived from column semantics, not a recovered
-- behaviour. That distinction is recorded in docs/HM7-INSURANCE-DISCOVERY.md.
--
-- Money is integer cents. A claim total is always re-derived from its lines.

create table if not exists insurance_plan (
  id                integer primary key autoincrement,
  payer_name        text not null,
  plan_name         text not null,
  basis             text not null default 'percent'
                    check (basis in ('percent', 'cap', 'fixed')),
  default_percent   integer not null default 0 check (default_percent between 0 and 100),
  default_cap_cents integer not null default 0 check (default_cap_cents >= 0),
  discount_percent  integer not null default 0 check (discount_percent between 0 and 100),
  valid_from        text,
  valid_to          text,
  is_active         integer not null default 1 check (is_active in (0, 1)),
  created_at        text not null,
  unique (payer_name, plan_name)
);

create table if not exists insurance_plan_item (
  id               integer primary key autoincrement,
  plan_id          integer not null references insurance_plan(id) on delete cascade,
  item_code        text not null,
  percent          integer check (percent between 0 and 100),
  cap_cents        integer check (cap_cents >= 0),
  fixed_cents      integer check (fixed_cents >= 0),
  covered          integer not null default 1 check (covered in (0, 1)),
  unique (plan_id, item_code)
);

create table if not exists insurance_member (
  id               integer primary key autoincrement,
  plan_id          integer not null references insurance_plan(id),
  patient_id       integer not null references patient(id),
  member_number    text not null,
  expiry_date      text,
  is_primary       integer not null default 1 check (is_primary in (0, 1)),
  created_at       text not null,
  unique (plan_id, patient_id)
);

create table if not exists claim (
  id                    integer primary key autoincrement,
  patient_id            integer not null references patient(id),
  invoice_id            integer references invoice(id),
  plan_id               integer references insurance_plan(id),
  member_number         text,
  payer_ref             text,
  status                text not null default 'draft'
                        check (status in ('draft', 'submitted', 'approved', 'partially_approved',
                                          'rejected', 'void')),
  total_claimed_cents   integer not null default 0 check (total_claimed_cents >= 0),
  total_approved_cents  integer not null default 0 check (total_approved_cents >= 0),
  patient_share_cents   integer not null default 0 check (patient_share_cents >= 0),
  submitted_at          text,
  decided_at            text,
  version               integer not null default 1,
  created_at            text not null,
  created_by            integer references app_user(id),
  check (total_approved_cents <= total_claimed_cents)
);

create index if not exists ix_claim_patient on claim(patient_id, created_at);
create index if not exists ix_claim_status on claim(status);

-- one live claim per invoice: a re-submission must extend the existing claim, not fork a second one
create unique index if not exists ux_claim_invoice_live
  on claim(invoice_id) where invoice_id is not null and status <> 'void';

create table if not exists claim_line (
  id                   integer primary key autoincrement,
  claim_id             integer not null references claim(id) on delete cascade,
  line_no              integer not null,
  item_code            text not null,
  description          text,
  qty                  integer not null default 1 check (qty > 0),
  claimed_cents        integer not null check (claimed_cents >= 0),
  approved_cents       integer not null default 0 check (approved_cents >= 0),
  patient_share_cents  integer not null default 0 check (patient_share_cents >= 0),
  line_status          text not null default 'pending'
                       check (line_status in ('pending', 'approved', 'partially_approved', 'rejected')),
  message              text,
  check (approved_cents <= claimed_cents),
  check (approved_cents + patient_share_cents = claimed_cents),
  unique (claim_id, line_no)
);

create index if not exists ix_claim_line on claim_line(claim_id, line_no);

create table if not exists claim_event (
  id         integer primary key autoincrement,
  claim_id   integer not null references claim(id),
  kind       text not null,
  note       text,
  at         text not null,
  actor_id   integer references app_user(id)
);

create index if not exists ix_claim_event on claim_event(claim_id, id);

create trigger if not exists claim_event_no_update
before update on claim_event
begin
  select raise(abort, 'claim_event is append-only');
end;

create trigger if not exists claim_event_no_delete
before delete on claim_event
begin
  select raise(abort, 'claim_event is append-only');
end;

-- v39 — Medical B: opening stock (the reference's InitialStock), drug tariffs for dispensing, and the front-desk queue.
--
-- Reference evidence: VS_Item/VS_ItemLocation/VS_ItemLocationPrice (stock is held per location and priced per
-- location) — opening quantities are a one-off statement about stock that already existed, so they are recorded
-- once, with their cost, and never edited; VS_PriceList applied to items, which is what makes a dispensed drug
-- billable at a price rather than at zero; and check-in, which the reference expresses as a patient arriving at a
-- location (VS_PatientManagement + VS_Location) rather than as a table of its own.

create table if not exists stock_opening (
  id integer primary key autoincrement,
  drug_code text not null references drug_catalogue(code),
  lot text not null,
  expires_on text,
  qty integer not null check (qty > 0),
  unit_cost_cents integer not null check (unit_cost_cents >= 0),
  location text,
  note text,
  actor_id integer not null references app_user(id),
  at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
create index if not exists stock_opening_drug on stock_opening (drug_code, at);
create trigger if not exists stock_opening_no_update before update on stock_opening
begin select raise(abort, 'opening stock is a statement of what existed: it is append-only'); end;
create trigger if not exists stock_opening_no_delete before delete on stock_opening
begin select raise(abort, 'opening stock is a statement of what existed: it is append-only'); end;

-- The front-desk queue. One row per arrival, moved through its states; the timestamps are what the waiting-time
-- report is made of, so they are written by the transitions rather than by the client.
create table if not exists checkin (
  id integer primary key autoincrement,
  encounter_id integer not null references encounter(id),
  patient_id integer not null references patient(id),
  queue_no text not null unique,
  status text not null default 'waiting' check (status in ('waiting', 'called', 'in_consultation', 'done', 'left')),
  room text,
  arrived_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  called_at text,
  seen_at text,
  closed_at text,
  actor_id integer not null references app_user(id)
);
create index if not exists checkin_status on checkin (status, arrived_at);
create trigger if not exists checkin_no_delete before delete on checkin
begin select raise(abort, 'a check-in is part of the day''s record and is not deleted'); end;

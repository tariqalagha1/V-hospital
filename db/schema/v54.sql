-- S1-12 (F-12): idempotency records for mandatory posting keys.

create table if not exists idempotency_record (
  scope text not null,
  key text not null,
  actor_id integer,
  request_hash text not null,
  response_status integer not null,
  response_json text not null,
  created_at text not null,
  primary key (scope, key)
);

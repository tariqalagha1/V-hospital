-- VH schema v10 — atomic accession numbering.
--
-- v8 generated accessions as `ACC-<date>-<random 1000..9999>`: 9,000 possible values a day, drawn
-- at random, with a unique index on the column. Under 80 concurrent collectors that collides —
-- the v8 80-worker run lost 4 collections to `UNIQUE constraint failed: specimen.accession`.
--
-- A sequence row per day, bumped with a single upsert…returning, cannot hand the same number to two
-- writers in any process. Same pattern as invoice_sequence (v8) for the same reason.

create table accession_sequence (
  day text primary key,
  seq integer not null
);

-- Seed the counter past whatever the existing specimens already used for today, so the first
-- live accession after this migration does not collide with one created before it.
insert into accession_sequence(day, seq)
select substr(accession, 5, 8),
       max(cast(substr(accession, 14) as integer))
from specimen
where accession like 'ACC-________-_____'
group by substr(accession, 5, 8)
on conflict(day) do update set seq = max(seq, excluded.seq);

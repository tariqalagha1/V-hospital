-- v48 — where a dispensed unit came from, so a return can go back there.
--
-- Without this the return path had to assume the main store: a ward dispense restocked to MAIN, which inflated the main
-- balance and quietly shrank the ward's. The column is nullable because historical allocation rows were written before the
-- location split existed; a null location means "the main store", which is exactly what those rows assumed.

alter table dispense_batch add column location_id integer;

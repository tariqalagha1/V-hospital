# Phase 6 — HL7 v2 inbound, and the blocking defect it exposed

Executed under VH-RECON-003 §C3. Parity moved from 16.4% to **17.2%**.

## What was built

| Piece | File | Notes |
|---|---|---|
| v2 parser | `server/hl7/parser.mjs` | segments, fields, components, repetitions, HL7 escapes, timestamps |
| Ingestion | `server/hl7/ingest.mjs` | ADT^A01/A04/A08, ORM^O01, ORU^R01; validation; ACK generation; duplicate control |
| MLLP transport | `server/mllp.mjs` | `VT … FS CR` framing, multi-message connections, size cap, idle timeout |
| Schema | `db/schema/v5.sql` | `hl7_inbound` keyed by MSH-10, `clinical_order.external_ref`, non-login `system.hl7` account |
| Wiring | `start.mjs` | opt-in listener on `VH_MLLP_PORT` (default off) |
| Suite | `test/hl7-test.mjs` | **20/20** |

### Behaviour, as verified

* **ADT^A08** creates a patient from PID-3/5/7/8, or updates the existing one by MRN — never a
  duplicate row.
* **Duplicate protection**: a replayed MSH-10 is acknowledged `AA` (so the sender stops retrying)
  but not applied; `hl7_inbound.duplicates` increments and `hl7.duplicate` is audited.
* **ORM^O01** creates an order keyed by ORC-2/OBR-2 `external_ref`, attached to the patient's open
  encounter (creating one if needed). An unknown MRN is **rejected `AE`** — the interface never
  invents a patient.
* **ORU^R01** finds the order by `external_ref`, auto-creates it if the result is unsolicited,
  creates the specimen the lab implies, and applies OBX values: `NM`→numeric, `H/L/HH/LL`→
  high/low/critical, `OBX-11=F`→final (order becomes `resulted`).
* **Validation rejects** with `AR`/`AE`: no MSH, missing MSH-10, missing MSH-12, version outside
  2.3–2.7, unsupported message type, ORU without OBX.
* **MLLP**: framed ACKs, several messages per socket, a frame split across TCP writes is
  reassembled, and an oversized message is refused with an `AR` ACK and the socket closed.

Every inbound message is stored once, with raw text, outcome, error and the rows it touched, and
each outcome is audited (`hl7.processed`, `hl7.rejected`, `hl7.duplicate`).

## Bugs found in my own work

1. **The classic HL7 off-by-one.** `field(segment, n)` used `fields[n-1]` for every segment, which
   is only correct for MSH (where MSH-1 *is* the separator). Every `PID-3`, `OBR-4`, `OBX-5` read
   was shifted by one, so the whole suite failed with "PID-3 patient identifier is required". The
   accessor now branches on the segment id, and the comment says why.
2. **`addResult` could never produce an `amended` result.** It threw `409 already_resulted`
   whenever the order was resultado, even though the schema has an `amended` status and
   `supersedes_id`. A corrected value is now accepted as an amendment; an *identical*
   re-submission is refused as `duplicate_result`. The orders suite was updated to prove both.
3. Four of my own test bugs (an escape sequence written without its closing `\`, a mangled
   `replace()` that deleted the field under test, a corpus count that assumed rejected messages
   with no control id could be stored, and a patch that injected a literal newline into a string
   literal — repaired by line index).

## Performance defect found while measuring (PERF-01)

`verifyPassword` ran `scryptSync`, at ~1.25 s per hash on this CPU: **every sign-in blocked the
entire server**. Now async on the libuv pool.

| | before | after | budget |
|---|---|---|---|
| sign-in | 1217–1726 ms | **258–361 ms** | ≤ 2000 ms |
| read during sign-in | blocked | **4 ms** (max 16) | ≤ 150 ms |

Full suite runtime fell from ~500 s to ~90 s as a side effect. `docs/PERF.md` records the method;
`npm run perf` reproduces it and fails if a budget is missed.

## Parity after this phase

**17.2%** (11.5 / 67). HL7 moved `MISSING → PARTIAL`: inbound only, no outbound messaging, no
Z-segments, no encoding-character negotiation, no MLLP-over-TLS.

## Regression

Full suite now **124 assertions** across seven suites:

```
ai 19 · auth 24 · mfa 18 · security 9 · orders 18 · hl7 20 · slice 16
```

## Next

**C4 — parity recovery**: raise the rows that are structurally cheap and clinically central
(diagnosis catalogue, reference ranges per test, patient documents) before the heavy modules in C5.

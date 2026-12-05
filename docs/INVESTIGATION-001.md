# VH-INVESTIGATION-001 — why progress *appears* slow

Status: **answered, methodology unchanged pending your decision.**
Evidence: `scripts/investigate-metrics.mjs` (machine-read repository facts), `docs/baseline/test-results.json`, git
history, the reference database, and this session's own execution record (six defects, four failed packaged runs).

---

## 1. What the repository actually contains

| measure | value | source |
|---|---|---|
| commits in history | 10, spanning 2026-12-02 17:47 → 2026-12-05 18:40 (≈3.0 days) | `git log` |
| schema | v35, 35 migration files, 108 tables | `schema_migration`, `sqlite_master` |
| server code | 40 files, 9,982 lines | `scripts/investigate-metrics.mjs` |
| UI code | 5 files, 4,240 lines | same |
| migration SQL | 2,337 lines | same |
| test code | 39 files, 8,443 lines | same |
| harness + scripts | 549 + 2,377 lines | same |
| automated verification | 39 suites, **528 assertions**, 156.7 s wall clock | `test-results.json` |
| packaged verification | 13 scenarios, 131 steps, ~42 s each ⇒ **~9 min per full re-stamp** | `reverify-all.mjs` runs |
| delivery cost per shipped change | 90 s build + 157 s suite + 546 s re-stamp ≈ **13 min** | measured this session |
| parity | 67 surfaces · 5 MATCHED · 3 ENHANCED · 26 PARTIAL · 33 MISSING · **31.34 %** | `parity.json` |
| backlog | 59 requirements (49 open, 10 in progress) | `original-requirements.json` |

Two structural facts stand out before any interpretation: **half of the code is verification** (8,443 test lines +
549 harness + gate/scripts against 9,982 server lines), and **the parity denominator is 67 discrete surfaces**, each
worth 1.0, with PARTIAL worth 0.5.

## 2. Finding 1 — the score measures surface approximation, not effort

The ledger is the clearest calibration. v35 added `server/gl.mjs`, `gl-sync.mjs`, `gl-recon.mjs`, a UI workspace,
schema, and 27 assertions plus a packaged scenario — roughly 1,900 lines of new production code and one of the most
guarantee-dense pieces in the system (balance, immutability, idempotency, reversal, periods, opening cutoff, four
reconciliations). It moved **two parity rows from MISSING to PARTIAL: +1.0 unit, +1.49 points.**

The reason is arithmetic, not pace: a surface only scores 1.0 when it *matches* the original, and it cannot match
until the original behaviour has been examined. Capability work moves rows by 0.5 at most; equivalence work moves
the other 0.5.

**Measurement consequence:** parity % is a poor progress meter for this project. It is a good *distance* meter.

## 3. Finding 2 — ERP effort is genuinely front-loaded on shared dependencies

Current distribution: Medical 27 surfaces (23 outstanding), **ERP 16 (16 outstanding)**, Base 6, Office 4,
Communication 1, Messaging 1, Cross-cutting 12 (8 outstanding).

Before v35 every ERP row carried the same gap string: *"no accounting"*. That single phrase blocked supplier ageing,
customer statements, period close, trial balance and financial statements, bank reconciliation reporting, credit-note
reporting and inventory valuation — because none of them can be computed, let alone verified, until a ledger exists.
The ledger took a whole session and moved 2 rows; it is also the precondition for most of the remaining 14.

**This is dependency sequencing, not slowness.** The same pattern recurs: stock take (v31) required the stock ledger
(v20–v28); supplier returns (v32) required receipt-line traceability (v20); credit memos (v33) required both AP (v27)
and returns (v32). Each foundation is 1–2 rows by itself and 5–10 rows downstream.

The backlog does not record this: `dependencies` is empty on all 59 entries. So the *order* of work is invisible in the
metrics, which makes a foundation-heavy stretch look like drift.

## 4. Finding 3 — the verification tax is real, fixed, and deliberately paid

Because evidence is stamped with a hash of the whole build, **any** source change invalidates all 13 packaged stamps,
and the gate refuses to pass until they are re-run: ~13 minutes of machine time per shipped change. In this session
alone the ledger needed four full re-stamps (each after a source edit) plus two discarded ones caused by a
single-instance collision and a stale package. That is roughly **an hour of the day spent re-proving unchanged
behaviour** — the single largest recoverable cost in the process.

It is not waste in the sense of being removable without loss: without it, "12 verified" would mean "12 files exist".
But it *is* a cost that scales with the number of source edits rather than with their size, which is the strongest
argument for the current module-batch rhythm and the strongest argument *against* micro-committing.

## 5. Finding 4 — defects cluster at seams, and seams are where the time goes

Six defects found and fixed in the ledger work, five of them at a boundary:

1. **AR delta summed the whole journal** instead of the A/R account ⇒ every sweep re-posted the invoice (caught only
   by a second-sync assertion).
2. **Payment vs deposit** — the same money would have been recognised twice if both posted independently (caught by
   reading the bank ledger and A/R after banking a payment).
3. **Stock direction by kind instead of sign** — a supplier return and a shelf restock share `kind='return'`.
4. **Pre-cutoff amendment silently dropped** (§2 of the confirmations).
5. **Opening journal reversible** (§1 of the confirmations).
6. **`syncLedger` inserted into `openTake` instead of `postTake`** — a targeted-edit mistake, not a design one.

Five of six are "two modules disagree at their border". None were caught by unit-style assertions about a single
module; each needed a test written *from the seam* (post twice, bank the same money, return and restock, amend
history, count stock). This is the real reason a module takes a day: the feature is straightforward, the seam is not.

## 6. Finding 5 — discovery debt is counted as unimplemented work

33 of 67 surfaces are MISSING. They are not 33 known build tasks: they are 33 **unexamined** surfaces from a
commercial system with 244 tables and 165 permission keys, against our 108 tables. For most of them nobody has yet
established what the original screen shows, what it computes, or what it writes. Until that inspection happens, the
row cannot be estimated, only counted — and the count is what the parity percentage reports.

**Consequence:** the backlog conflates "unknown" with "unbuilt". A plan built on that conflation will always look
behind, because the denominator includes work whose shape is not yet known.

## 7. Finding 6 — context loss has a measurable price

The session crossed several context-compaction boundaries. Two costs are visible in the record: an edit that landed
in the wrong function (`openTake` instead of `postTake`) because the file was re-read after a boundary, and repeated
re-derivation of facts already established (baseline hashes, which module owns `createOrder`, the correct receipt
payload). Both cost rounds, not minutes — and each round at the packaged layer costs a 3-minute scenario or a
9-minute re-stamp.

## 8. Verdict on the methodology

**The incremental, module-batched methodology is appropriate for VH and should not be replaced.** The evidence does
not support "expensive process suppressing progress":

- delivery rate is bounded by seams and by the re-stamp tax, not by planning overhead (there is no planning doc per
  module; the last three modules shipped with no new phase document);
- the verification apparatus is what makes the numbers trustworthy, and it has already caught defects that unit
  tests missed;
- the apparent flatness comes from three measured distortions: surface-weighted scoring, unlabelled dependencies, and
  counted-but-unexamined surfaces.

**What is genuinely improvable, in order of value:**

1. **Stop hand-launching packaged runs.** Use the re-stamp script (kills stale instances, isolated `VH_DATA_DIR`).
   Two of six failures this session were self-inflicted launches, costing ~20 minutes.
2. **Label dependencies in the backlog.** Populate `dependencies` so foundation work is visible as an unlock rather
   than as a stalled row. This changes no architecture and no code — it changes what the numbers mean.
3. **Triage the 33 MISSING surfaces into examined / unexamined** before quoting them as remaining work. An examined
   surface has a gap statement and an estimate; an unexamined one is a discovery task.
4. **Keep the seam checklist** (double recognition, direction/sign, idempotency, cutoff, reversal) as the standing
   review list for every new integration point — it would have caught 5 of this session's 6 defects before packaging.
5. **Preserve batched verification.** If re-stamp cost ever needs cutting, the safe lever is running the full suite on
   every change but the packaged scenarios only for the module batch — and that requires your approval because it
   weakens evidence from "the build is proven" to "the batch is proven".

**Explicitly rejected:** replacing the parity metric with hours, dropping the acceptance gate, or adopting a
big-bang rewrite of the ERP cluster. Each would raise the apparent rate while destroying the only reason the current
numbers can be trusted.

## 9. What would falsify this analysis

- If a module implemented after its foundation still takes as long as the foundation did, dependency sequencing is not
  the explanation and the bottleneck is elsewhere.
- If seam defects stop appearing in the next two modules, the 13-minute re-stamp is buying less than claimed.
- If the 33 MISSING surfaces turn out to be quick equivalences rather than discovery work, the backlog estimate — not
  the methodology — is the problem, and the plan should be re-based on measured per-surface effort.

## 10. Decisions taken (owner approval, 2026-12-05)

The five recommendations were approved and implemented inside the existing structure — no new framework, no new phase
document:

1. **Dependencies populated.** All 59 requirement records now carry real prerequisite edges (finance chain, clinical
   modules, office, cross-cutting). `scripts/original-backlog.mjs` prints readiness: *10 ready · 49 waiting*, and each
   ready item is marked when it still needs discovery.
2. **Examined vs unexamined.** Every parity feature carries `examined`; the backlog prints *examined 34 · unexamined
   33*, so an unexamined surface is listed as discovery work rather than counted as build work.
3. **Seam checklist** written as `docs/SEAM-CHECKLIST.md` (double recognition, direction/sign, idempotency, cutoff,
   reversal) and applied to this batch — see the transfer and receipt/invoice tests.
4. **Isolated databases for every packaged run.** `scripts/reverify-all.mjs` now gives *every* scenario a fresh
   `VH_DATA_DIR`, not just the ledger one; a scenario that depends on leftovers now fails instead of passing quietly.
5. **Batched work.** The company module, the two accounting-integrity fixes and the three efficiency changes shipped as
   one batch with a single build and one re-stamp.

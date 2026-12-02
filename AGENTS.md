# VH — project instructions for agents (AGENTS.md)

This file is the standing contract for any agent working in this repository. Read it before acting, and
treat `docs/requirements.json` as the authoritative work queue.

## How to resume a session

1. `npm run gate` — prints the mandatory queue and fails while anything is unverified.
2. `npm run gate:next` — prints the id to work on next.
3. Read `docs/TASK-STATE.md` for the verified baseline and what is already done.
4. Finish the requirement in order: schema → service → routes → permissions → UI → suite → packaged
   graphical transaction → evidence → gate → state → checkpoint.

## Non-negotiables

- **Zero runtime dependencies.** Node + `node:sqlite` + `node:http` + global `fetch`. No npm packages.
- **Never weaken security to pass a test.** No disabled auth, no CSRF bypass, no password in a payload.
- **Every mutation runs inside `withTx`** (`db/tx.mjs`), with its audit row in the same transaction.
- **Money is integer cents.** Totals are derived server-side, never accepted from a client.
- **Append-only trails stay append-only** — triggers refuse update and delete on history tables.
- **Read the contract before wiring a UI**: the route body and service signature, not a guess
  (`poLineId`/`qty`, not `lineId`/`quantity`).
- **Backups use `VACUUM INTO`** plus a `sha256sum` manifest; `cp` of a live WAL database restores nothing.

## Evidence, not assertion

A requirement is `verified` only when both hold, at the **current build**:

1. `docs/baseline/test-results.json` shows its suite passing in a real run, and
2. `docs/evidence/<ID>.json` records a harness scenario that returned `ok: true`, stamped with the build
   hash the packaged app was built from.

`npm run gate` recomputes the build hash, compares it to the evidence, and rejects stale, missing, failed
or fabricated evidence. Marking something verified without that is the one thing this file exists to
prevent.

## Reporting rules

- Never report intentions as completed work. If it is not verified, say so in the same breath.
- Quote the gate's verdict; the gate, not the narrative, determines completion.
- Keep `docs/TASK-STATE.md` and `docs/requirements.json` current in the same turn as the work.

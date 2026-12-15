# VH — Hospital Manager H

An independent rebuild of an emergency-department / clinic hospital management system, reconstructed from
observed behaviour of **Hospital Manager 7** (Vertikal Systems) and extended where the owner approved it.
Zero runtime dependencies: Node 22.5+ and SQLite (`node:sqlite`) are all it needs.

- **English user manual** → [`docs/user-guide/USER-MANUAL.en.md`](docs/user-guide/USER-MANUAL.en.md)
- **Arabic user manual** → [`docs/user-guide/USER-MANUAL.ar.md`](docs/user-guide/USER-MANUAL.ar.md)

## What it does

- **Front desk / registration** — patients, Arabic/English names, MRN, appointments, check-in, encounters,
  optional consent-gated biometric identification (never used as an authentication factor).
- **Clinical** — triage, notes, diagnoses, orders (labs, imaging, procedures), prescriptions, treatment-plan
  templates, documents, AI assistance that only *proposes* actions and never writes the record directly.
- **Nursing & ward** — ward boards, handover notes, nursing observations (NEWS2), bed occupancy, nurse requests
  for prescriptions and transfers with physician approval.
- **Laboratory & imaging** — specimen collection and processing, result entry/finalisation, HL7 v2 inbound feed.
- **Pharmacy & stock** — drug catalogue, lots/batches with expiry (FEFO), dispensing units, ward sub-locations,
  returns, expiry write-offs, stock takes, procurement, supplier returns, payables. A lot is one identity; quantities
  allocated to a ward can never be dispensed at MAIN or by another ward.
- **Billing & cash** — invoices, line items from a tariff, payments with idempotency keys, deposits, shifts,
  refunds, credit notes, voids, insurance plans and claims, banking reconciliation.
- **General Ledger** — double-entry journal with immutable postings, opening balances, account mappings,
  trial balance, and a resumable, incremental sync from invoices, payments, credit notes and expense documents.
  Every journal balances; every document is recognised exactly once.
- **Administration** — roles and permissions, MFA (TOTP), append-only audit trail, reports, company settings,
  backup with `VACUUM INTO`.

## Status

- **Schema v51** — 53 regression suites, **638 assertions**, all green (`node scripts/run-tests.mjs`,
  baseline in `docs/baseline/test-results.json`).
- **Reconstruction parity: 42.54 %** of the 67 original capabilities (Medical 57 %, ERP 41 %, Base 17 %,
  Office 13 %, Cross-cutting 42 %). Parity is capability-level, not demonstrated behavioural equivalence; see
  `docs/parity.json` and `docs/PARITY.md`.
- **Performance (same workstation, synthetic database, General Ledger active):**

  | TEST | Users | Duration | Actions | Rate | Transport faults | P50 / P95 |
  |---|---|---|---|---|---|---|
  | TEST-002 (before repairs) | 40 | 60 min | 24,062 | 400.5/min | 305 | 89.5 / 4,821 ms |
  | TEST-003 | 40 | 60 min | 24,053 | 400.7/min | 101 | 35.2 / 2,452 ms |
  | **TEST-004 (certified)** | **40** | **60 min** | **24,040** | **400.6/min** | **0** | **5.2 / 149 ms** |
  | TEST-005 | 100 | 60 min | 60,027 | 1,000.2/min | 0 | 8.5 / 181 ms |
  | TEST-006 (ceiling probe) | 200 | 60 min | 118,300 | 1,938/min | 10,731 (9 %) | — / 7.7 s |

  Accounting reconciliations exact (A/R = invoiced − paid; revenue; cash = payments + opening) and 23/23 integrity
  invariants at every level. Full reports in `docs/baseline/pressure-*.md`.

## Run it

Development (demo data, mock AI provider):

```bash
node dev.mjs                 # http://127.0.0.1:4173
node db/seed.mjs             # staff, synthetic patients, encounters, orders, tariff, stock
```

Sign-in accounts created by the seed are listed in `data/dev-credentials.txt` (dev only — never deploy that file).

Production:

```bash
node scripts/create-user.mjs --username admin --name "System Administrator" --role admin
NODE_ENV=production VH_MODE=production VH_DB=/srv/vh/vh.db VH_KEY_PASSPHRASE='…' node start.mjs
```

Production refuses to start without production `VH_MODE`/`NODE_ENV` and a vault passphrase; it never seeds demo
data. See [`docs/PRODUCTION.md`](docs/PRODUCTION.md) for environment variables, TLS and hardening.

Tests and checks:

```bash
node scripts/run-tests.mjs        # every suite, writes docs/baseline/test-results.json
node scripts/acceptance-gate.mjs  # requirement acceptance gate
node scripts/reverify-all.mjs     # re-run packaged scenario evidence
node scripts/verify-stress.mjs --db <file>   # 23 integrity invariants after a load test
```

## Layout

```
VH/
├── server/        HTTP API (node:http) — auth, patients, clinical, lab, nursing, pharmacy, stock, billing, gl, …
├── web/           zero-framework SPA served by the server (Clinical, Nursing & ward, Laboratory & imaging,
│                  Scheduling, Insurance, Billing)
├── db/            schema/vN.sql (current v51), lib.mjs (open/migrate/audit), seed.mjs
├── desktop/       Electron shell
├── ai/            multi-provider AI core (keystore, agent, HTTP) — staged behind clinician acceptance
├── scripts/       run-tests, acceptance-gate, backup, checkpoint-verify, pressure harness (mission-25.mjs), …
├── test/          regression suites (53)
├── docs/          requirements, parity, evidence, baselines, user manuals, architecture notes
└── data/          local databases and dev credentials (never commit real patient data)
```

## AI providers supported

| dialect | providers |
|---|---|
| `openai` | OpenAI, DeepSeek, OpenRouter, Groq, Mistral, xAI, Together, Azure OpenAI, Ollama, LM Studio |
| `anthropic` | Anthropic (Claude) |
| `gemini` | Google Gemini |

Key handling: AES-256-GCM vault protected by a passphrase (`VH_KEY_PASSPHRASE`); keys never enter request bodies,
logs or audit records; provider settings only ever show a `sk-ab…wxyz` hint.

## Principles

- **Clean room:** no HM7 binary, resource, schema or string is copied; behaviour is re-implemented from
  documented observations (`docs/EVIDENCE.md`, `docs/hm7/`).
- **Financial integrity:** integer cents, atomic transactions, idempotent writes, immutable journals,
  append-only audit.
- **Clinical safety:** stock can never go negative; quantities allocated to a ward are protected; AI cannot write
  a clinical record; biometrics require recorded consent and never grant access.
- **Evidence over assertion:** every parity or certification claim names the suite, scenario or benchmark that
  produced it; unverified claims say so.

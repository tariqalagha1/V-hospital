# VH — Hospital Manager H

A clean-room rebuild of an ED/clinic management system (modelled on Hospital Manager 7 by
Vertikal Systems), with an AI clinical assistant built in from the start rather than bolted on.

**Status: phase 4 — authenticated, audited clinical workspace with the orders→specimen→result
loop and a hardened production entry point. 77 assertions across four suites, browser-verified
for three roles. MFA and HL7 are the remaining blockers for real clinical use.**

## Why "clean-room"

The reference product is a commercial, code-signed Windows application (Delphi/Win32). Its
binary is analysed for *behaviour, data model and interface contracts* only. No decompiled
source, resource, icon, string table or schema file is copied into this repository. Anything
we ship is written here, from the observed contract. That keeps the rebuild defensible and
the code ours.

## Layout

```
VH/
├── ai/                       multi-provider AI core (12 providers, 3 dialects)
│   ├── src/                  providers · keystore · agent · http
│   ├── bin/vh.mjs            CLI: providers, keys, doctor, chat
│   └── test/self-test.mjs    19 checks
├── db/
│   ├── schema/v1..v3.sql     patients, encounters, AI staging, auth, orders
│   ├── lib.mjs               open/migrate/audit helpers
│   └── seed.mjs              demo staff, patients, encounters, orders
├── server/
│   ├── index.mjs             HTTP API + static shell + security headers
│   ├── auth.mjs              scrypt passwords, sessions, CSRF, rate limit, roles
│   ├── orders.mjs            order → specimen → result state machine
│   ├── repo.mjs              clinical reads/writes, audit wired in
│   ├── ai.mjs                facts → prompt → staged suggestion
│   ├── config.mjs · log.mjs  validated config, JSON-lines logging
├── web/                      ED workspace (no build step)
├── test/                     auth 24 · orders 18 · slice 16
├── scripts/                  backup.mjs · create-user.mjs
├── dev.mjs                   dev server (mock provider, demo logins)
├── start.mjs                 production entry (refuses unsafe config)
└── docs/                     PHASE-1..4 · EVIDENCE · PRODUCTION · captured DDL
```

## Run it

```bash
cd C:\Users\tariq\Documents\VH
npm run dev                  # http://127.0.0.1:4173 — mock provider, demo logins
npm test                     # 19 + 24 + 18 + 16 assertions
npm run keys -- provider     # provider table + which keys are stored
npm run keys -- key set openai   # hidden prompt; stored encrypted
npm run backup               # VACUUM INTO + integrity check + hash manifest
npm run user -- --username dr.new --role physician   # bootstrap an account
NODE_ENV=production VH_DB=/srv/vh/vh.db VH_KEY_PASSPHRASE='…' npm start
```

## AI providers supported

| dialect | providers |
|---|---|
| `openai` | OpenAI, DeepSeek, OpenRouter, Groq, Mistral, xAI, Together, Azure OpenAI, Ollama, LM Studio |
| `anthropic` | Anthropic (Claude) |
| `gemini` | Google Gemini |

Adding a provider is a one-line registry entry (`src/providers.mjs`) when it speaks one of
those dialects; a new dialect is one encoder + one decoder in `src/agent.mjs`.

### Key handling

* AES-256-GCM, scrypt-derived key, per-entry IV, atomic 0600 writes.
* Keys never enter a request body, log line, audit record or error message; `redactSecrets()`
  scrubs provider key patterns from any free text that leaves the process.
* Settings only ever display a `sk-ab…wxyz` hint.
* Current protection level is *passphrase file beside the vault* — obfuscation, not secrecy.
  When the desktop shell lands, that passphrase gets wrapped with Electron `safeStorage`
  (DPAPI), lifting `status().protection` from `file` to `dpapi`. The CLI warns about this.

### Audit trail (clinical requirement)

Every model turn emits metadata only — provider, model, latency, token counts, tool names,
stop reason — never prompt text. Content logging is opt-in and separate.

## Clinical guardrails (design, not yet enforced)

1. The assistant never writes to the record directly; it proposes a tool call, and the
   application renders it for a clinician to accept or reject.
2. Every accepted suggestion stores who accepted it, which model, which prompt version.
3. No patient identifiers are sent to a provider unless the deployment has a configured
   "external processing" consent flag for that provider.
4. Offline mode routes to a local runtime (Ollama/LM Studio) so a ward without internet
   still has the assistant.

## Phase plan

See [docs/PHASE-1.md](docs/PHASE-1.md).

# Phase 11 — milestone 1: financial interface and the backup defect it exposed

**Mission:** VH-P11 · **Phase:** P11-A (financial management) · **Status:** PARTIAL

## Implementation evidence

Schema **v12** (unchanged this milestone). Client work only, plus two defects found by inspecting
the page in a real browser:

| change | file |
|---|---|
| Billing panel: invoice list per patient, expandable detail (lines, payments, adjustments, credit notes), totals and balance | `web/app.js` |
| New invoice from the price list with quantity and discount | `web/app.js` |
| Take payment with a per-request idempotency key and the open shift attached | `web/app.js` |
| Reverse and refund actions with amount/method/reason prompts | `web/app.js` |
| Credit note form | `web/app.js` |
| Shift bar: open with a float, close with a counted drawer, variance shown in the alert | `web/app.js` |
| Finance report summary (gross, refunded, reversed, credited, net, reconciliation) | `web/app.js` |
| Print link to `/api/invoices/:id/print` | `web/app.js` |
| Billing styles | `web/styles.css` |

**Defect 1 — the chart rendered before permissions arrived.** `boot()` populated
`state.permissions` after a patient could already be open, so on a cookie-authenticated load the
role-gated billing controls were silently absent while the invoice list still rendered. Fixed by
re-rendering the chart once permissions are known; `window.__vh` now exposes the live state so a
check reads facts instead of guessing.

**Defect 2 — a `null` child became the text "null".** `replaceChildren(..., shiftBar, ...)` with a
null shift bar printed "null" in the card heading. Fixed with an explicit empty-span fallback.

## Verification evidence

| check | result |
|---|---|
| billing suite | **15/15** |
| finance suite | **18/18** |
| production-mode API smoke | **16/16** |
| real page: billing panel renders with the patient's invoice, status, total and balance | **observed** (DOM inspection, billing role) |
| real page: tariff list, new-invoice form, shift bar | **not observed** — see blocker |

## Blocker: authenticated browser verification

The browser harness cannot carry the session cookie across a document load: `goto_url` to a new
query string does not re-run `boot()`, and after a hard `location.href` navigation `boot()`'s
`/api/auth/me` returns 401 while an in-page `fetch('/api/auth/me')` immediately afterwards returns
200 for the same cookies. `Network.setCookies` fails in this harness build (`Message may have string
'sessionId' property`), and the credential vault is empty while typing a password is prohibited.

Consequence, stated plainly: **the role-gated controls (new invoice, payment, refund, credit note,
shift) have not been exercised through the interface.** Their endpoints are covered by the finance
suite; their rendering is not.

To close this honestly, one of these is needed: a harness that persists cookies, a saved vault login
the operator adds, or a headless test page that drives `app.js` against a seeded session.

## The backup defect (found while protecting the baseline)

The P11-00 checkpoint was first taken with `cp data/vh.db`. The resulting file was **4,096 bytes** —
a SQLite header and nothing else, because the live database keeps its pages in `vh.db-wal`. A
restore from it would have produced an empty hospital.

Re-taken with `VACUUM INTO`:

| field | value |
|---|---|
| path | `VH-backups/P11-00-app-20261128-225540` |
| manifest | **131 files, all hashes match** |
| database | `data/vh.db`, **495,616 bytes**, `pragma integrity_check = ok` |
| restore drill | snapshot opened read-only: 7 patients, 1 invoice, 1 payment, 0 credit notes, 0 shifts — matching the live database |

`scripts/backup.mjs` already used `VACUUM INTO`; the mistake was in my ad-hoc command, not the
tooling. The rule now recorded in the backup register: **never copy a live SQLite file; snapshot it.**

## MCS-01 status for the financial module

| criterion | status |
|---|---|
| A — schema and migrations | PASS (v8, v12) |
| B — backend services and APIs | PASS |
| C — complete operational frontend | **FAIL** — implemented, not verified through the interface |
| D — business rules and validation | PASS (18/18 including over-refund, over-credit, discount cap, rounding) |
| E — role-based permissions | PASS server-side; **unverified** in UI |
| F — cross-module integration | PASS (encounter → invoice → pharmacy/stock links) |
| G — reports, printing, exports | PARTIAL — print + finance report exist; **no export (CSV/PDF)** |
| H — concurrency and transactional integrity | PASS (concurrent payments, reversals, interruptions) |
| I — security and failure recovery | PARTIAL — refund/reverse audited; no UI-level failure drills |
| J — regression and original parity | PASS (217/217 baseline preserved) |

Module classification: **PARTIAL**, not complete.

## Remaining work

1. Close the browser-verification blocker (cookie persistence or a vault login).
2. CSV export for invoices, payments and the finance report.
3. Then P11-B: continue REA discovery against the mapped 243-table schema.

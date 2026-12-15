/** VH API + static shell. Zero runtime dependencies. */

import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { openDb, migrate, repoRoot, audit } from '../db/lib.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSession } from './auth.mjs';
import { seed } from '../db/seed.mjs';
import { searchPatients, getPatient, getEncounter, createEncounter, createNote, decideSuggestion, listAudit, users } from './repo.mjs';
import { registerPatient } from './patients.mjs';
import { createWorkItem, getWorkItem, listWorkItems, assignWorkItem, startWorkItem,
  completeWorkItem, reopenWorkItem, cancelWorkItem, dueWorkItems } from './tasks.mjs';
import { createThread, getThread, listThreads, postMessage, markRead, closeThread, unreadTotal } from './comms.mjs';
import { returnable, listReturns, getReturn, createReturn } from './returns.mjs';
import { issueCreditForReturn, allocateCredit, refundCredit, getCredit, listCredits,
         unappliedCredits } from './credits.mjs';
import { listTakes, getTake, openTake, recordCount, postTake, resyncTake, valuation } from './stocktake.mjs';
import { DATASETS, listDatasets, listTemplates as listReportTemplates, listFolders as listReportFolders,
  createFolder as createReportFolder, createTemplate as createReportTemplate,
  updateTemplate as updateReportTemplate, getTemplate as getReportTemplate,
  runReport, csvFor, listRuns as listReportRuns } from './reports.mjs';
import { createPrescription, getPrescription, listPrescriptions as listOpticalPrescriptions, createOrder as createOpticalOrder,
  getOrder as getOpticalOrder, listOrders as listOpticalOrders, advanceOrder, invoiceOrder } from './optical.mjs';
import { summarizeEncounter, aiConfig } from './ai.mjs';
import { createOrder, cancelOrder, collectSpecimen, addResult, listOrders } from './orders.mjs';
import {
  listAccounts as listGlAccounts, createAccount as createGlAccount, listPeriods, closePeriod, postJournal,
  reverseJournal, getJournal, listJournals, trialBalance, accountLedger, incomeStatement, balanceSheet,
  ledgerState, startLedger, listMappings, setMapping,
} from './gl.mjs';
import { syncLedger, pendingCounts } from './gl-sync.mjs';
import { getCompany, updateCompany, listCompanyBanks, createCompanyBank, listCompanyAccounts,
  assignCompanyAccount, listCompanyTransfers } from './company.mjs';
import { reconcile as reconcileLedger, openingProposal } from './gl-recon.mjs';
import { searchDiagnoses, searchTests, getTest, addDiagnosis, listDocuments, saveDocument, readDocument, softDeleteDocument } from './catalogue.mjs';
import { searchDrugs, prescribe, dispense, cancelPrescription, listPrescriptions,
  pendingPrescriptions, returnDispense, verifyPrescription, addDrug, setDrugBillable } from './pharmacy.mjs';
import { externalMedics, addExternalMedic, setExternalMedicActive, reportTemplates, saveReportTemplate,
  reportTemplateHistory } from './administration.mjs';
import { locations, createLocation, setLocationAccess, locationAccessFor, transfer as transferStock,
  requestRemoval, decideRemoval, removals, wastage } from './stock-locations.mjs';
import { stockLevels, movements, receive, adjust, returnStock, expiringSoon,
  writeOffExpired, expiredBatches, openingStock, openingStockRecords } from './stock.mjs';
import { facilityProfile, listResources, createResource, setWorkHours, openSlots, bookAppointment, rescheduleAppointment, closeAppointment, listAppointments, appointmentHistory, setHoliday } from './scheduling.mjs';
import { createPlan, setPlanItem, addMember, coverageFor, createClaim, getClaim, listClaims,
         submitClaim, adjudicateLine, voidClaim, plans } from './insurance.mjs';
import { board, createWard, addBed, admit, getAdmission, transfer, discharge, admissions, setBedTariff } from './wards.mjs';
import { requestPrescription, decidePrescription, prescriptions, requestTransfer, decideTransfer, transferRequests } from './nurse-requests.mjs';
import { grantConsent, withdrawConsent, enroll, revoke, identify, enrollments, consents, createSimulatedAdapter } from './biometrics.mjs';
import { chartFor, addProblem, problemsFor, resolveProblem, startConsultation, closeConsultation,
         unlockConsultation, amendConsultation, consultationsFor, addImagingStudy, imagingStudies } from './clinical.mjs';
import { listBoms, bomDetail, addBom, issueMaterials, materialsFor, returnMaterial } from './materials.mjs';
import { listTemplates as listPlanTemplates, templateDetail, addTemplate, assignPlan, planDetail,
         plansFor, completeEntry, dismissEntry, planCodes } from './treatmentplans.mjs';
import { arrive as arriveCheckin, advance as advanceCheckin, queue as checkinQueue, waitingTimes } from './checkins.mjs';
import { recordVitals, latestVitals, recordFluid, fluidSummary, createTask, completeTask, nursingTasks,
         nursingTemplates, addNursingNote, nursingNotes, addHandover, handovers } from './nursing.mjs';
import { depositPatientPayment } from './banking.mjs';
import { createSupplierInvoice, getSupplierInvoice, listSupplierInvoices, matchSupplierInvoice,
  approveSupplierInvoice, paySupplier, getPayment, payablesSummary } from './payables.mjs';
import { createAccount, getAccount, listAccounts, listTransactions, postTransaction, transfer as transferFunds, reconcile, cashPosition } from './banking.mjs';
import { createSupplier, listSuppliers, createOrder as createPurchaseOrder,
         getOrder as getPurchaseOrder, markOrdered, receiveGoods, listOrders as listPurchaseOrders } from './procurement.mjs';
import { listTemplates, getTemplate, createTemplate, startResponse, getResponse, saveResponse,
         completeResponse, listResponses } from './forms.mjs';
import { labWorklist, recordSpecimenEvent, specimenEvents, enterResult, createRadiologyReport,
         finalizeRadiologyReport, reportsForOrder } from './lab.mjs';
import { withTx } from '../db/tx.mjs';
import { adjustPayment, issueCreditNote, openShift, closeShift, shifts, shiftSummary,
  priceItems, upsertPrice, setPatientInsurance, listPatientInsurance, applyInsurance,
  getInvoiceView, financeReport, invoiceBalance } from './finance.mjs';
import { createInvoice, getInvoice, listInvoices, addLine, updateLine, removeLine, takePayment, voidInvoice, billableItems, reconcileDispensedItems, tariffs, invoiceForEncounter, upsertTariff, requestPriceOverride, decidePriceOverride } from './billing.mjs';
import { loadConfig } from './config.mjs';
import { idempotentPost, requireIdempotencyKey } from './idempotency.mjs';
import { createLogger } from './log.mjs';
import {
  HttpError, login, completeMfaLogin, revokeSession, resolveSession, requirePermission, requireUser, can,
  parseCookies, sessionCookie, clearSessionCookie, csrfCookie, requireCsrf, newCsrfToken,
  checkLoginRate, noteLoginAttempt, changePassword, resetPassword, verifyPassword,
  SESSION_COOKIE, ROLE_PERMISSIONS,
} from './auth.mjs';
import { beginEnrollment, confirmEnrollment, disableMfa, remainingRecoveryCodes } from './mfa.mjs';

const webRoot = path.join(repoRoot, 'web');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
  'content-security-policy': [
    "default-src 'self'", "img-src 'self' data:", "style-src 'self'",
    "script-src 'self'", "connect-src 'self'", "font-src 'self'",
    "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'geolocation=(), camera=(), microphone=()',
  'cross-origin-opener-policy': 'same-origin',
};

const CSRF_EXEMPT = new Set(['/api/auth/login', '/api/auth/mfa/verify', '/api/auth/dev-login']);

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
    ...headers,
  });
  res.end(payload);
}

async function readBody(req, limit = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'body_too_large', 'Request body too large.');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'invalid_json', 'Invalid JSON body.'); }
}

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.join(webRoot, rel);
  if (!file.startsWith(webRoot)) return send(res, 403, { error: 'forbidden' });
  try {
    const s = await stat(file);
    if (s.isDirectory()) throw new Error('dir');
    const body = await readFile(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
      ...SECURITY_HEADERS,
    });
    res.end(body);
  } catch {
    send(res, 404, { error: 'not_found', path: rel });
  }
}

export async function createServer(options = {}) {
  const baseEnv = { ...(options.env ?? process.env) };
  if (options.mode) baseEnv.VH_MODE = options.mode;
  else if (options.allowInsecureConfig && !baseEnv.VH_MODE) baseEnv.VH_MODE = 'test';
  const { config: cfg, problems } = loadConfig(baseEnv);
  const config = { ...cfg, ...(options.config ?? {}) };
  if (config.mode === 'server' || config.mode === 'desktop') {
    if (config.exposeDevAccounts) {
      throw new Error(`Refusing to start: development accounts are not permitted in ${config.mode} mode.`);
    }
    config.seedDemoData = false;
  }
  if (problems.length && !options.allowInsecureConfig) {
    throw new Error(`Refusing to start:\n  - ${problems.join('\n  - ')}`);
  }

  if (!process.env.VH_KEY_PASSPHRASE) {
    if (config.keyPassphraseFile) {
      let raw;
      try { raw = (await readFile(config.keyPassphraseFile, 'utf8')).trim(); }
      catch (err) { throw new Error(`Refusing to start: cannot read VH_KEY_PASSPHRASE_FILE: ${err.message}`); }
      if (raw.length < 12) throw new Error('Refusing to start: VH_KEY_PASSPHRASE_FILE must contain at least 12 characters.');
      try {
        const st = await stat(config.keyPassphraseFile);
        if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
          throw new Error('Refusing to start: VH_KEY_PASSPHRASE_FILE is readable by group/others; chmod 600 it.');
        }
      } catch (err) { if (/readable by group/.test(err.message)) throw err; }
      process.env.VH_KEY_PASSPHRASE = raw;
    } else if (options.allowInsecureConfig) {
      // Test-only ephemeral passphrase: never a fixed constant shared across installs.
      process.env.VH_KEY_PASSPHRASE = randomBytes(32).toString('base64url');
    } else {
      throw new Error('Refusing to start: VH_KEY_PASSPHRASE (or VH_KEY_PASSPHRASE_FILE) is required to protect stored secrets.');
    }
  }

  const log = options.logger ?? createLogger({ level: config.logLevel });
  const db = openDb(options.dbFile ?? config.dbPath);
  migrate(db, { log: (m) => log.info(m) });
  const shouldSeed = config.seedDemoData === true && (options.seedDb ?? true);
  const seeded = shouldSeed ? await seed(db) : { credentials: [] };
  const credentials = seeded.credentials ?? [];
  const ai = options.ai ?? null;
  const secure = config.cookieSecure;

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    const method = req.method ?? 'GET';
    const ip = (config.trustProxy && req.headers['x-forwarded-for']?.split(',')[0].trim()) || req.socket.remoteAddress || null;
    const ua = req.headers['user-agent'] ?? null;
    let actorId = null;

    res.on('finish', () => log.request({ method, path: pathname, status: res.statusCode, ms: Date.now() - started, actor: actorId }));

    try {
      if (!pathname.startsWith('/api/')) return await serveStatic(res, pathname);

      // every mutating call except the two pre-session sign-in steps must carry the token
      if (!CSRF_EXEMPT.has(pathname)) requireCsrf(req);

      /* ------------------------------------------------ auth */

      if (pathname === '/api/auth/login' && method === 'POST') {
        checkLoginRate(ip);
        const body = await readBody(req);
        try {
          const previousToken = parseCookies(req.headers.cookie)[SESSION_COOKIE];
          const result = await login(db, { username: body.username, password: body.password, ip, userAgent: ua, previousToken });
          noteLoginAttempt(ip, { success: true });
          if (result.mfaRequired) {
            // no session yet: the client must present a second factor
            return send(res, 200, { mfaRequired: true, challenge: result.challenge, expiresAt: result.expiresAt });
          }
          const csrf = newCsrfToken();
          return send(res, 200, {
            user: result.user,
            expiresAt: result.expiresAt,
            permissions: ROLE_PERMISSIONS[result.user.role] ?? [],
          }, {
            'set-cookie': [
              sessionCookie(result.token, { secure }),
              csrfCookie(csrf, { secure }),
            ],
          });
        } catch (err) {
          noteLoginAttempt(ip, { success: false });
          throw err;
        }
      }

      // Development-only one-click sign-in. It is unreachable unless the server was started in
      // development mode (VH_DEV / non-production), it is audited as a bypass, and it is absent from
      // production builds — no credential is ever shipped to the browser.
      if (pathname === '/api/auth/dev-login' && method === 'POST') {
        if (!config.exposeDevAccounts || !['development', 'test'].includes(config.mode)) return send(res, 404, { error: 'not_found' });
        const body = await readBody(req);
        const cred = credentials.find((c) => c.role === body.role)
          ?? db.prepare('select id, username, role from app_user where role = ? and is_active = 1 order by id limit 1').get(body.role);
        if (!cred) return send(res, 404, { error: 'unknown_role', message: 'No active account has that role.' });
        const userId = cred.id ?? db.prepare('select id from app_user where username = ?').get(cred.username)?.id;
        if (!userId) return send(res, 404, { error: 'unknown_role', message: 'No active account has that role.' });
        const session = createSession(db, { userId, ip, userAgent: ua });
        const user = db.prepare('select id, username, display_name, role from app_user where id = ?').get(userId);
        const result = { user, token: session.token, expiresAt: session.expiresAt };
        const csrf = newCsrfToken();
        log.warn('dev-auth', { role: cred.role, username: cred.username, ip });
        audit(db, { actorId: result.user.id, action: 'auth.dev_login', entity: 'app_user',
          entityId: result.user.id, detail: { role: cred.role } });
        return send(res, 200, {
          user: result.user,
          expiresAt: result.expiresAt,
          permissions: ROLE_PERMISSIONS[result.user.role] ?? [],
        }, {
          // development-only route: served over plain http on loopback, so the cookie must not carry
          // Secure or the browser silently discards it and the click lands back on the sign-in card
          'set-cookie': [
            sessionCookie(result.token, { secure: false }),
            csrfCookie(csrf, { secure: false }),
          ],
        });
      }

      if (pathname === '/api/auth/mfa/verify' && method === 'POST') {
        const body = await readBody(req);
        const previousToken = parseCookies(req.headers.cookie)[SESSION_COOKIE];
        const result = completeMfaLogin(db, {
          challengeToken: body.challenge,
          code: body.code,
          recoveryCode: body.recoveryCode ?? null,
          ip, userAgent: ua, previousToken,
        });
        const csrf = newCsrfToken();
        return send(res, 200, {
          user: result.user,
          secondFactor: result.secondFactor,
          permissions: ROLE_PERMISSIONS[result.user.role] ?? [],
        }, {
          'set-cookie': [
            sessionCookie(result.token, { secure }),
            csrfCookie(csrf, { secure }),
          ],
        });
      }

      if (pathname === '/api/auth/mfa/status' && method === 'GET') {
        const user = requireUser(db, req);
        return send(res, 200, {
          enabled: !!user.mfaEnabled,
          recoveryCodesRemaining: user.mfaEnabled ? remainingRecoveryCodes(db, user.id) : 0,
        });
      }

      if (pathname === '/api/auth/mfa/enroll' && method === 'POST') {
        const user = requireUser(db, req);
        return send(res, 200, beginEnrollment(db, { userId: user.id }));
      }

      if (pathname === '/api/auth/mfa/confirm' && method === 'POST') {
        const user = requireUser(db, req);
        const body = await readBody(req);
        const out = confirmEnrollment(db, { userId: user.id, code: body.code });
        return send(res, 200, out);
      }

      if (pathname === '/api/auth/mfa/disable' && method === 'POST') {
        const user = requireUser(db, req);
        const body = await readBody(req);
        await disableMfa(db, {
          userId: user.id,
          verifyPassword: async () => {
            const row = db.prepare('select password_hash, password_salt, password_algo from app_user where id = ?').get(user.id);
            return verifyPassword(body.password, { hash: row.password_hash, salt: row.password_salt, algo: row.password_algo });
          },
        });
        return send(res, 200, { ok: true });
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
        const session = resolveSession(db, token);
        if (session && !session.error) {
          revokeSession(db, token, 'logout');
          actorId = session.id;
          audit(db, { actorId: session.id, actorLabel: session.display_name, action: 'auth.logout', entity: 'app_user', entityId: session.id });
        }
        return send(res, 200, { ok: true }, { 'set-cookie': [clearSessionCookie({ secure })] });
      }

      if (pathname === '/api/auth/me' && method === 'GET') {
        const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
        const session = resolveSession(db, token);
        if (!session || session.error) return send(res, 401, { error: session?.error ?? 'unauthenticated' });
        actorId = session.id;
        // refresh the CSRF value on reload so a stale cookie cannot wedge the client
        const csrf = newCsrfToken();
        return send(res, 200, {
          user: session,
          permissions: ROLE_PERMISSIONS[session.role] ?? [],
        }, { 'set-cookie': [csrfCookie(csrf, { secure })] });
      }

      if (pathname === '/api/auth/password' && method === 'POST') {
        const user = requireUser(db, req);          // allowed even when must_change_password
        const body = await readBody(req);
        await changePassword(db, { userId: user.id, currentPassword: body.currentPassword, newPassword: body.newPassword });
        return send(res, 200, { ok: true, reauthRequired: true }, { 'set-cookie': [clearSessionCookie({ secure })] });
      }

      if (pathname === '/api/auth/dev-accounts' && method === 'GET') {
        if (!config.exposeDevAccounts || !['development', 'test'].includes(config.mode)) return send(res, 404, { error: 'not_found' });
        // development only (exposeDevAccounts). The one-click UI submits the real login form, so it
        // needs the seeded password: it comes from the dev credential file, which exists solely for
        // this purpose and is never present in a release build.
        const fromSeed = credentials.filter((c) => c.password).map(({ username, role }) => ({ username, role }));
        if (fromSeed.length) return send(res, 200, fromSeed);
        try {
          const file = readFileSync(join(repoRoot, 'data', 'dev-credentials.txt'), 'utf8');
          const rows = file.split(String.fromCharCode(10))
            .map((l) => l.replace(String.fromCharCode(13), ''))
            .filter((l) => l && !l.startsWith('#'))
            .map((l) => l.split('	'))
            .filter((p) => p.length >= 3)
            .map(([username, role]) => ({ username, role }));
          if (rows.length) return send(res, 200, rows);
        } catch { /* no file: fall through */ }
        return send(res, 200, db.prepare("select username, role from app_user where is_active = 1 order by role, username").all());
      }

      if (pathname === '/api/ready' && method === 'GET') {
        try {
          db.prepare('select 1 as ok').get();
          return send(res, 200, { ready: true, db: config.dbPath, migration: db.prepare('select max(version) v from schema_migration').get().v });
        } catch (err) {
          return send(res, 503, { ready: false, error: err.message });
        }
      }

      if (pathname === '/api/facility' && method === 'GET') {
        requireUser(db, req);
        return send(res, 200, facilityProfile());
      }

      if (pathname === '/api/health' && method === 'GET') {
        const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
        const session = resolveSession(db, token);
        const authed = session && !session.error;
        const cfg2 = ai?.config ?? aiConfig();
        return send(res, 200, {
          ok: true,
          ai: { provider: cfg2.provider, model: cfg2.model, configuredBaseUrl: Object.keys(cfg2.baseUrls ?? {}) },
          ...(authed ? {
            counts: {
              patients: db.prepare('select count(*) c from patient').get().c,
              encounters: db.prepare('select count(*) c from encounter').get().c,
              suggestions: db.prepare('select count(*) c from ai_suggestion').get().c,
              orders: db.prepare('select count(*) c from clinical_order').get().c,
              audit: db.prepare('select count(*) c from audit_event').get().c,
            },
          } : {}),
        });
      }

      /* ------------------------------------------------ staff */

      if (pathname === '/api/users' && method === 'GET') {
        requirePermission(db, req, 'audit.read');
        return send(res, 200, users(db));
      }

      const resetMatch = pathname.match(/^\/api\/users\/(\d+)\/password-reset$/);
      if (resetMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'password.reset');
        const out = await resetPassword(db, { userId: Number(resetMatch[1]), actorId: actor.id, actorLabel: actor.display_name });
        return send(res, 200, { ...out, mustChangePassword: true });
      }

      if (pathname === '/api/bank/deposits' && method === 'POST') {
        const actor = requirePermission(db, req, 'banking.manage');
        const body = await readBody(req, 16 * 1024);
        const out = idempotentPost(db, req, {
          scope: 'bank.deposit', actorId: actor.id, payload: body, status: 201,
          run: () => depositPatientPayment(db, { paymentId: body.paymentId,
            accountId: body.accountId ?? null, reference: body.reference ?? null, actorId: actor.id }),
        });
        return send(res, out.status, out.body);
      }

      /* ------------------------------------------------ accounts payable */

      if (pathname === '/api/payables/summary' && method === 'GET') {
        requirePermission(db, req, 'payables.read');
        return send(res, 200, payablesSummary(db));
      }

      if (pathname === '/api/supplier-invoices' && method === 'GET') {
        requirePermission(db, req, 'payables.read');
        return send(res, 200, listSupplierInvoices(db, {
          supplierId: url.searchParams.get('supplierId') ? Number(url.searchParams.get('supplierId')) : null,
          status: url.searchParams.get('status'),
        }));
      }

      if (pathname === '/api/supplier-invoices' && method === 'POST') {
        const actor = requirePermission(db, req, 'payables.manage');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, createSupplierInvoice(db, { supplierId: body.supplierId, poId: body.poId ?? null,
          number: body.number, invoiceDate: body.invoiceDate, dueDate: body.dueDate ?? null,
          currency: body.currency ?? 'SAR', lines: body.lines ?? [], note: body.note ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/supplier-invoices\/(\d+)$/) && method === 'GET') {
        requirePermission(db, req, 'payables.read');
        const m = pathname.match(/^\/api\/supplier-invoices\/(\d+)$/);
        return send(res, 200, getSupplierInvoice(db, { id: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/supplier-invoices\/(\d+)\/(match|approve)$/) && method === 'POST') {
        const actor = requirePermission(db, req, 'payables.manage');
        const m = pathname.match(/^\/api\/supplier-invoices\/(\d+)\/(match|approve)$/);
        if (m[2] === 'match') return send(res, 200, matchSupplierInvoice(db, { id: Number(m[1]), actorId: actor.id }));
        return send(res, 200, approveSupplierInvoice(db, { id: Number(m[1]), actorId: actor.id }));
      }

      if (pathname === '/api/supplier-payments' && method === 'POST') {
        const actor = requirePermission(db, req, 'payables.manage');
        const body = await readBody(req, 32 * 1024);
        const key = requireIdempotencyKey(req, body);
        return send(res, 201, paySupplier(db, { supplierId: body.supplierId, accountId: body.accountId,
          allocations: body.allocations ?? [], reference: body.reference ?? null,
          idempotencyKey: key, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/supplier-payments\/(\d+)$/) && method === 'GET') {
        requirePermission(db, req, 'payables.read');
        const m = pathname.match(/^\/api\/supplier-payments\/(\d+)$/);
        return send(res, 200, getPayment(db, { id: Number(m[1]) }));
      }

      /* ------------------------------------------------ banking */

      if (pathname === '/api/bank/position' && method === 'GET') {
        requirePermission(db, req, 'banking.read');
        return send(res, 200, cashPosition(db));
      }

      if (pathname === '/api/bank/accounts' && method === 'GET') {
        requirePermission(db, req, 'banking.read');
        return send(res, 200, listAccounts(db));
      }

      if (pathname === '/api/bank/accounts' && method === 'POST') {
        const actor = requirePermission(db, req, 'banking.manage');
        const body = await readBody(req, 16 * 1024);
        return send(res, 201, createAccount(db, { name: body.name, kind: body.kind ?? 'bank',
          currency: body.currency ?? 'SAR', openingBalanceCents: body.openingBalanceCents ?? 0, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/bank\/accounts\/(\d+)$/) && method === 'GET') {
        requirePermission(db, req, 'banking.read');
        const m = pathname.match(/^\/api\/bank\/accounts\/(\d+)$/);
        return send(res, 200, getAccount(db, { id: Number(m[1]) }));
      }

      if (pathname === '/api/bank/transactions' && method === 'GET') {
        requirePermission(db, req, 'banking.read');
        return send(res, 200, listTransactions(db, {
          accountId: url.searchParams.get('accountId') ? Number(url.searchParams.get('accountId')) : null,
          from: url.searchParams.get('from'), to: url.searchParams.get('to'),
          unreconciledOnly: url.searchParams.get('unreconciled') === '1',
        }));
      }

      if (pathname === '/api/bank/transactions' && method === 'POST') {
        const actor = requirePermission(db, req, 'banking.manage');
        const body = await readBody(req, 16 * 1024);
        const out = idempotentPost(db, req, {
          scope: 'bank.transaction', actorId: actor.id, payload: body, status: 201,
          run: () => postTransaction(db, { accountId: body.accountId, kind: body.kind,
            amountCents: body.amountCents, reference: body.reference ?? null,
            paymentId: body.paymentId ?? null, invoiceId: body.invoiceId ?? null,
            note: body.note ?? null, actorId: actor.id }),
        });
        return send(res, out.status, out.body);
      }

      if (pathname === '/api/bank/transfer' && method === 'POST') {
        const actor = requirePermission(db, req, 'banking.manage');
        const body = await readBody(req, 16 * 1024);
        const out = idempotentPost(db, req, {
          scope: 'bank.transfer', actorId: actor.id, payload: body, status: 201,
          run: () => transferFunds(db, { fromAccountId: body.fromAccountId, toAccountId: body.toAccountId,
            amountCents: body.amountCents, destAmountCents: body.destAmountCents ?? null,
            reference: body.reference ?? null, transferredBy: body.transferredBy ?? null,
            actorId: actor.id }),
        });
        return send(res, out.status, out.body);
      }

      if (pathname.match(/^\/api\/bank\/transactions\/(\d+)\/reconcile$/) && method === 'POST') {
        const actor = requirePermission(db, req, 'banking.manage');
        const m = pathname.match(/^\/api\/bank\/transactions\/(\d+)\/reconcile$/);
        const body = await readBody(req, 8 * 1024);
        return send(res, 201, reconcile(db, { transactionId: Number(m[1]), statementRef: body.statementRef, actorId: actor.id }));
      }

      /* ------------------------------------------------ pharmacy worklist */

      if (pathname === '/api/prescriptions/pending' && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, pendingPrescriptions(db, {
          patientId: url.searchParams.get('patientId') ? Number(url.searchParams.get('patientId')) : null,
        }));
      }

      if (pathname.match(/^\/api\/prescriptions\/dispenses\/(\d+)\/return$/) && method === 'POST') {
        const actor = requirePermission(db, req, 'dispense');
        const m = pathname.match(/^\/api\/prescriptions\/dispenses\/(\d+)\/return$/);
        const body = await readBody(req, 16 * 1024);
        return send(res, 201, returnDispense(db, { dispenseId: Number(m[1]), units: body.units ?? null,
          reason: body.reason, disposition: body.disposition ?? 'restock', actorId: actor.id }));
      }

      if (pathname === '/api/stock/expired' && method === 'GET') {
        requirePermission(db, req, 'stock.read');
        return send(res, 200, expiredBatches(db, { drugCode: url.searchParams.get('drugCode') }));
      }

      if (pathname === '/api/stock/expired/writeoff' && method === 'POST') {
        const actor = requirePermission(db, req, 'stock.manage');
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, writeOffExpired(db, { drugCode: body.drugCode, lot: body.lot ?? null,
          reason: body.reason, actorId: actor.id }));
      }

      /* ------------------------------------------------ optical retail */

      if (pathname === '/api/optical/prescriptions' && method === 'GET') {
        requirePermission(db, req, 'optical.read');
        return send(res, 200, listOpticalPrescriptions(db, {
          patientId: url.searchParams.get('patientId') ? Number(url.searchParams.get('patientId')) : null,
        }));
      }

      if (pathname === '/api/optical/prescriptions' && method === 'POST') {
        const actor = requirePermission(db, req, 'optical.manage');
        actorId = actor.id;
        const body = await readBody(req, 32 * 1024);
        return send(res, 201, createPrescription(db, {
          patientId: body.patientId, prescriberId: body.prescriberId ?? actor.id,
          encounterId: body.encounterId ?? null, notes: body.notes ?? null,
          eyes: body.eyes ?? {}, actorId: actor.id,
        }));
      }

      if (pathname.match(/^\/api\/optical\/prescriptions\/(\d+)$/) && method === 'GET') {
        requirePermission(db, req, 'optical.read');
        const m = pathname.match(/^\/api\/optical\/prescriptions\/(\d+)$/);
        return send(res, 200, getPrescription(db, { id: Number(m[1]) }));
      }

      if (pathname === '/api/optical/orders' && method === 'GET') {
        requirePermission(db, req, 'optical.read');
        return send(res, 200, listOpticalOrders(db, {
          status: url.searchParams.get('status'),
          patientId: url.searchParams.get('patientId') ? Number(url.searchParams.get('patientId')) : null,
        }));
      }

      if (pathname === '/api/optical/orders' && method === 'POST') {
        const actor = requirePermission(db, req, 'optical.manage');
        actorId = actor.id;
        const body = await readBody(req, 32 * 1024);
        return send(res, 201, createOpticalOrder(db, {
          patientId: body.patientId, prescriptionId: body.prescriptionId ?? null,
          kind: body.kind ?? 'spectacles', frameCode: body.frameCode ?? null,
          lensCode: body.lensCode ?? null, lensOption: body.lensOption ?? null,
          quantity: body.quantity ?? 1, depositCents: body.depositCents ?? 0, actorId: actor.id,
        }));
      }

      if (pathname.match(/^\/api\/optical\/orders\/(\d+)$/) && method === 'GET') {
        requirePermission(db, req, 'optical.read');
        const m = pathname.match(/^\/api\/optical\/orders\/(\d+)$/);
        return send(res, 200, getOpticalOrder(db, { id: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/optical\/orders\/(\d+)\/advance$/) && method === 'POST') {
        const actor = requirePermission(db, req, 'optical.manage');
        const m = pathname.match(/^\/api\/optical\/orders\/(\d+)\/advance$/);
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, advanceOrder(db, { id: Number(m[1]), to: body.to, reason: body.reason ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/optical\/orders\/(\d+)\/invoice$/) && method === 'POST') {
        const actor = requirePermission(db, req, 'invoice.create');
        const m = pathname.match(/^\/api\/optical\/orders\/(\d+)\/invoice$/);
        return send(res, 201, invoiceOrder(db, { id: Number(m[1]), actorId: actor.id }));
      }

      /* ------------------------------------------------ internal communications */

      if (pathname === '/api/threads' && method === 'GET') {
        const actor = requirePermission(db, req, 'comms.read');
        actorId = actor.id;
        return send(res, 200, listThreads(db, {
          userId: actor.id,
          unreadOnly: url.searchParams.get('unread') === '1',
        }));
      }

      if (pathname === '/api/threads' && method === 'POST') {
        const actor = requirePermission(db, req, 'comms.write');
        actorId = actor.id;
        const body = await readBody(req, 32 * 1024);
        return send(res, 201, createThread(db, {
          subject: body.subject, kind: body.kind ?? 'direct',
          participantIds: body.participantIds ?? [], body: body.body ?? null, actorId: actor.id,
        }));
      }

      if (pathname === '/api/threads/unread' && method === 'GET') {
        const actor = requirePermission(db, req, 'comms.read');
        return send(res, 200, { unread: unreadTotal(db, { userId: actor.id }) });
      }

      if (pathname.match(/^\/api\/stock-takes\/(\d+)\/resync$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/stock-takes\/(\d+)\/resync$/);
        const actor = requirePermission(db, req, 'stock.manage');
        actorId = actor.id;
        const body = await readBody(req, 8 * 1024);
        return send(res, 200, resyncTake(db, { id: Number(m[1]), reason: body.reason ?? null, actorId: actor.id }));
      }

      // ---- supplier returns: receipt-linked, batch-specific, idempotent ---------------------------
      if (pathname.match(/^\/api\/purchase-orders\/(\d+)\/returnable$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/purchase-orders\/(\d+)\/returnable$/);
        requirePermission(db, req, 'purchase.read');
        return send(res, 200, returnable(db, { poId: Number(m[1]) }));
      }

      if (pathname === '/api/supplier-returns' && method === 'GET') {
        requirePermission(db, req, 'purchase.read');
        return send(res, 200, listReturns(db, { poId: url.searchParams.get('poId') ?? null,
          awaitingCredit: url.searchParams.get('awaitingCredit') === '1' }));
      }

      if (pathname === '/api/supplier-returns' && method === 'POST') {
        const actor = requirePermission(db, req, 'purchase.manage');
        actorId = actor.id;
        const body = await readBody(req, 32 * 1024);
        const out = idempotentPost(db, req, {
          scope: 'supplier.return', actorId: actor.id, payload: body, status: 201,
          run: () => createReturn(db, {
            poId: body.poId, reason: body.reason, lines: body.lines,
            idempotencyKey: requireIdempotencyKey(req, body), actorId: actor.id,
          }),
        });
        return send(res, out.status, out.body);
      }

      if (pathname.match(/^\/api\/supplier-returns\/(\d+)$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/supplier-returns\/(\d+)$/);
        requirePermission(db, req, 'purchase.read');
        return send(res, 200, getReturn(db, { id: Number(m[1]) }));
      }

      // ---- supplier credit memos (AP): a return's value drawn against invoices, no cash ----------
      if (pathname.match(/^\/api\/supplier-returns\/(\d+)\/credit$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/supplier-returns\/(\d+)\/credit$/);
        const actor = requirePermission(db, req, 'payables.manage');
        actorId = actor.id;
        const body = await readBody(req, 8 * 1024);
        const out = idempotentPost(db, req, {
          scope: `supplier.credit:${m[1]}`, actorId: actor.id, payload: body, status: 201,
          run: () => issueCreditForReturn(db, {
            returnId: Number(m[1]), idempotencyKey: requireIdempotencyKey(req, body), actorId: actor.id,
          }),
        });
        return send(res, out.status, out.body);
      }



      // ---------------------------------------------------------------- company module -----------------
      if (pathname === '/api/company' && method === 'GET') {
        requirePermission(db, req, 'company.read');
        return send(res, 200, { ...getCompany(db), banks: listCompanyBanks(db),
          accounts: listCompanyAccounts(db), transfers: listCompanyTransfers(db) });
      }

      if (pathname === '/api/company' && method === 'POST') {
        const actor = requirePermission(db, req, 'company.manage');
        actorId = actor.id;
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, updateCompany(db, { ...body, actorId: actor.id }));
      }

      if (pathname === '/api/company/banks' && method === 'GET') {
        requirePermission(db, req, 'company.read');
        return send(res, 200, listCompanyBanks(db));
      }

      if (pathname === '/api/company/banks' && method === 'POST') {
        const actor = requirePermission(db, req, 'company.manage');
        actorId = actor.id;
        const body = await readBody(req, 8 * 1024);
        return send(res, 201, createCompanyBank(db, { ...body, actorId: actor.id }));
      }

      if (pathname === '/api/company/accounts' && method === 'GET') {
        requirePermission(db, req, 'company.read');
        return send(res, 200, listCompanyAccounts(db));
      }

      if (pathname.match(/^\/api\/company\/accounts\/(\d+)$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/company\/accounts\/(\d+)$/);
        const actor = requirePermission(db, req, 'company.manage');
        actorId = actor.id;
        const body = await readBody(req, 8 * 1024);
        return send(res, 200, assignCompanyAccount(db, { accountId: Number(m[1]),
          bankId: body.bankId ?? null, accountNo: body.accountNo ?? null, actorId: actor.id }));
      }

      if (pathname === '/api/company/transfers' && method === 'GET') {
        requirePermission(db, req, 'company.read');
        return send(res, 200, listCompanyTransfers(db, { limit: Number(url.searchParams.get('limit') ?? 50) }));
      }

      // ---------------------------------------------------------------- general ledger ---------------
      if (pathname === '/api/gl' && method === 'GET') {
        requirePermission(db, req, 'gl.read');
        const state = ledgerState(db);
        const trial = state.started ? trialBalance(db) : null;
        return send(res, 200, {
          ...state, pending: pendingCounts(db), trial,
          accounts: listGlAccounts(db).length,
        });
      }

      if (pathname === '/api/gl/accounts' && method === 'GET') {
        requirePermission(db, req, 'gl.read');
        return send(res, 200, listGlAccounts(db));
      }

      if (pathname === '/api/gl/accounts' && method === 'POST') {
        const actor = requirePermission(db, req, 'gl.post');
        actorId = actor.id;
        const body = await readBody(req, 8 * 1024);
        return send(res, 201, createGlAccount(db, { ...body, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/gl\/accounts\/([0-9]+)\/ledger$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/gl\/accounts\/([0-9]+)\/ledger$/);
        requirePermission(db, req, 'gl.read');
        return send(res, 200, accountLedger(db, { code: m[1],
          from: url.searchParams.get('from') ?? null, to: url.searchParams.get('to') ?? null }));
      }

      if (pathname === '/api/gl/periods' && method === 'GET') {
        requirePermission(db, req, 'gl.read');
        return send(res, 200, listPeriods(db));
      }

      if (pathname.match(/^\/api\/gl\/periods\/(.+)\/close$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/gl\/periods\/(.+)\/close$/);
        const actor = requirePermission(db, req, 'gl.close');
        actorId = actor.id;
        const body = await readBody(req, 8 * 1024);
        return send(res, 200, closePeriod(db, { code: decodeURIComponent(m[1]),
          actorId: actor.id, reopen: body.reopen === true }));
      }

      if (pathname === '/api/gl/journals' && method === 'GET') {
        requirePermission(db, req, 'gl.read');
        return send(res, 200, listJournals(db, {
          from: url.searchParams.get('from') ?? null, to: url.searchParams.get('to') ?? null,
          account: url.searchParams.get('account') ?? null,
          limit: Number(url.searchParams.get('limit') ?? 200),
        }));
      }

      if (pathname === '/api/gl/journals' && method === 'POST') {
        const actor = requirePermission(db, req, 'gl.post');
        actorId = actor.id;
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, postJournal(db, {
          entryDate: body.entryDate, memo: body.memo, lines: body.lines,
          sourceKind: 'manual', sourceId: null,
          eventKey: body.eventKey ?? null, actorId: actor.id,
        }));
      }

      if (pathname.match(/^\/api\/gl\/journals\/(\d+)$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/gl\/journals\/(\d+)$/);
        requirePermission(db, req, 'gl.read');
        return send(res, 200, getJournal(db, Number(m[1])));
      }

      if (pathname.match(/^\/api\/gl\/journals\/(\d+)\/reverse$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/gl\/journals\/(\d+)\/reverse$/);
        const actor = requirePermission(db, req, 'gl.post');
        actorId = actor.id;
        const body = await readBody(req, 8 * 1024);
        return send(res, 201, reverseJournal(db, { id: Number(m[1]),
          reason: body.reason, entryDate: body.entryDate ?? null, actorId: actor.id }));
      }

      if (pathname === '/api/gl/trial-balance' && method === 'GET') {
        requirePermission(db, req, 'gl.read');
        return send(res, 200, trialBalance(db, {
          from: url.searchParams.get('from') ?? null, to: url.searchParams.get('to') ?? null,
          code: url.searchParams.get('period') ?? null,
        }));
      }

      if (pathname === '/api/gl/income-statement' && method === 'GET') {
        requirePermission(db, req, 'gl.read');
        return send(res, 200, incomeStatement(db, {
          from: url.searchParams.get('from') ?? null, to: url.searchParams.get('to') ?? null,
        }));
      }

      if (pathname === '/api/gl/balance-sheet' && method === 'GET') {
        requirePermission(db, req, 'gl.read');
        return send(res, 200, balanceSheet(db, { asOf: url.searchParams.get('asOf') ?? null }));
      }

      if (pathname === '/api/gl/mappings' && method === 'GET') {
        requirePermission(db, req, 'gl.read');
        return send(res, 200, listMappings(db));
      }

      if (pathname === '/api/gl/mappings' && method === 'POST') {
        const actor = requirePermission(db, req, 'gl.post');
        actorId = actor.id;
        const body = await readBody(req, 8 * 1024);
        return send(res, 200, setMapping(db, { ...body, actorId: actor.id }));
      }

      if (pathname === '/api/gl/start' && method === 'POST') {
        const actor = requirePermission(db, req, 'gl.post');
        actorId = actor.id;
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, startLedger(db, { cutoff: body.cutoff, balances: body.balances ?? [],
          reason: body.reason, actorId: actor.id, dryRun: body.dryRun === true }));
      }

      // ---- the drug catalogue (the item the reference calls VS_Item) ------------------------------
      if (pathname === '/api/drugs' && method === 'POST') {
        const actor = requirePermission(db, req, 'stock.manage');
        const body = await readBody(req);
        return send(res, 201, addDrug(db, { ...body, actorId: actor.id }));
      }

      if (pathname.startsWith('/api/drugs/') && pathname.endsWith('/billable') && method === 'POST') {
        const code = decodeURIComponent(pathname.slice('/api/drugs/'.length, -'/billable'.length));
        const actor = requirePermission(db, req, 'stock.manage');
        const body = await readBody(req);
        return send(res, 200, setDrugBillable(db, { code, billable: body.billable !== false, actorId: actor.id }));
      }

      // ---- the integrated chart, problems and consultations (HM7-03/04) ---------------------------
      if (pathname.match(/^\/api\/patients\/(\d+)\/chart$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/patients\/(\d+)\/chart$/);
        requirePermission(db, req, 'patient.read');
        return send(res, 200, chartFor(db, { patientId: Number(m[1]) }));
      }
      if (pathname.match(/^\/api\/patients\/(\d+)\/problems$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/patients\/(\d+)\/problems$/);
        requirePermission(db, req, 'patient.read');
        const url = new URL(req.url, 'http://x');
        return send(res, 200, problemsFor(db, { patientId: Number(m[1]), status: url.searchParams.get('status') }));
      }
      if (pathname.match(/^\/api\/patients\/(\d+)\/problems$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/patients\/(\d+)\/problems$/);
        const actor = requirePermission(db, req, 'note.create');
        const body = await readBody(req);
        return send(res, 201, addProblem(db, { patientId: Number(m[1]), ...body, actorId: actor.id }));
      }
      if (pathname.match(/^\/api\/problems\/(\d+)\/resolve$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/problems\/(\d+)\/resolve$/);
        const actor = requirePermission(db, req, 'note.create');
        const body = await readBody(req).catch(() => ({}));
        return send(res, 200, resolveProblem(db, { problemId: Number(m[1]), note: body.note ?? null, actorId: actor.id }));
      }
      if (pathname.match(/^\/api\/encounters\/(\d+)\/consultation$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/encounters\/(\d+)\/consultation$/);
        const actor = requirePermission(db, req, 'note.create');
        return send(res, 201, startConsultation(db, { encounterId: Number(m[1]), actorId: actor.id }));
      }
      if (pathname.match(/^\/api\/encounters\/(\d+)\/consultation$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/encounters\/(\d+)\/consultation$/);
        requirePermission(db, req, 'patient.read');
        return send(res, 200, consultationsFor(db, { encounterId: Number(m[1]) }));
      }
      if (pathname.match(/^\/api\/consultations\/(\d+)\/close$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/consultations\/(\d+)\/close$/);
        const actor = requirePermission(db, req, 'note.create');
        const body = await readBody(req).catch(() => ({}));
        return send(res, 200, closeConsultation(db, { consultationId: Number(m[1]), summary: body.summary ?? null,
          plan: body.plan ?? null, actorId: actor.id }));
      }
      if (pathname.match(/^\/api\/consultations\/(\d+)\/amend$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/consultations\/(\d+)\/amend$/);
        const actor = requirePermission(db, req, 'note.create');
        const body = await readBody(req).catch(() => ({}));
        return send(res, 200, amendConsultation(db, { consultationId: Number(m[1]), summary: body.summary ?? null,
          plan: body.plan ?? null, actorId: actor.id }));
      }
      if (pathname.match(/^\/api\/consultations\/(\d+)\/unlock$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/consultations\/(\d+)\/unlock$/);
        const actor = requirePermission(db, req, 'patient.override');
        const body = await readBody(req).catch(() => ({}));
        return send(res, 200, unlockConsultation(db, { consultationId: Number(m[1]), reason: body.reason ?? null, actorId: actor.id }));
      }

      // ---- imaging studies: metadata and report, no pixels (HM7-10/11) ---------------------------
      if (pathname.match(/^\/api\/orders\/(\d+)\/studies$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/orders\/(\d+)\/studies$/);
        const actor = requirePermission(db, req, 'order.create');
        const body = await readBody(req);
        return send(res, 201, addImagingStudy(db, { orderId: Number(m[1]), ...body, actorId: actor.id }));
      }
      if (pathname.match(/^\/api\/orders\/(\d+)\/studies$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/orders\/(\d+)\/studies$/);
        requirePermission(db, req, 'patient.read');
        return send(res, 200, imagingStudies(db, { orderId: Number(m[1]) }));
      }

      // ---- patient materials: kits issued to a patient (HM7-25) -----------------------------------
      if (pathname === '/api/boms' && method === 'GET') {
        requirePermission(db, req, 'stock.read');
        return send(res, 200, listBoms(db));
      }
      if (pathname === '/api/boms' && method === 'POST') {
        const actor = requirePermission(db, req, 'stock.manage');
        const body = await readBody(req);
        return send(res, 201, addBom(db, { ...body, actorId: actor.id }));
      }
      if (pathname.match(/^\/api\/boms\/([^/]+)$/) && method === 'GET') {
        requirePermission(db, req, 'stock.read');
        return send(res, 200, bomDetail(db, decodeURIComponent(pathname.match(/^\/api\/boms\/([^/]+)$/)[1])));
      }
      if (pathname.match(/^\/api\/encounters\/(\d+)\/materials$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/encounters\/(\d+)\/materials$/);
        // issuing a dressing is a dispensing act, which a nurse may perform; write-offs and stock edits still need stock.manage
        const actor = requirePermission(db, req, 'dispense');
        const body = await readBody(req);
        return send(res, 201, issueMaterials(db, { encounterId: Number(m[1]), ...body, actorId: actor.id }));
      }
      if (pathname.match(/^\/api\/encounters\/(\d+)\/materials$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/encounters\/(\d+)\/materials$/);
        requirePermission(db, req, 'patient.read');
        return send(res, 200, materialsFor(db, { encounterId: Number(m[1]) }));
      }
      if (pathname.match(/^\/api\/materials\/(\d+)\/return$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/materials\/(\d+)\/return$/);
        const actor = requirePermission(db, req, 'dispense');
        const body = await readBody(req);
        return send(res, 200, returnMaterial(db, { materialId: Number(m[1]), ...body, actorId: actor.id }));
      }

      // ---- the treatment-plan code workflow (HM7-27) ----------------------------------------------
      if (pathname === '/api/treatment-plans/templates' && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, listPlanTemplates(db));
      }
      if (pathname === '/api/treatment-plans/templates' && method === 'POST') {
        const actor = requirePermission(db, req, 'form.manage');
        const body = await readBody(req);
        return send(res, 201, addTemplate(db, { ...body, actorId: actor.id }));
      }
      if (pathname.match(/^\/api\/treatment-plans\/templates\/([^/]+)$/) && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, templateDetail(db, decodeURIComponent(pathname.match(/^\/api\/treatment-plans\/templates\/([^/]+)$/)[1])));
      }
      if (pathname.match(/^\/api\/encounters\/(\d+)\/treatment-plan$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/encounters\/(\d+)\/treatment-plan$/);
        const actor = requirePermission(db, req, 'order.create');
        const body = await readBody(req);
        return send(res, 201, assignPlan(db, { encounterId: Number(m[1]), ...body, actorId: actor.id }));
      }
      if (pathname.match(/^\/api\/encounters\/(\d+)\/treatment-plan$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/encounters\/(\d+)\/treatment-plan$/);
        requirePermission(db, req, 'patient.read');
        return send(res, 200, plansFor(db, { encounterId: Number(m[1]) }));
      }
      if (pathname.match(/^\/api\/treatment-plans\/(\d+)\/codes$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/treatment-plans\/(\d+)\/codes$/);
        requirePermission(db, req, 'patient.read');
        return send(res, 200, planCodes(db, Number(m[1])));
      }
      if (pathname.match(/^\/api\/treatment-plans\/(\d+)$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/treatment-plans\/(\d+)$/);
        requirePermission(db, req, 'patient.read');
        return send(res, 200, planDetail(db, Number(m[1])));
      }
      if (pathname.match(/^\/api\/treatment-plans\/(\d+)\/entries\/(\d+)\/(complete|dismiss)$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/treatment-plans\/(\d+)\/entries\/(\d+)\/(complete|dismiss)$/);
        const actor = requirePermission(db, req, 'order.create');
        const body = await readBody(req).catch(() => ({}));
        const args = { planId: Number(m[1]), entryId: Number(m[2]), actorId: actor.id,
          ...(m[3] === 'complete' ? { note: body.note ?? null } : { reason: body.reason ?? null }) };
        return send(res, 200, m[3] === 'complete' ? completeEntry(db, args) : dismissEntry(db, args));
      }

      // ---- opening stock (HM7-31) -----------------------------------------------------------------
      if (pathname === '/api/stock/opening' && method === 'GET') {
        requirePermission(db, req, 'stock.read');
        const url = new URL(req.url, 'http://x');
        return send(res, 200, openingStockRecords(db, { drugCode: url.searchParams.get('drug') }));
      }
      if (pathname === '/api/stock/opening' && method === 'POST') {
        const actor = requirePermission(db, req, 'stock.manage');
        const body = await readBody(req);
        return send(res, 201, openingStock(db, { ...body, actorId: actor.id }));
      }

      // ---- tariffs are owner configuration (HM7-15 / HM7-14) --------------------------------------
      if (pathname === '/api/tariffs' && method === 'POST') {
        const actor = requirePermission(db, req, 'tariff.manage');
        const body = await readBody(req);
        return send(res, 200, upsertTariff(db, { ...body, actorId: actor.id }));
      }

      // ---- the front-desk queue (HM7-19) ----------------------------------------------------------
      if (pathname === '/api/checkins' && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        const url = new URL(req.url, 'http://x');
        if (url.searchParams.get('times') === 'today') return send(res, 200, waitingTimes(db));
        return send(res, 200, checkinQueue(db, { status: url.searchParams.get('status') }));
      }
      if (pathname === '/api/checkins' && method === 'POST') {
        const actor = requirePermission(db, req, 'patient.read');
        const body = await readBody(req);
        return send(res, 201, arriveCheckin(db, { encounterId: Number(body.encounterId), room: body.room ?? null, actorId: actor.id }));
      }
      if (pathname.match(/^\/api\/checkins\/(\d+)\/(call|start|close|leave)$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/checkins\/(\d+)\/(call|start|close|leave)$/);
        const actor = requirePermission(db, req, 'patient.read');
        const to = { call: 'called', start: 'in_consultation', close: 'done', leave: 'left' }[m[2]];
        return send(res, 200, advanceCheckin(db, { checkinId: Number(m[1]), to, actorId: actor.id }));
      }

      // ---- nursing records (HM7-20) ----------------------------------------------------------------
      if (pathname === '/api/nursing/templates' && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, nursingTemplates(db));
      }
      if (pathname === '/api/nursing/notes' && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        const url = new URL(req.url, 'http://x');
        return send(res, 200, nursingNotes(db, {
          encounterId: url.searchParams.get('encounterId'),
          wardId: url.searchParams.get('wardId'),
          limit: url.searchParams.get('limit'),
        }));
      }
      if (pathname === '/api/nursing/notes' && method === 'POST') {
        const actor = requirePermission(db, req, 'nursing.record');
        const body = await readBody(req);
        return send(res, 201, addNursingNote(db, { ...body, actorId: actor.id }));
      }
      if (pathname === '/api/nursing/handover' && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        const url = new URL(req.url, 'http://x');
        return send(res, 200, handovers(db, { wardId: url.searchParams.get('wardId') }));
      }
      if (pathname === '/api/nursing/handover' && method === 'POST') {
        const actor = requirePermission(db, req, 'nursing.record');
        const body = await readBody(req);
        return send(res, 201, addHandover(db, { ...body, actorId: actor.id }));
      }

      // ---- pharmacist verification and the controlled-drug register (HM7-13) ----------------------
      if (pathname.match(/^\/api\/prescriptions\/(\d+)\/verify$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/prescriptions\/(\d+)\/verify$/);
        // releasing a controlled drug is a clinical act: stock.manage is not enough on its own
        const actor = requirePermission(db, req, 'pharmacy.verify');
        const body = await readBody(req).catch(() => ({}));
        return send(res, 200, verifyPrescription(db, { prescriptionId: Number(m[1]), note: body.note ?? null, actorId: actor.id }));
      }
      if (pathname === '/api/controlled-register' && method === 'GET') {
        requirePermission(db, req, 'audit.read');
        const url = new URL(req.url, 'http://x');
        const drug = url.searchParams.get('drug');
        return send(res, 200, db.prepare(`select r.*, d.name as drug_name, u.display_name as actor,
                                                 w.display_name as witness
                                          from controlled_drug_register r
                                          join drug_catalogue d on d.code = r.drug_code
                                          join app_user u on u.id = r.actor_id
                                          left join app_user w on w.id = r.witness_id
                                          ${drug ? 'where r.drug_code = ?' : ''}
                                          order by r.at desc, r.id desc limit 200`).all(...(drug ? [drug] : [])));
      }

      // ---- tariffs and encounter billing (HM7-15) -------------------------------------------------
      if (pathname === '/api/tariffs' && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        const url = new URL(req.url, 'http://x');
        return send(res, 200, tariffs(db, { kind: url.searchParams.get('kind'), q: url.searchParams.get('q') }));
      }
      if (pathname.match(/^\/api\/encounters\/(\d+)\/invoice$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/encounters\/(\d+)\/invoice$/);
        const actor = requirePermission(db, req, 'invoice.create');
        const body = await readBody(req);
        return send(res, 201, invoiceForEncounter(db, { encounterId: Number(m[1]), items: body.items ?? [], actorId: actor.id }));
      }

      if (pathname === '/api/gl/sync' && method === 'POST') {
        const actor = requirePermission(db, req, 'gl.post');
        actorId = actor.id;
        return send(res, 200, syncLedger(db));
      }

      if (pathname === '/api/gl/opening-proposal' && method === 'GET') {
        requirePermission(db, req, 'gl.read');
        return send(res, 200, openingProposal(db));
      }

      if (pathname === '/api/gl/reconciliation' && method === 'GET') {
        requirePermission(db, req, 'gl.read');
        return send(res, 200, reconcileLedger(db));
      }

      if (pathname === '/api/supplier-credits' && method === 'GET') {
        requirePermission(db, req, 'payables.read');
        return send(res, 200, listCredits(db, {
          supplierId: url.searchParams.get('supplierId') ?? null,
          state: url.searchParams.get('state') ?? null,
        }));
      }

      if (pathname === '/api/supplier-credits/unapplied' && method === 'GET') {
        requirePermission(db, req, 'payables.read');
        return send(res, 200, unappliedCredits(db, { supplierId: url.searchParams.get('supplierId') ?? null }));
      }

      if (pathname.match(/^\/api\/supplier-credits\/(\d+)$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/supplier-credits\/(\d+)$/);
        requirePermission(db, req, 'payables.read');
        return send(res, 200, getCredit(db, { id: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/supplier-credits\/(\d+)\/allocate$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/supplier-credits\/(\d+)\/allocate$/);
        const actor = requirePermission(db, req, 'payables.manage');
        actorId = actor.id;
        const body = await readBody(req, 8 * 1024);
        return send(res, 200, allocateCredit(db, {
          id: Number(m[1]), invoiceId: body.invoiceId, amountCents: body.amountCents ?? null, actorId: actor.id,
        }));
      }

      if (pathname.match(/^\/api\/supplier-credits\/(\d+)\/refund$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/supplier-credits\/(\d+)\/refund$/);
        requirePermission(db, req, 'payables.manage');
        const actor = requirePermission(db, req, 'refund.issue');
        actorId = actor.id;
        const body = await readBody(req, 8 * 1024);
        return send(res, 201, refundCredit(db, {
          id: Number(m[1]), accountId: body.accountId, amountCents: body.amountCents ?? null,
          reference: body.reference ?? null, actorId: actor.id,
        }));
      }

      // ---- stock take: count document, variance posting, valuation -----------------------------
      if (pathname === '/api/stock/valuation' && method === 'GET') {
        requirePermission(db, req, 'stock.read');
        return send(res, 200, valuation(db));
      }

      if (pathname === '/api/stock-takes' && method === 'GET') {
        requirePermission(db, req, 'stock.read');
        return send(res, 200, listTakes(db));
      }

      if (pathname === '/api/stock-takes' && method === 'POST') {
        const actor = requirePermission(db, req, 'stock.manage');
        actorId = actor.id;
        const body = await readBody(req, 16 * 1024);
        return send(res, 201, openTake(db, { note: body.note ?? null, drugCodes: body.drugCodes ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/stock-takes\/(\d+)$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/stock-takes\/(\d+)$/);
        requirePermission(db, req, 'stock.read');
        return send(res, 200, getTake(db, { id: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/stock-takes\/(\d+)\/lines$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/stock-takes\/(\d+)\/lines$/);
        const actor = requirePermission(db, req, 'stock.manage');
        actorId = actor.id;
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, recordCount(db, {
          id: Number(m[1]), drugCode: body.drugCode, countedUnits: body.countedUnits,
          unitCostCents: body.unitCostCents ?? null,
        }));
      }

      if (pathname.match(/^\/api\/stock-takes\/(\d+)\/post$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/stock-takes\/(\d+)\/post$/);
        const actor = requirePermission(db, req, 'stock.manage');
        actorId = actor.id;
        return send(res, 200, postTake(db, { id: Number(m[1]), actorId: actor.id }));
      }

      // ---- reports: datasets, templates, rendering, export -------------------------------------
      if (pathname === '/api/reports/datasets' && method === 'GET') {
        requirePermission(db, req, 'report.read');
        return send(res, 200, listDatasets());
      }

      if (pathname === '/api/reports/folders' && method === 'GET') {
        requirePermission(db, req, 'report.read');
        return send(res, 200, listReportFolders(db));
      }

      if (pathname === '/api/reports/folders' && method === 'POST') {
        const actor = requirePermission(db, req, 'report.manage');
        actorId = actor.id;
        const body = await readBody(req, 8 * 1024);
        return send(res, 201, createReportFolder(db, { name: body.name, actorId: actor.id }));
      }

      if (pathname === '/api/reports/templates' && method === 'GET') {
        const actor = requirePermission(db, req, 'report.read');
        return send(res, 200, listReportTemplates(db, { role: actor.role }));
      }

      if (pathname === '/api/reports/templates' && method === 'POST') {
        const actor = requirePermission(db, req, 'report.manage');
        actorId = actor.id;
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, createReportTemplate(db, {
          name: body.name, dataset: body.dataset, columns: body.columns, filters: body.filters ?? [],
          sort: body.sort ?? [], layout: body.layout ?? {}, readRoles: body.readRoles ?? '',
          writeRoles: body.writeRoles ?? '', folder: body.folder ?? null, actorId: actor.id,
        }));
      }

      if (pathname.match(/^\/api\/reports\/templates\/(\d+)$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/reports\/templates\/(\d+)$/);
        const actor = requirePermission(db, req, 'report.read');
        return send(res, 200, getReportTemplate(db, { id: Number(m[1]), role: actor.role }));
      }

      if (pathname.match(/^\/api\/reports\/templates\/(\d+)$/) && method === 'PATCH') {
        const m = pathname.match(/^\/api\/reports\/templates\/(\d+)$/);
        const actor = requirePermission(db, req, 'report.manage');
        actorId = actor.id;
        const body = await readBody(req, 64 * 1024);
        return send(res, 200, updateReportTemplate(db, { id: Number(m[1]), version: body.version, patch: body, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/reports\/templates\/(\d+)\/run$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/reports\/templates\/(\d+)\/run$/);
        const actor = requirePermission(db, req, 'report.read');
        actorId = actor.id;
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, runReport(db, {
          id: Number(m[1]), params: body.params ?? {}, role: actor.role, actorId: actor.id,
          format: body.format === 'print' ? 'print' : 'preview',
        }));
      }

      if (pathname.match(/^\/api\/reports\/templates\/(\d+)\/export\.csv$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/reports\/templates\/(\d+)\/export\.csv$/);
        const actor = requirePermission(db, req, 'report.read');
        actorId = actor.id;
        const params = {};
        for (const [k, v] of url.searchParams.entries()) params[k] = v;
        const out = runReport(db, { id: Number(m[1]), params, role: actor.role, actorId: actor.id, format: 'csv' });
        const csv = csvFor(out);
        res.writeHead(200, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="${out.template.name.replace(/[^\w.-]+/g, '_')}.csv"`,
          'cache-control': 'no-store',
        });
        return res.end(csv + String.fromCharCode(13) + String.fromCharCode(10));
      }

      if (pathname.match(/^\/api\/reports\/templates\/(\d+)\/runs$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/reports\/templates\/(\d+)\/runs$/);
        requirePermission(db, req, 'report.read');
        return send(res, 200, listReportRuns(db, { id: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/threads\/(\d+)$/) && method === 'GET') {
        const actor = requirePermission(db, req, 'comms.read');
        const m = pathname.match(/^\/api\/threads\/(\d+)$/);
        return send(res, 200, getThread(db, { threadId: Number(m[1]), userId: actor.id }));
      }

      if (pathname.match(/^\/api\/threads\/(\d+)\/messages$/) && method === 'POST') {
        const actor = requirePermission(db, req, 'comms.write');
        const m = pathname.match(/^\/api\/threads\/(\d+)\/messages$/);
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, postMessage(db, { threadId: Number(m[1]), body: body.body, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/threads\/(\d+)\/read$/) && method === 'POST') {
        const actor = requirePermission(db, req, 'comms.read');
        const m = pathname.match(/^\/api\/threads\/(\d+)\/read$/);
        const body = await readBody(req, 8 * 1024);
        return send(res, 200, markRead(db, { threadId: Number(m[1]), userId: actor.id, upToId: body.upToId ?? null }));
      }

      if (pathname.match(/^\/api\/threads\/(\d+)\/close$/) && method === 'POST') {
        const actor = requirePermission(db, req, 'comms.write');
        const m = pathname.match(/^\/api\/threads\/(\d+)\/close$/);
        return send(res, 200, closeThread(db, { threadId: Number(m[1]), actorId: actor.id }));
      }

      /* ------------------------------------------------ tasks and events */

      if (pathname === '/api/work-items' && method === 'GET') {
        requirePermission(db, req, 'task.read');
        return send(res, 200, listWorkItems(db, {
          status: url.searchParams.get('status'),
          assigneeId: url.searchParams.get('assigneeId'),
          kind: url.searchParams.get('kind'),
          patientId: url.searchParams.get('patientId'),
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
        }));
      }

      if (pathname === '/api/work-items' && method === 'POST') {
        const actor = requirePermission(db, req, 'task.manage');
        actorId = actor.id;
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, createWorkItem(db, {
          kind: body.kind ?? 'task', title: body.title, detail: body.detail ?? null,
          priority: body.priority ?? 'normal', dueAt: body.dueAt ?? null,
          startsAt: body.startsAt ?? null, endsAt: body.endsAt ?? null,
          assigneeId: body.assigneeId ?? null, patientId: body.patientId ?? null,
          encounterId: body.encounterId ?? null, actorId: actor.id,
        }));
      }

      if (pathname.match(/^\/api\/work-items\/due$/) && method === 'GET') {
        requirePermission(db, req, 'task.read');
        return send(res, 200, dueWorkItems(db, { withinHours: Number(url.searchParams.get('withinHours') ?? 24) }));
      }

      if (pathname.match(/^\/api\/work-items\/(\d+)$/) && method === 'GET') {
        requirePermission(db, req, 'task.read');
        const m = pathname.match(/^\/api\/work-items\/(\d+)$/);
        return send(res, 200, getWorkItem(db, { id: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/work-items\/(\d+)\/(assign|start|complete|reopen|cancel)$/) && method === 'POST') {
        const actor = requirePermission(db, req, 'task.manage');
        const m = pathname.match(/^\/api\/work-items\/(\d+)\/(assign|start|complete|reopen|cancel)$/);
        const id = Number(m[1]);
        const body = await readBody(req, 32 * 1024);
        if (m[2] === 'assign') return send(res, 200, assignWorkItem(db, { id, assigneeId: body.assigneeId ?? null, actorId: actor.id }));
        if (m[2] === 'start') return send(res, 200, startWorkItem(db, { id, actorId: actor.id }));
        if (m[2] === 'complete') return send(res, 200, completeWorkItem(db, { id, actorId: actor.id, note: body.note ?? null }));
        if (m[2] === 'reopen') return send(res, 200, reopenWorkItem(db, { id, actorId: actor.id }));
        return send(res, 200, cancelWorkItem(db, { id, reason: body.reason, actorId: actor.id }));
      }

      /* ------------------------------------------------ patients */

      if (pathname === '/api/patients' && method === 'POST') {
        const actor = requirePermission(db, req, 'patient.create');
        actorId = actor.id;
        const body = await readBody(req);
        // overriding the duplicate check is a supervisory act, not a registrar one
        if (body.allowDuplicate) requirePermission(db, req, 'patient.override');
        try {
          const patient = registerPatient(db, {
            givenName: body.givenName, familyName: body.familyName,
            dateOfBirth: body.dateOfBirth ?? null, sex: body.sex ?? null,
            phone: body.phone ?? null, email: body.email ?? null,
            addressLine: body.addressLine ?? null, city: body.city ?? null,
            bloodGroup: body.bloodGroup ?? null, nationalId: body.nationalId ?? null,
            preferredLanguage: body.preferredLanguage ?? null, actorId: actor.id,
            allowDuplicate: Boolean(body.allowDuplicate),
            duplicateReason: body.duplicateReason ?? null,
          });
          return send(res, 201, patient);
        } catch (err) {
          if (err && err.code && typeof err.code === 'string' && err.code !== 'SQLITE_CONSTRAINT') {
            return send(res, 400, { error: err.code, ...err.details });
          }
          throw err;
        }
      }

      if (pathname === '/api/patients' && method === 'GET') {
        const actor = requirePermission(db, req, 'patient.search');
        actorId = actor.id;
        const q = url.searchParams.get('q') ?? '';
        const rows = searchPatients(db, q);
        if (q.trim() && rows.length) {
          audit(db, { actorId: actor.id, actorLabel: actor.display_name, action: 'patient.search', entity: 'patient', detail: { q, hits: rows.length } });
        }
        return send(res, 200, rows);
      }

      const patientMatch = pathname.match(/^\/api\/patients\/(\d+)$/);
      if (patientMatch && method === 'GET') {
        const actor = requirePermission(db, req, 'patient.read');
        actorId = actor.id;
        const patient = getPatient(db, Number(patientMatch[1]));
        if (!patient) return send(res, 404, { error: 'patient_not_found' });
        audit(db, { actorId: actor.id, actorLabel: actor.display_name, action: 'patient.read', entity: 'patient', entityId: patient.id });
        return send(res, 200, patient);
      }

      /* ------------------------------------------------ encounters */

      const encMatch = pathname.match(/^\/api\/encounters\/(\d+)$/);
      if (pathname === '/api/encounters' && method === 'POST') {
        const actor = requirePermission(db, req, 'encounter.create');
        actorId = actor.id;
        const body = await readBody(req);
        if (!body.patientId) return send(res, 400, { error: 'patient_required' });
        try {
          return send(res, 201, createEncounter(db, {
            patientId: Number(body.patientId), kind: body.kind ?? 'ed',
            chiefComplaint: body.chiefComplaint ?? null,
            triageLevel: body.triageLevel ?? null, locationId: body.locationId ?? null,
            practitionerId: body.practitionerId ?? actor.id, actorId: actor.id,
          }));
        } catch (err) {
          if (err.message === 'patient_not_found') return send(res, 404, { error: 'patient_not_found' });
          if (err.message === 'bad_kind') return send(res, 400, { error: 'bad_kind' });
          throw err;
        }
      }
      if (encMatch && method === 'GET') {
        const actor = requirePermission(db, req, 'patient.read');
        actorId = actor.id;
        const enc = getEncounter(db, Number(encMatch[1]));
        if (!enc) return send(res, 404, { error: 'encounter_not_found' });
        return send(res, 200, enc);
      }

      const noteMatch = pathname.match(/^\/api\/encounters\/(\d+)\/notes$/);
      if (noteMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'note.create');
        actorId = actor.id;
        const encId = Number(noteMatch[1]);
        if (!db.prepare('select id from encounter where id = ?').get(encId)) return send(res, 404, { error: 'encounter_not_found' });
        const body = await readBody(req);
        if (!body.body || !String(body.body).trim()) return send(res, 400, { error: 'body_required' });
        const note = createNote(db, {
          encounterId: encId, authorId: actor.id,
          kind: body.kind ?? 'progress', body: String(body.body).trim(), source: 'human',
        });
        return send(res, 201, note);
      }

      const sumMatch = pathname.match(/^\/api\/encounters\/(\d+)\/summary$/);
      if (sumMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'ai.suggest');
        actorId = actor.id;
        const payload = await readBody(req).catch(() => ({}));
        const out = await summarizeEncounter(db, {
          encounterId: Number(sumMatch[1]), actorId: actor.id,
          promptName: payload.promptName, provider: payload.provider, model: payload.model, ai,
        });
        if (out.error) {
          const status = out.error === 'encounter_not_found' ? 404 : out.error === 'missing_key' ? 503
            : out.error === 'prompt_not_found' ? 500 : 502;
          return send(res, status, { error: out.error, message: out.message });
        }
        return send(res, 201, out);
      }

      /* ------------------------------------------------ orders */

      const ordersMatch = pathname.match(/^\/api\/encounters\/(\d+)\/orders$/);
      if (ordersMatch && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, listOrders(db, Number(ordersMatch[1])));
      }

      if (ordersMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'order.create');
        actorId = actor.id;
        const body = await readBody(req);
        // an order may name a catalogue entry instead of a free-text code/label
        let code = body.code ?? null;
        let label = body.label ?? null;
        let kind = body.kind ?? null;
        if (body.catalogueCode) {
          const entry = getTest(db, body.catalogueCode);
          if (!entry) return send(res, 400, { error: 'unknown_code', message: `"${body.catalogueCode}" is not in the test catalogue.` });
          code = code ?? entry.code;
          label = label ?? entry.label;
          kind = kind ?? entry.kind;
        }
        const order = createOrder(db, {
          encounterId: Number(ordersMatch[1]), actorId: actor.id,
          kind, code, label,
          priority: body.priority ?? 'routine', clinicalNote: body.clinicalNote ?? null,
        });
        return send(res, 201, order);
      }

      const collectMatch = pathname.match(/^\/api\/orders\/(\d+)\/collect$/);
      if (collectMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'specimen.collect');
        actorId = actor.id;
        const body = await readBody(req).catch(() => ({}));
        return send(res, 201, collectSpecimen(db, { orderId: Number(collectMatch[1]), actorId: actor.id, container: body.container ?? null }));
      }

      const resultMatch = pathname.match(/^\/api\/orders\/(\d+)\/results$/);
      if (resultMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'result.enter');
        actorId = actor.id;
        const body = await readBody(req);
        if (body.finalize && !can(actor, 'result.finalize')) {
          throw new HttpError(403, 'forbidden', `Your role (${actor.role}) cannot finalise a result.`);
        }
        const result = addResult(db, {
          orderId: Number(resultMatch[1]), actorId: actor.id,
          valueNum: body.valueNum ?? null, valueText: body.valueText ?? null,
          unit: body.unit ?? null, refRange: body.refRange ?? null,
          flag: body.flag ?? null, comment: body.comment ?? null,
          finalize: !!body.finalize,
        });
        return send(res, 201, result);
      }

      const cancelMatch = pathname.match(/^\/api\/orders\/(\d+)\/cancel$/);
      if (cancelMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'order.cancel');
        actorId = actor.id;
        const body = await readBody(req);
        return send(res, 200, cancelOrder(db, { orderId: Number(cancelMatch[1]), actorId: actor.id, reason: body.reason }));
      }

      /* ------------------------------------------------ catalogues & documents */

      if (pathname === '/api/diagnoses' && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, searchDiagnoses(db, url.searchParams.get('q') ?? '',
          Math.min(Number(url.searchParams.get('limit') ?? 25) || 25, 100)));
      }

      if (pathname === '/api/tests' && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, searchTests(db, url.searchParams.get('q') ?? '',
          Math.min(Number(url.searchParams.get('limit') ?? 25) || 25, 100)));
      }

      const dxMatch = pathname.match(/^\/api\/encounters\/(\d+)\/diagnoses$/);
      if (dxMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'diagnosis.create');
        actorId = actor.id;
        const body = await readBody(req);
        if (!body.code) return send(res, 400, { error: 'code_required' });
        const dx = addDiagnosis(db, {
          encounterId: Number(dxMatch[1]), code: body.code,
          certainty: body.certainty ?? null, isPrimary: !!body.isPrimary, actorId: actor.id,
        });
        return send(res, 201, dx);
      }

      const docsMatch = pathname.match(/^\/api\/patients\/(\d+)\/documents$/);
      if (docsMatch && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, listDocuments(db, Number(docsMatch[1])));
      }
      if (docsMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'document.upload');
        actorId = actor.id;
        const body = await readBody(req, 8 * 1024 * 1024);   // base64 expands ~4/3; the 2 MB document cap is enforced in saveDocument
        const doc = await saveDocument(db, {
          patientId: Number(docsMatch[1]),
          encounterId: body.encounterId ?? null,
          title: body.title, kind: body.kind, mime: body.mime,
          contentBase64: body.contentBase64, actorId: actor.id,
        });
        return send(res, 201, doc);
      }

      const docMatch = pathname.match(/^\/api\/documents\/(\d+)$/);
      if (docMatch && method === 'GET') {
        const actor = requirePermission(db, req, 'patient.read');
        actorId = actor.id;
        const { row, bytes } = await readDocument(db, { id: Number(docMatch[1]), actorId: actor.id });
        const safeName = row.title.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60);
        res.writeHead(200, {
          'content-type': row.mime,
          'content-length': bytes.length,
          'content-disposition': `attachment; filename="${safeName || 'document'}"`,
          'cache-control': 'private, no-store',
          ...SECURITY_HEADERS,
        });
        return res.end(bytes);
      }
      if (docMatch && method === 'DELETE') {
        const actor = requirePermission(db, req, 'document.delete');
        actorId = actor.id;
        softDeleteDocument(db, { id: Number(docMatch[1]), actorId: actor.id });
        return send(res, 200, { ok: true });
      }

      /* ------------------------------------------------ pharmacy */

      if (pathname === '/api/drugs' && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, searchDrugs(db, url.searchParams.get('q') ?? '',
          Math.min(Number(url.searchParams.get('limit') ?? 25) || 25, 100)));
      }

      const rxMatch = pathname.match(/^\/api\/encounters\/(\d+)\/prescriptions$/);
      if (rxMatch && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, listPrescriptions(db, Number(rxMatch[1])));
      }
      if (rxMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'prescribe');
        actorId = actor.id;
        const body = await readBody(req);
        if (!body.drugCode) return send(res, 400, { error: 'drug_required' });
        const out = prescribe(db, {
          encounterId: Number(rxMatch[1]), drugCode: body.drugCode,
          dose: body.dose, route: body.route, frequency: body.frequency,
          durationDays: body.durationDays ?? null, quantityUnits: body.quantityUnits ?? null, actorId: actor.id,
        });
        return send(res, 201, out);
      }

      const dispenseMatch = pathname.match(/^\/api\/prescriptions\/(\d+)\/dispense$/);
      /* ---------------------------------------------------------------- finance lifecycle */
      if (pathname.match(/^\/api\/payments\/(\d+)\/(reverse|refund)$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/payments\/(\d+)\/(reverse|refund)$/);
        const actor = requirePermission(db, req, m[2] === 'refund' ? 'refund.issue' : 'payment.reverse');
        const body = await readBody(req, 64 * 1024);
        const out = adjustPayment(db, {
          paymentId: Number(m[1]), amountCents: body.amountCents, kind: m[2] === 'refund' ? 'refund' : 'reversal',
          method: body.method ?? null, reason: body.reason, actorId: actor.id,
        });
        return send(res, 200, out);
      }

      if (pathname.match(/^\/api\/invoices\/(\d+)\/credit-notes$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/invoices\/(\d+)\/credit-notes$/);
        const actor = requirePermission(db, req, 'creditnote.issue');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, issueCreditNote(db, { invoiceId: Number(m[1]), amountCents: body.amountCents, reason: body.reason, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/invoices\/(\d+)\/balance$/) && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        const m = pathname.match(/^\/api\/invoices\/(\d+)\/balance$/);
        return send(res, 200, invoiceBalance(db, Number(m[1])));
      }

      if (pathname === '/api/shifts' && method === 'GET') {
        const actor = requirePermission(db, req, 'shift.read');
        const mine = url.searchParams.get('mine') === '1';
        return send(res, 200, shifts(db, { cashierId: mine ? actor.id : null }).map((s) => shiftSummary(db, s.id)));
      }

      if (pathname === '/api/shifts' && method === 'POST') {
        const actor = requirePermission(db, req, 'shift.open');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, openShift(db, { actorId: actor.id, openingFloatCents: body.openingFloatCents ?? 0, note: body.note ?? null }));
      }

      if (pathname.match(/^\/api\/shifts\/(\d+)\/close$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/shifts\/(\d+)\/close$/);
        const actor = requirePermission(db, req, 'shift.close');
        const body = await readBody(req, 64 * 1024);
        return send(res, 200, closeShift(db, { shiftId: Number(m[1]), countedCents: body.countedCents, note: body.note ?? null, actorId: actor.id }));
      }

      /* ---------------------------------------------------------------- exports */
      if (pathname === '/api/exports/invoices.csv' && method === 'GET') {
        requirePermission(db, req, 'report.read');
        const rows = listInvoices(db, { limit: 500 });
        const cell = (v) => '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"';
        const out = ['number,status,patient,issued_at,total_cents,paid_cents,balance_cents'];
        for (const r of rows) {
          out.push([cell(r.number), cell(r.status), cell(r.patient_name ?? ''), cell(r.issued_at ?? ''),
            r.total_cents ?? 0, r.paid_cents ?? 0, (r.total_cents ?? 0) - (r.paid_cents ?? 0)].join(','));
        }
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="invoices.csv"', 'cache-control': 'no-store' });
        return res.end(out.join(String.fromCharCode(13) + String.fromCharCode(10)) + String.fromCharCode(13) + String.fromCharCode(10));
      }

      if (pathname === '/api/exports/payments.csv' && method === 'GET') {
        requirePermission(db, req, 'report.read');
        const rows = db.prepare(`select p.id, p.received_at, p.method, p.amount_cents, i.number,
                                        u.display_name as taken_by
                                 from payment p join invoice i on i.id = p.invoice_id
                                 left join app_user u on u.id = p.taken_by
                                 order by p.received_at desc limit 1000`).all();
        const cell = (v) => '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"';
        const out = ['id,received_at,method,amount_cents,invoice,taken_by'];
        for (const r of rows) out.push([r.id, cell(r.received_at), cell(r.method), r.amount_cents, cell(r.number), cell(r.taken_by ?? '')].join(','));
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="payments.csv"', 'cache-control': 'no-store' });
        return res.end(out.join(String.fromCharCode(13) + String.fromCharCode(10)) + String.fromCharCode(13) + String.fromCharCode(10));
      }

      if (pathname === '/api/exports/finance.csv' && method === 'GET') {
        requirePermission(db, req, 'report.read');
        const rep = await financeReport(db, { from: url.searchParams.get('from'), to: url.searchParams.get('to') });
        const cell = (v) => '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"';
        const out = ['section,key,value_cents'];
        for (const [k, v] of Object.entries(rep.byMethod ?? {})) out.push(['by_method', cell(k), v]);
        out.push(['totals', 'gross', rep.grossCents ?? 0]);
        out.push(['totals', 'refunded', rep.refundedCents ?? 0]);
        out.push(['totals', 'reversed', rep.reversedCents ?? 0]);
        out.push(['totals', 'credited', rep.creditedCents ?? 0]);
        out.push(['totals', 'net', rep.netCents ?? 0]);
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="finance.csv"', 'cache-control': 'no-store' });
        return res.end(out.join(String.fromCharCode(13) + String.fromCharCode(10)) + String.fromCharCode(13) + String.fromCharCode(10));
      }

      /* ---------------------------------------------------------------- procurement */
      if (pathname === '/api/suppliers' && method === 'GET') {
        requirePermission(db, req, 'purchase.read');
        return send(res, 200, listSuppliers(db));
      }

      if (pathname === '/api/suppliers' && method === 'POST') {
        const actor = requirePermission(db, req, 'purchase.manage');
        const body = await readBody(req, 32 * 1024);
        return send(res, 201, createSupplier(db, { code: body.code, name: body.name,
          contact: body.contact ?? null, termsDays: body.termsDays ?? 30, actorId: actor.id }));
      }

      if (pathname === '/api/purchase-orders' && method === 'GET') {
        requirePermission(db, req, 'purchase.read');
        return send(res, 200, listPurchaseOrders(db, { status: url.searchParams.get('status') }));
      }

      if (pathname === '/api/purchase-orders' && method === 'POST') {
        const actor = requirePermission(db, req, 'purchase.manage');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, createPurchaseOrder(db, { supplierId: body.supplierId, lines: body.lines,
          expectedAt: body.expectedAt ?? null, note: body.note ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/purchase-orders\/(\d+)$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/purchase-orders\/(\d+)$/);
        requirePermission(db, req, 'purchase.read');
        return send(res, 200, getPurchaseOrder(db, { poId: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/purchase-orders\/(\d+)\/order$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/purchase-orders\/(\d+)\/order$/);
        const actor = requirePermission(db, req, 'purchase.manage');
        return send(res, 200, markOrdered(db, { poId: Number(m[1]), actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/purchase-orders\/(\d+)\/receive$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/purchase-orders\/(\d+)\/receive$/);
        const actor = requirePermission(db, req, 'purchase.manage');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, receiveGoods(db, { poId: Number(m[1]), lines: body.lines,
          note: body.note ?? null, actorId: actor.id }));
      }

      /* ---------------------------------------------------------------- forms */
      if (pathname === '/api/forms/templates' && method === 'GET') {
        requirePermission(db, req, 'form.read');
        return send(res, 200, listTemplates(db));
      }

      if (pathname.match(/^\/api\/forms\/templates\/(\d+)$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/forms\/templates\/(\d+)$/);
        requirePermission(db, req, 'form.read');
        return send(res, 200, getTemplate(db, { templateId: Number(m[1]) }));
      }

      if (pathname === '/api/forms/templates' && method === 'POST') {
        const actor = requirePermission(db, req, 'form.manage');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, createTemplate(db, { code: body.code, name: body.name, kind: body.kind,
          fields: body.fields, supersedesId: body.supersedesId ?? null, actorId: actor.id }));
      }

      if (pathname === '/api/forms/responses' && method === 'GET') {
        requirePermission(db, req, 'form.read');
        return send(res, 200, listResponses(db, {
          patientId: url.searchParams.get('patientId') ? Number(url.searchParams.get('patientId')) : null,
          status: url.searchParams.get('status') }));
      }

      if (pathname === '/api/forms/responses' && method === 'POST') {
        const actor = requirePermission(db, req, 'form.write');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, startResponse(db, { templateId: body.templateId, patientId: body.patientId,
          encounterId: body.encounterId ?? null, data: body.data ?? {}, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/forms\/responses\/(\d+)$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/forms\/responses\/(\d+)$/);
        requirePermission(db, req, 'form.read');
        return send(res, 200, getResponse(db, { responseId: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/forms\/responses\/(\d+)$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/forms\/responses\/(\d+)$/);
        const actor = requirePermission(db, req, 'form.write');
        const body = await readBody(req, 64 * 1024);
        return send(res, 200, saveResponse(db, { responseId: Number(m[1]), data: body.data ?? {}, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/forms\/responses\/(\d+)\/complete$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/forms\/responses\/(\d+)\/complete$/);
        const actor = requirePermission(db, req, 'form.write');
        return send(res, 200, completeResponse(db, { responseId: Number(m[1]), actorId: actor.id }));
      }

      /* ---------------------------------------------------------------- laboratory and imaging */
      if (pathname === '/api/lab/worklist' && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, labWorklist(db, { kind: url.searchParams.get('kind'),
          status: url.searchParams.get('status') , specimenStatus: url.searchParams.get('specimenStatus'), status: url.searchParams.get('status')}));
      }

      if (pathname.match(/^\/api\/specimens\/(\d+)\/events$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/specimens\/(\d+)\/events$/);
        requirePermission(db, req, 'patient.read');
        return send(res, 200, specimenEvents(db, { specimenId: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/specimens\/(\d+)\/events$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/specimens\/(\d+)\/events$/);
        const actor = requirePermission(db, req, 'specimen.process');
        const body = await readBody(req, 16 * 1024);
        return send(res, 201, recordSpecimenEvent(db, { specimenId: Number(m[1]), kind: body.kind,
          note: body.note ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/orders\/(\d+)\/result$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/orders\/(\d+)\/result$/);
        const actor = requirePermission(db, req, 'result.enter');
        const body = await readBody(req, 16 * 1024);
        return send(res, 201, enterResult(db, { orderId: Number(m[1]), value: body.value,
          unit: body.unit ?? null, comment: body.comment ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/orders\/(\d+)\/radiology-reports$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/orders\/(\d+)\/radiology-reports$/);
        requirePermission(db, req, 'patient.read');
        return send(res, 200, reportsForOrder(db, { orderId: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/orders\/(\d+)\/radiology-reports$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/orders\/(\d+)\/radiology-reports$/);
        const actor = requirePermission(db, req, 'result.enter');
        const body = await readBody(req, 32 * 1024);
        return send(res, 201, createRadiologyReport(db, { orderId: Number(m[1]), findings: body.findings ?? null,
          impression: body.impression, severity: body.severity ?? 'routine', documentId: body.documentId ?? null,
          actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/radiology-reports\/(\d+)\/finalize$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/radiology-reports\/(\d+)\/finalize$/);
        const actor = requirePermission(db, req, 'result.finalize');
        return send(res, 200, finalizeRadiologyReport(db, { reportId: Number(m[1]), actorId: actor.id }));
      }

      /* ---------------------------------------------------------------- nursing */
      if (pathname.match(/^\/api\/encounters\/(\d+)\/vitals$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/encounters\/(\d+)\/vitals$/);
        const actor = requirePermission(db, req, 'nursing.record');
        const body = await readBody(req, 32 * 1024);
        return send(res, 201, recordVitals(db, { encounterId: Number(m[1]), vitals: body.vitals,
          onOxygen: !!body.onOxygen, consciousness: body.consciousness ?? 'alert',
          note: body.note ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/encounters\/(\d+)\/vitals$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/encounters\/(\d+)\/vitals$/);
        requirePermission(db, req, 'patient.read');
        return send(res, 200, latestVitals(db, { encounterId: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/encounters\/(\d+)\/fluids$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/encounters\/(\d+)\/fluids$/);
        requirePermission(db, req, 'patient.read');
        return send(res, 200, fluidSummary(db, { encounterId: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/encounters\/(\d+)\/fluids$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/encounters\/(\d+)\/fluids$/);
        const actor = requirePermission(db, req, 'nursing.record');
        const body = await readBody(req, 16 * 1024);
        return send(res, 201, recordFluid(db, { encounterId: Number(m[1]), kind: body.kind,
          route: body.route ?? null, amountMl: body.amountMl, note: body.note ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/encounters\/(\d+)\/tasks$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/encounters\/(\d+)\/tasks$/);
        requirePermission(db, req, 'patient.read');
        return send(res, 200, nursingTasks(db, { encounterId: Number(m[1]), status: url.searchParams.get('status') }));
      }

      if (pathname.match(/^\/api\/encounters\/(\d+)\/tasks$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/encounters\/(\d+)\/tasks$/);
        const actor = requirePermission(db, req, 'nursing.task');
        const body = await readBody(req, 16 * 1024);
        return send(res, 201, createTask(db, { encounterId: Number(m[1]), kind: body.kind ?? 'other',
          description: body.description, dueAt: body.dueAt ?? null, assignedTo: body.assignedTo ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/nursing-tasks\/(\d+)\/(done|cancel)$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/nursing-tasks\/(\d+)\/(done|cancel)$/);
        const actor = requirePermission(db, req, 'nursing.task');
        return send(res, 200, completeTask(db, { taskId: Number(m[1]),
          status: m[2] === 'done' ? 'done' : 'cancelled', actorId: actor.id }));
      }

      /* ---------------------------------------------------------------- stock locations (HM7-21) */
      if (pathname === '/api/stock/locations' && method === 'GET') {
        requirePermission(db, req, 'stock.read');
        return send(res, 200, locations(db));
      }
      if (pathname === '/api/stock/locations' && method === 'POST') {
        const actor = requirePermission(db, req, 'stock.manage');
        const body = await readBody(req, 16 * 1024);
        return send(res, 201, createLocation(db, { ...body, actorId: actor.id }));
      }
      if (pathname.startsWith('/api/stock/locations/') && pathname.endsWith('/access') && method === 'POST') {
        const m = pathname.slice('/api/stock/locations/'.length, -'/access'.length);
        const actor = requirePermission(db, req, 'stock.approve');
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, setLocationAccess(db, { userId: body.userId, locationIds: body.locationIds ?? [], actorId: actor.id }));
      }
      if (pathname === '/api/stock/transfers' && method === 'POST') {
        const actor = requirePermission(db, req, 'stock.manage');
        const body = await readBody(req, 16 * 1024);
        return send(res, 201, transferStock(db, { ...body, actorId: actor.id }));
      }
      if (pathname === '/api/stock/removals' && method === 'GET') {
        requirePermission(db, req, 'stock.read');
        return send(res, 200, removals(db, { status: url.searchParams.get('status') }));
      }
      if (pathname === '/api/stock/removals' && method === 'POST') {
        const actor = requirePermission(db, req, 'stock.manage');
        const body = await readBody(req, 16 * 1024);
        return send(res, 201, requestRemoval(db, { ...body, actorId: actor.id }));
      }
      if (pathname.startsWith('/api/stock/removals/') && pathname.endsWith('/decide') && method === 'POST') {
        const m = pathname.slice('/api/stock/removals/'.length, -'/decide'.length);
        const actor = requirePermission(db, req, 'stock.approve');
        const body = await readBody(req, 8 * 1024);
        return send(res, 200, decideRemoval(db, { id: Number(m), approve: body.approve !== false,
          note: body.note ?? null, actorId: actor.id }));
      }
      if (pathname === '/api/stock/wastage' && method === 'GET') {
        requirePermission(db, req, 'stock.read');
        return send(res, 200, wastage(db, { from: url.searchParams.get('from'), to: url.searchParams.get('to') }));
      }

      /* ---------------------------------------------------------------- wards and admissions */
      if (pathname === '/api/wards' && method === 'GET') {
        requirePermission(db, req, 'admit.read');
        return send(res, 200, board(db));
      }

      if (pathname === '/api/wards' && method === 'POST') {
        const actor = requirePermission(db, req, 'admit.manage');
        const body = await readBody(req, 32 * 1024);
        return send(res, 201, createWard(db, { name: body.name, specialty: body.specialty ?? null,
          floor: body.floor ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/wards\/(\d+)\/beds$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/wards\/(\d+)\/beds$/);
        const actor = requirePermission(db, req, 'admit.manage');
        const body = await readBody(req, 32 * 1024);
        return send(res, 201, addBed(db, { wardId: Number(m[1]), label: body.label,
          kind: body.kind ?? 'standard', actorId: actor.id }));
      }



      /* ---------------------------------------------------------------- biometrics (HM7-26) */
      if (pathname === '/api/biometrics/consent' && method === 'POST') {
        const actor = requirePermission(db, req, 'biometric.enroll');
        const body = await readBody(req, 16 * 1024);
        return send(res, 201, grantConsent(db, { subjectKind: body.subjectKind ?? 'patient', subjectId: body.subjectId,
          note: body.note ?? null, actorId: actor.id }));
      }

      if (pathname === '/api/biometrics/consent/withdraw' && method === 'POST') {
        const actor = requirePermission(db, req, 'biometric.manage');
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, withdrawConsent(db, { subjectKind: body.subjectKind ?? 'patient', subjectId: body.subjectId,
          reason: body.reason, actorId: actor.id }));
      }

      if (pathname === '/api/biometrics/consent' && method === 'GET') {
        requirePermission(db, req, 'biometric.identify');
        return send(res, 200, consents(db, { subjectKind: url.searchParams.get('subjectKind'),
          subjectId: url.searchParams.get('subjectId') ? Number(url.searchParams.get('subjectId')) : null }));
      }

      if (pathname === '/api/biometrics/enrollments' && method === 'GET') {
        requirePermission(db, req, 'biometric.identify');
        return send(res, 200, enrollments(db, { subjectKind: url.searchParams.get('subjectKind'),
          subjectId: url.searchParams.get('subjectId') ? Number(url.searchParams.get('subjectId')) : null }));
      }

      if (pathname === '/api/biometrics/enrollments' && method === 'POST') {
        const actor = requirePermission(db, req, 'biometric.enroll');
        const body = await readBody(req, 16 * 1024);
        // the shipped sensor is simulated; a seed makes the synthetic template reproducible in tests, nothing else
        const adapter = createSimulatedAdapter({ seed: body.seed ?? null, quality: body.quality ?? 90 });
        return send(res, 201, enroll(db, { subjectKind: body.subjectKind ?? 'patient', subjectId: body.subjectId,
          adapter, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/biometrics\/enrollments\/(\d+)\/revoke$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/biometrics\/enrollments\/(\d+)\/revoke$/);
        const actor = requirePermission(db, req, 'biometric.manage');
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, revoke(db, { enrollmentId: Number(m[1]), reason: body.reason, actorId: actor.id }));
      }

      if (pathname === '/api/biometrics/identify' && method === 'POST') {
        requirePermission(db, req, 'biometric.identify');
        const body = await readBody(req, 16 * 1024);
        const adapter = createSimulatedAdapter({ seed: body.seed ?? null, quality: body.quality ?? 90 });
        return send(res, 200, identify(db, { adapter, threshold: body.threshold ?? 85, subjectKind: body.subjectKind ?? null }));
      }

      /* ---------------------------------------------------------------- nurse-initiated requests (HM7-23 / HM7-24) */
      if (pathname === '/api/nurse/prescriptions' && method === 'GET') {
        requirePermission(db, req, 'nursing.record');
        return send(res, 200, prescriptions(db, { status: url.searchParams.get('status'),
          encounterId: url.searchParams.get('encounterId') ? Number(url.searchParams.get('encounterId')) : null }));
      }

      if (pathname === '/api/nurse/prescriptions' && method === 'POST') {
        const actor = requirePermission(db, req, 'nursing.record');
        const body = await readBody(req, 32 * 1024);
        return send(res, 201, requestPrescription(db, { encounterId: body.encounterId, drugCode: body.drugCode,
          dose: body.dose, route: body.route ?? null, frequency: body.frequency ?? null, note: body.note ?? null,
          actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/nurse\/prescriptions\/(\d+)\/decision$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/nurse\/prescriptions\/(\d+)\/decision$/);
        const actor = requirePermission(db, req, 'prescribe');
        const body = await readBody(req, 32 * 1024);
        return send(res, 200, decidePrescription(db, { id: Number(m[1]), decision: body.decision,
          note: body.note ?? null, actorId: actor.id }));
      }

      if (pathname === '/api/transfer-requests' && method === 'GET') {
        requirePermission(db, req, 'nursing.record');
        return send(res, 200, transferRequests(db, { status: url.searchParams.get('status') }));
      }

      if (pathname === '/api/transfer-requests' && method === 'POST') {
        const actor = requirePermission(db, req, 'nursing.record');
        const body = await readBody(req, 32 * 1024);
        return send(res, 201, requestTransfer(db, { admissionId: body.admissionId, toBedId: body.toBedId,
          reason: body.reason ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/transfer-requests\/(\d+)\/decision$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/transfer-requests\/(\d+)\/decision$/);
        const actor = requirePermission(db, req, 'admit.approve');
        const body = await readBody(req, 32 * 1024);
        return send(res, 200, decideTransfer(db, { id: Number(m[1]), decision: body.decision,
          note: body.note ?? null, actorId: actor.id }));
      }

      if (pathname === '/api/admissions' && method === 'GET') {
        requirePermission(db, req, 'admit.read');
        return send(res, 200, admissions(db, { status: url.searchParams.get('status'),
          patientId: url.searchParams.get('patientId') ? Number(url.searchParams.get('patientId')) : null }));
      }

      if (pathname === '/api/admissions' && method === 'POST') {
        const actor = requirePermission(db, req, 'admit.manage');
        const body = await readBody(req, 32 * 1024);
        return send(res, 201, admit(db, { patientId: body.patientId, bedId: body.bedId,
          encounterId: body.encounterId ?? null, attendingId: body.attendingId ?? null,
          reason: body.reason ?? null, admissionOrder: body.admissionOrder ?? null,
          treatmentText: body.treatmentText ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/beds\/(\d+)\/tariff$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/beds\/(\d+)\/tariff$/);
        const actor = requirePermission(db, req, 'tariff.manage');
        const body = await readBody(req, 8 * 1024);
        return send(res, 200, setBedTariff(db, { bedId: Number(m[1]), code: body.code ?? null, actorId: actor.id }));
      }

      if (pathname === '/api/administration/external-medics' && method === 'GET') {
        requirePermission(db, req, 'administration.read');
        return send(res, 200, externalMedics(db, { q: url.searchParams.get('q'),
          active: url.searchParams.get('active') == null ? null : url.searchParams.get('active') === 'true' }));
      }
      if (pathname === '/api/administration/external-medics' && method === 'POST') {
        const actor = requirePermission(db, req, 'administration.manage');
        const body = await readBody(req, 16 * 1024);
        return send(res, 201, addExternalMedic(db, { ...body, actorId: actor.id }));
      }
      if (pathname.match(/^\/api\/administration\/external-medics\/(\d+)\/active$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/administration\/external-medics\/(\d+)\/active$/);
        const actor = requirePermission(db, req, 'administration.manage');
        const body = await readBody(req, 8 * 1024);
        return send(res, 200, setExternalMedicActive(db, { id: Number(m[1]), active: body.active !== false, actorId: actor.id }));
      }

      if (pathname === '/api/administration/report-templates' && method === 'GET') {
        requirePermission(db, req, 'administration.read');
        return send(res, 200, reportTemplates(db, { kind: url.searchParams.get('kind') }));
      }
      if (pathname === '/api/administration/report-templates' && method === 'POST') {
        const actor = requirePermission(db, req, 'administration.manage');
        const body = await readBody(req, 64 * 1024);
        return send(res, 200, saveReportTemplate(db, { ...body, actorId: actor.id }));
      }
      if (pathname.match(/^\/api\/administration\/report-templates\/(\d+)\/history$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/administration\/report-templates\/(\d+)\/history$/);
        requirePermission(db, req, 'administration.read');
        return send(res, 200, reportTemplateHistory(db, { id: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/admissions\/(\d+)$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/admissions\/(\d+)$/);
        requirePermission(db, req, 'admit.read');
        return send(res, 200, getAdmission(db, { admissionId: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/admissions\/(\d+)\/transfer$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/admissions\/(\d+)\/transfer$/);
        const actor = requirePermission(db, req, 'admit.manage');
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, transfer(db, { admissionId: Number(m[1]), bedId: body.bedId,
          note: body.note ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/admissions\/(\d+)\/discharge$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/admissions\/(\d+)\/discharge$/);
        const actor = requirePermission(db, req, 'admit.manage');
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, discharge(db, { admissionId: Number(m[1]), note: body.note ?? null, actorId: actor.id }));
      }

      /* ---------------------------------------------------------------- insurance */
      if (pathname === '/api/insurance/plans' && method === 'GET') {
        requirePermission(db, req, 'claim.read');
        return send(res, 200, plans(db));
      }

      if (pathname === '/api/insurance/plans' && method === 'POST') {
        const actor = requirePermission(db, req, 'claim.manage');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, createPlan(db, { payerName: body.payerName, planName: body.planName,
          basis: body.basis, defaultPercent: body.defaultPercent, defaultCapCents: body.defaultCapCents,
          discountPercent: body.discountPercent, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/insurance\/plans\/(\d+)\/items$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/insurance\/plans\/(\d+)\/items$/);
        const actor = requirePermission(db, req, 'claim.manage');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, setPlanItem(db, { planId: Number(m[1]), itemCode: body.itemCode,
          percent: body.percent ?? null, capCents: body.capCents ?? null, fixedCents: body.fixedCents ?? null,
          covered: body.covered ?? 1, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/insurance\/plans\/(\d+)\/members$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/insurance\/plans\/(\d+)\/members$/);
        const actor = requirePermission(db, req, 'claim.manage');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, addMember(db, { planId: Number(m[1]), patientId: body.patientId,
          memberNumber: body.memberNumber, expiryDate: body.expiryDate ?? null, actorId: actor.id }));
      }

      if (pathname === '/api/insurance/coverage' && method === 'GET') {
        requirePermission(db, req, 'claim.read');
        return send(res, 200, coverageFor(db, { planId: Number(url.searchParams.get('planId')),
          itemCode: url.searchParams.get('itemCode'), amountCents: Number(url.searchParams.get('amountCents')) }));
      }

      if (pathname === '/api/claims' && method === 'GET') {
        requirePermission(db, req, 'claim.read');
        return send(res, 200, listClaims(db, { status: url.searchParams.get('status'),
          patientId: url.searchParams.get('patientId') ? Number(url.searchParams.get('patientId')) : null }));
      }

      if (pathname === '/api/claims' && method === 'POST') {
        const actor = requirePermission(db, req, 'claim.manage');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, createClaim(db, { patientId: body.patientId, invoiceId: body.invoiceId ?? null,
          planId: body.planId ?? null, memberNumber: body.memberNumber ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/claims\/(\d+)$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/claims\/(\d+)$/);
        requirePermission(db, req, 'claim.read');
        return send(res, 200, getClaim(db, { claimId: Number(m[1]) }));
      }

      if (pathname.match(/^\/api\/claims\/(\d+)\/submit$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/claims\/(\d+)\/submit$/);
        const actor = requirePermission(db, req, 'claim.manage');
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, submitClaim(db, { claimId: Number(m[1]), payerRef: body.payerRef ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/claims\/(\d+)\/lines\/(\d+)\/adjudicate$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/claims\/(\d+)\/lines\/(\d+)\/adjudicate$/);
        const actor = requirePermission(db, req, 'claim.manage');
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, adjudicateLine(db, { claimId: Number(m[1]), lineNo: Number(m[2]),
          approvedCents: body.approvedCents, message: body.message ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/claims\/(\d+)\/void$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/claims\/(\d+)\/void$/);
        const actor = requirePermission(db, req, 'claim.manage');
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, voidClaim(db, { claimId: Number(m[1]), reason: body.reason ?? null, actorId: actor.id }));
      }

      /* ---------------------------------------------------------------- scheduling */
      if (pathname === '/api/resources' && method === 'GET') {
        requirePermission(db, req, 'appointment.read');
        return send(res, 200, listResources(db));
      }

      if (pathname === '/api/resources' && method === 'POST') {
        const actor = requirePermission(db, req, 'resource.manage');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, createResource(db, { kind: body.kind, name: body.name,
          locationId: body.locationId ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/resources\/(\d+)\/hours$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/resources\/(\d+)\/hours$/);
        const actor = requirePermission(db, req, 'resource.manage');
        const body = await readBody(req, 64 * 1024);
        return send(res, 200, setWorkHours(db, { resourceId: Number(m[1]), hours: body.hours, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/resources\/(\d+)\/slots$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/resources\/(\d+)\/slots$/);
        requirePermission(db, req, 'appointment.read');
        const day = url.searchParams.get('day') ?? new Date().toISOString().slice(0, 10);
        return send(res, 200, openSlots(db, { resourceId: Number(m[1]), day }));
      }

      if (pathname === '/api/holidays' && method === 'POST') {
        const actor = requirePermission(db, req, 'resource.manage');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, setHoliday(db, { day: body.day, name: body.name ?? 'Closed', actorId: actor.id }));
      }

      if (pathname === '/api/appointments' && method === 'GET') {
        requirePermission(db, req, 'appointment.read');
        return send(res, 200, listAppointments(db, {
          day: url.searchParams.get('day'),
          patientId: url.searchParams.get('patientId') ? Number(url.searchParams.get('patientId')) : null,
          resourceId: url.searchParams.get('resourceId') ? Number(url.searchParams.get('resourceId')) : null,
        }));
      }

      if (pathname === '/api/appointments' && method === 'POST') {
        const actor = requirePermission(db, req, 'appointment.book');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, bookAppointment(db, { patientId: body.patientId,
          clinicianId: body.clinicianId ?? null, resourceId: body.resourceId, startsAt: body.startsAt,
          durationMinutes: body.durationMinutes ?? body.durationMin ?? 30,
          reason: body.reason ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/appointments\/(\d+)\/reschedule$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/appointments\/(\d+)\/reschedule$/);
        const actor = requirePermission(db, req, 'appointment.book');
        const body = await readBody(req, 64 * 1024);
        return send(res, 200, rescheduleAppointment(db, { appointmentId: Number(m[1]),
          startsAt: body.startsAt, durationMinutes: body.durationMinutes ?? null, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/appointments\/(\d+)\/(cancel|complete|no_show)$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/appointments\/(\d+)\/(cancel|complete|no_show)$/);
        const actor = requirePermission(db, req, 'appointment.book');
        const body = await readBody(req, 16 * 1024);
        const status = m[2] === 'cancel' ? 'cancelled' : m[2] === 'complete' ? 'completed' : 'no_show';
        return send(res, 200, closeAppointment(db, { appointmentId: Number(m[1]), status,
          note: body.note ?? null, actorId: actor.id }));
      }

      if (pathname === '/api/appointments/day-sheet' && method === 'GET') {
        requirePermission(db, req, 'appointment.read');
        const day = url.searchParams.get('day') ?? new Date().toISOString().slice(0, 10);
        const rows = listAppointments(db, { day, limit: 500 });
        const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
        const time = (iso) => iso.slice(11, 16);
        const byResource = new Map();
        for (const r of rows) {
          if (!byResource.has(r.resource_name)) byResource.set(r.resource_name, []);
          byResource.get(r.resource_name).push(r);
        }
        const sections = [...byResource.entries()].map(([name, list]) => `
<h2>${esc(name)}</h2>
<table><thead><tr><th>Time</th><th>Patient</th><th>MRN</th><th>Status</th><th>Reason</th><th>Seen</th></tr></thead><tbody>
${list.map((a) => `<tr><td class="n">${esc(time(a.starts_at))}–${esc(time(a.ends_at))}</td><td>${esc(a.full_name)}</td><td>${esc(a.mrn)}</td><td>${esc(a.status)}</td><td>${esc(a.reason ?? '')}</td><td class="box"></td></tr>`).join('')}
</tbody></table>`).join('');
        const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Appointments ${esc(day)}</title>
<style>body{font:13px/1.4 system-ui,sans-serif;margin:28px;color:#111}h1{font-size:18px;margin:0 0 2px}h2{font-size:14px;margin:18px 0 6px;border-bottom:1px solid #999;padding-bottom:2px}
table{border-collapse:collapse;width:100%;margin-bottom:10px}th,td{border-bottom:1px solid #ddd;padding:4px 6px;text-align:left;vertical-align:top}th{background:#f3f3f3;font-size:12px;text-transform:uppercase;letter-spacing:.03em}
.n{white-space:nowrap;font-variant-numeric:tabular-nums}.box{width:34px;border:1px solid #bbb;height:16px}footer{margin-top:14px;color:#666;font-size:11px}
@media print{body{margin:0}h1{margin-top:0}}</style></head><body>
<h1>Appointment sheet — ${esc(day)}</h1><div>${rows.length} appointment(s) · printed ${esc(new Date().toISOString().slice(0, 16).replace('T', ' '))}</div>
${sections || '<p>No appointments on this day.</p>'}
<footer>VH Hospital Management · generated from the live schedule</footer></body></html>`;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(html);
      }

      if (pathname === '/api/appointments/export.csv' && method === 'GET') {
        requirePermission(db, req, 'appointment.read');
        const day = url.searchParams.get('day') ?? new Date().toISOString().slice(0, 10);
        const rows = listAppointments(db, { day, limit: 500 });
        const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
        const lines = ['resource,starts_at,ends_at,duration_min,status,mrn,patient,reason'];
        for (const a of rows) {
          lines.push([cell(a.resource_name), cell(a.starts_at), cell(a.ends_at), a.duration_min,
            cell(a.status), cell(a.mrn), cell(a.full_name), cell(a.reason ?? '')].join(','));
        }
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="appointments-${day}.csv"`, 'cache-control': 'no-store' });
        return res.end(lines.join(String.fromCharCode(13) + String.fromCharCode(10)) + String.fromCharCode(13) + String.fromCharCode(10));
      }

      if (pathname.match(/^\/api\/appointments\/(\d+)\/history$/) && method === 'GET') {
        const m = pathname.match(/^\/api\/appointments\/(\d+)\/history$/);
        requirePermission(db, req, 'appointment.read');
        return send(res, 200, appointmentHistory(db, { appointmentId: Number(m[1]) }));
      }

      if (pathname === '/api/prices' && method === 'GET') {
        requirePermission(db, req, 'invoice.create');
        return send(res, 200, priceItems(db, { q: url.searchParams.get('q') ?? '' }));
      }

      if (pathname === '/api/prices' && method === 'POST') {
        const actor = requirePermission(db, req, 'tariff.manage');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, upsertPrice(db, { ...body, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/patients\/(\d+)\/insurance$/) && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        const m = pathname.match(/^\/api\/patients\/(\d+)\/insurance$/);
        return send(res, 200, listPatientInsurance(db, Number(m[1])));
      }

      if (pathname.match(/^\/api\/patients\/(\d+)\/insurance$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/patients\/(\d+)\/insurance$/);
        const actor = requirePermission(db, req, 'invoice.create');
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, setPatientInsurance(db, { patientId: Number(m[1]), ...body, actorId: actor.id }));
      }

      if (pathname.match(/^\/api\/invoices\/(\d+)\/insurance$/) && method === 'POST') {
        const m = pathname.match(/^\/api\/invoices\/(\d+)\/insurance$/);
        const actor = requirePermission(db, req, 'invoice.edit');
        const body = await readBody(req, 64 * 1024);
        return send(res, 200, applyInsurance(db, { invoiceId: Number(m[1]), ...body, actorId: actor.id }));
      }

      if (pathname === '/api/reports/finance' && method === 'GET') {
        requirePermission(db, req, 'report.read');
        return send(res, 200, financeReport(db, {
          from: url.searchParams.get('from'), to: url.searchParams.get('to'),
        }));
      }

      if (pathname.match(/^\/api\/invoices\/(\d+)\/print$/) && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        const m = pathname.match(/^\/api\/invoices\/(\d+)\/print$/);
        const inv = getInvoiceView(db, Number(m[1]));
        const money = (c) => (c / 100).toFixed(2);
        const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
        const rows = inv.lines.map((l) => `<tr><td>${esc(l.description)}</td><td class="n">${l.qty}</td><td class="n">${money(l.unit_cents)}</td><td class="n">${money(l.discount_cents)}</td><td class="n">${money(l.amount_cents)}</td></tr>`).join('');
        const pays = inv.payments.map((p) => `<tr><td>${esc(p.received_at)}</td><td>${esc(p.method)}</td><td class="n">${money(p.amount_cents)}</td><td>${esc(p.taken_by_name)}</td></tr>`).join('');
        const adjs = inv.adjustments.map((a) => `<tr><td>${esc(a.at)}</td><td>${esc(a.kind)}</td><td class="n">-${money(a.amount_cents)}</td><td>${esc(a.reason)}</td></tr>`).join('');
        const cns = inv.creditNotes.map((c) => `<tr><td>${esc(c.number)}</td><td>${esc(c.reason)}</td><td class="n">${money(c.amount_cents)}</td></tr>`).join('');
        const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(inv.number)}</title>
<style>body{font:14px/1.45 system-ui,sans-serif;margin:32px;color:#111}h1{font-size:20px;margin:0 0 4px}
table{width:100%;border-collapse:collapse;margin:14px 0}th,td{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left}
.n{text-align:right;font-variant-numeric:tabular-nums}.muted{color:#666}.total{font-weight:700}
@media print{body{margin:0}}</style></head><body>
<h1>Invoice ${esc(inv.number)}</h1>
<div class="muted">${esc(inv.patient_name)} · MRN ${esc(inv.mrn)} · created ${esc(inv.created_at)}${inv.status === 'void' ? ' · <strong>VOID</strong>' : ''}</div>
<table><thead><tr><th>Description</th><th class="n">Qty</th><th class="n">Unit</th><th class="n">Discount</th><th class="n">Amount</th></tr></thead><tbody>${rows || '<tr><td colspan="5" class="muted">No lines</td></tr>'}</tbody></table>
<table><tbody><tr><td class="total">Total</td><td class="n total">${money(inv.total_cents)}</td></tr>
<tr><td>Credit notes</td><td class="n">-${money(inv.credited_cents)}</td></tr>
<tr><td>Paid (net)</td><td class="n">${money(inv.paid_cents)}</td></tr>
<tr><td class="total">Balance due</td><td class="n total">${money(inv.balance_cents)}</td></tr>
${inv.payer_name ? `<tr><td>Insurance ${esc(inv.payer_name)} (${inv.payer_cover_pct}%)</td><td class="n">${money(inv.payer_due_cents)}</td></tr>
<tr><td>Patient share</td><td class="n">${money(inv.patient_due_cents)}</td></tr>` : ''}</tbody></table>
${pays ? `<h2 style="font-size:15px">Payments</h2><table><tbody>${pays}</tbody></table>` : ''}
${adjs ? `<h2 style="font-size:15px">Reversals and refunds</h2><table><tbody>${adjs}</tbody></table>` : ''}
${cns ? `<h2 style="font-size:15px">Credit notes</h2><table><tbody>${cns}</tbody></table>` : ''}
<p class="muted">VH Hospital Manager · synthetic demonstration data</p>
</body></html>`;
        return send(res, 200, html, { 'content-type': 'text/html; charset=utf-8' });
      }

      /* ---------------------------------------------------------------- stock */
      if (pathname === '/api/stock' && method === 'GET') {
        const actor = requirePermission(db, req, 'stock.read');
        return send(res, 200, stockLevels(db, { lowOnly: url.searchParams.get('low') === '1' }));
      }

      if (pathname === '/api/stock/movements' && method === 'GET') {
        const actor = requirePermission(db, req, 'stock.read');
        return send(res, 200, movements(db, { drugCode: url.searchParams.get('drug'), limit: Number(url.searchParams.get('limit') ?? 100) }));
      }

      if (pathname === '/api/stock/expiring' && method === 'GET') {
        const actor = requirePermission(db, req, 'stock.read');
        return send(res, 200, expiringSoon(db, { days: Number(url.searchParams.get('days') ?? 60) }));
      }

      if (pathname === '/api/stock/receipt' && method === 'POST') {
        const actor = requirePermission(db, req, 'stock.manage');
        const body = await readBody(req, 64 * 1024);
        const out = idempotentPost(db, req, {
          scope: 'stock.receipt', actorId: actor.id, payload: body, status: 201,
          run: () => withTx(db, () => receive(db, { ...body, actorId: actor.id })),
        });
        return send(res, out.status, out.body);
      }

      if (pathname === '/api/stock/adjustment' && method === 'POST') {
        const actor = requirePermission(db, req, 'stock.manage');
        const body = await readBody(req, 64 * 1024);
        const out = idempotentPost(db, req, {
          scope: 'stock.adjustment', actorId: actor.id, payload: body, status: 200,
          run: () => withTx(db, () => adjust(db, { ...body, actorId: actor.id })),
        });
        return send(res, out.status, out.body);
      }

      if (pathname === '/api/stock/return' && method === 'POST') {
        const actor = requirePermission(db, req, 'stock.manage');
        const body = await readBody(req, 64 * 1024);
        const out = idempotentPost(db, req, {
          scope: 'stock.return', actorId: actor.id, payload: body, status: 200,
          run: () => withTx(db, () => returnStock(db, { ...body, actorId: actor.id })),
        });
        return send(res, out.status, out.body);
      }

      if (dispenseMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'dispense');
        actorId = actor.id;
        const body = await readBody(req);
        return send(res, 200, dispense(db, {
          prescriptionId: Number(dispenseMatch[1]), quantity: body.quantity ?? null,
          units: body.units ?? 1,
          note: body.note ?? null, actorId: actor.id,
          locationId: body.locationId ?? 1,
        }));
      }

      const cancelRxMatch = pathname.match(/^\/api\/prescriptions\/(\d+)\/cancel$/);
      if (cancelRxMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'prescribe');
        actorId = actor.id;
        const body = await readBody(req);
        return send(res, 200, cancelPrescription(db, {
          prescriptionId: Number(cancelRxMatch[1]), reason: body.reason, actorId: actor.id,
        }));
      }

      /* ------------------------------------------------ billing */

      if (pathname === '/api/invoices' && method === 'POST') {
        const actor = requirePermission(db, req, 'invoice.create');
        actorId = actor.id;
        const body = await readBody(req);
        if (!body.patientId) return send(res, 400, { error: 'patient_required' });
        const out = idempotentPost(db, req, {
          scope: 'invoice.create', actorId: actor.id, payload: body, status: 201,
          run: () => createInvoice(db, {
            patientId: Number(body.patientId), encounterId: body.encounterId ?? null,
            lines: Array.isArray(body.lines) ? body.lines : [], actorId: actor.id,
          }),
        });
        return send(res, out.status, out.body);
      }

      const invoiceMatch = pathname.match(/^\/api\/invoices\/(\d+)$/);
      if (invoiceMatch && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, getInvoiceView(db, Number(invoiceMatch[1])));
      }

      const invOverrideReqMatch = pathname.match(/^\/api\/invoices\/(\d+)\/price-overrides$/);
      if (invOverrideReqMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'invoice.edit');
        actorId = actor.id;
        const body = await readBody(req);
        return send(res, 201, requestPriceOverride(db, {
          invoiceId: Number(invOverrideReqMatch[1]), lineId: body.lineId ?? null, kind: body.kind ?? 'add_line',
          description: body.description ?? null, qty: body.qty ?? 1, unitCents: body.unitCents ?? null,
          priceCode: body.priceCode ?? null, discountCents: body.discountCents ?? 0, reason: body.reason, actorId: actor.id,
        }));
      }

      if (pathname === '/api/price-overrides' && method === 'GET') {
        requirePermission(db, req, 'price.override');
        const status = url.searchParams.get('status');
        const rows = status
          ? db.prepare('select * from price_override_request where status = ? order by id desc limit 200').all(status)
          : db.prepare('select * from price_override_request order by id desc limit 200').all();
        return send(res, 200, { requests: rows });
      }

      const overrideDecisionMatch = pathname.match(/^\/api\/price-overrides\/(\d+)\/decision$/);
      if (overrideDecisionMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'price.override.approve');
        actorId = actor.id;
        const body = await readBody(req);
        return send(res, 200, decidePriceOverride(db, {
          requestId: Number(overrideDecisionMatch[1]), decision: body.decision, note: body.note ?? null, actorId: actor.id,
        }));
      }

      const invLinesMatch = pathname.match(/^\/api\/invoices\/(\d+)\/lines$/);
      if (invLinesMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'invoice.edit');
        actorId = actor.id;
        const body = await readBody(req);
        return send(res, 201, addLine(db, {
          invoiceId: Number(invLinesMatch[1]), kind: body.kind ?? 'service', refId: body.refId ?? null,
          description: body.description ?? null, qty: body.qty ?? 1,
          unitCents: body.unitCents ?? null, priceCode: body.priceCode ?? null,
          discountCents: body.discountCents ?? 0,
          expectedVersion: body.expectedVersion, actorId: actor.id,
        }));
      }

      const invLineMatch = pathname.match(/^\/api\/invoices\/(\d+)\/lines\/(\d+)$/);
      if (invLineMatch && method === 'PATCH') {
        const actor = requirePermission(db, req, 'invoice.edit');
        actorId = actor.id;
        const body = await readBody(req);
        return send(res, 200, updateLine(db, {
          invoiceId: Number(invLineMatch[1]), lineId: Number(invLineMatch[2]),
          qty: body.qty, unitCents: body.unitCents, expectedVersion: body.expectedVersion, actorId: actor.id,
        }));
      }
      if (invLineMatch && method === 'DELETE') {
        const actor = requirePermission(db, req, 'invoice.edit');
        actorId = actor.id;
        const expectedVersion = Number(url.searchParams.get('version'));
        return send(res, 200, removeLine(db, {
          invoiceId: Number(invLineMatch[1]), lineId: Number(invLineMatch[2]),
          expectedVersion: Number.isFinite(expectedVersion) ? expectedVersion : null, actorId: actor.id,
        }));
      }

      if (pathname === '/api/billing/reconcile' && method === 'POST') {
        const actor = requirePermission(db, req, 'invoice.create');
        const body = await readBody(req, 16 * 1024);
        if (!body.encounterId) return send(res, 400, { error: 'encounter_required' });
        return send(res, 200, reconcileDispensedItems(db, { encounterId: Number(body.encounterId), actorId: actor.id }));
      }

      const invPayMatch = pathname.match(/^\/api\/invoices\/(\d+)\/payments$/);
      if (invPayMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'payment.take');
        actorId = actor.id;
        const body = await readBody(req);
        const key = requireIdempotencyKey(req, body);
        return send(res, 201, takePayment(db, {
          invoiceId: Number(invPayMatch[1]), amountCents: body.amountCents,
          method: body.method ?? 'cash', note: body.note ?? null, actorId: actor.id,
          idempotencyKey: key, shiftId: body.shiftId ?? null,
        }));
      }

      const invVoidMatch = pathname.match(/^\/api\/invoices\/(\d+)\/void$/);
      if (invVoidMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'invoice.void');
        actorId = actor.id;
        const body = await readBody(req);
        return send(res, 200, voidInvoice(db, {
          invoiceId: Number(invVoidMatch[1]), reason: body.reason, actorId: actor.id,
        }));
      }

      if (pathname === '/api/invoices' && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, listInvoices(db, {
          patientId: url.searchParams.get('patientId') ? Number(url.searchParams.get('patientId')) : null,
          limit: Math.min(Number(url.searchParams.get('limit')) || 100, 300),
        }));
      }

      const patientInvMatch = pathname.match(/^\/api\/patients\/(\d+)\/invoices$/);
      if (patientInvMatch && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, listInvoices(db, { patientId: Number(patientInvMatch[1]) }));
      }

      const billableMatch = pathname.match(/^\/api\/encounters\/(\d+)\/billable$/);
      if (billableMatch && method === 'GET') {
        requirePermission(db, req, 'patient.read');
        return send(res, 200, billableItems(db, Number(billableMatch[1])));
      }

      /* ------------------------------------------------ AI decisions */

      const decMatch = pathname.match(/^\/api\/suggestions\/(\d+)\/decision$/);
      if (decMatch && method === 'POST') {
        const actor = requirePermission(db, req, 'ai.decide');
        actorId = actor.id;
        const payload = await readBody(req);
        if (!payload.decision) return send(res, 400, { error: 'decision_required' });
        const out = decideSuggestion(db, {
          suggestionId: Number(decMatch[1]), decision: payload.decision,
          actorId: actor.id, note: payload.note ?? null,
        });
        if (out.error === 'not_found') return send(res, 404, { error: out.error });
        if (out.error) return send(res, 409, { error: out.error, status: out.status });
        return send(res, 200, out);
      }

      /* ------------------------------------------------ audit */

      if (pathname === '/api/audit' && method === 'GET') {
        const actor = requirePermission(db, req, 'audit.read');
        actorId = actor.id;
        return send(res, 200, listAudit(db, {
          entity: url.searchParams.get('entity'),
          entityId: url.searchParams.get('entityId') ? Number(url.searchParams.get('entityId')) : null,
          limit: Math.min(Number(url.searchParams.get('limit') ?? 100) || 100, 500),
        }));
      }

      return send(res, 404, { error: 'unknown_endpoint', path: pathname });
    } catch (err) {
      if (err instanceof HttpError) {
        // Authorisation denials must be auditable even when they happen before a route permission check
        // (unauthenticated access, CSRF rejection). requirePermission() already writes its own row; it
        // marks the error so this does not duplicate it.
        if ((err.status === 401 || err.status === 403) && !err.audited && !pathname.startsWith('/api/auth/')) {
          try {
            const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
            const s = token ? resolveSession(db, token) : null;
            const who = s && !s.error ? s : null;
            audit(db, {
              actorId: who?.id ?? null, actorLabel: who?.display_name ?? null, action: 'auth.denied', entity: 'route',
              detail: { code: err.code, path: pathname, method, authenticated: !!who },
            });
            if (who) actorId = who.id;
          } catch { /* audit must not mask the original denial response */ }
        }
        // Only a dead *session* should clear the cookie. A 401 from a wrong password on
        // /api/auth/password must not sign the user out of a perfectly good session.
        const deadSession = err.status === 401
          && ['unauthenticated', 'session_expired', 'session_revoked', 'account_disabled', 'session_idle_expired'].includes(err.code);
        // Structured extras (currentVersion, balanceCents, allergies, interactions) must reach the
        // client: a conflict the UI cannot explain forces the user to guess.
        const { status: _s, code: _c, message: _m, name: _n, stack: _st, ...extra } = err;
        return send(res, err.status, { error: err.code, message: err.message, ...extra },
          deadSession ? { 'set-cookie': [clearSessionCookie({ secure })] } : {});
      }
      const status = err.status ?? 500;
      if (status >= 500) log.error('unhandled', { path: pathname, message: err.message, stack: err.stack?.split('\n').slice(0, 4).join(' | ') });
      return send(res, status, { error: err.code ?? 'server_error', message: err.message });
    }
  });

  return {
    server, db, credentials, config, log,
    close: () => new Promise((resolve) => {
      server.close(async () => {
        try { db.exec('pragma wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
        try { db.close(); } catch { /* ignore */ }
        resolve();
      });
    }),
  };
}

if (process.argv[1]?.endsWith('server/index.mjs') || process.argv[1]?.endsWith('index.mjs') && process.env.VH_SERVE === '1') {
  const { server, config, log } = await createServer({ allowInsecureConfig: process.env.NODE_ENV !== 'production' });
  server.listen(config.port, config.host, () => {
    log.info('listening', { host: config.host, port: config.port, db: config.dbPath, production: config.production });
    console.log(`VH listening on http://${config.host}:${config.port}`);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { log.info('shutdown', { signal: sig }); server.close(() => process.exit(0)); });
  }
}

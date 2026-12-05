/**
 * Gather the evidence the methodology investigation has to rest on: what has actually been built, how much of the
 * effort is verification, and how the requirement graph is sequenced. Numbers only — no interpretation here.
 */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
const SEP = String.fromCharCode(31);
const out = {};

// ---- git history -----------------------------------------------------------------------------------
const log = git('log', '--pretty=format:%h%x1f%ad%x1f%s', '--date=iso-strict', '-60')
  .split(String.fromCharCode(10))
  .filter(Boolean)
  .map((l) => {
    const [hash, date, subject] = l.split(SEP);
    return { hash, date, subject };
  });
out.commits = log.length;
out.firstCommit = log[log.length - 1]?.date ?? null;
out.lastCommit = log[0]?.date ?? null;
const spanDays = log.length > 1
  ? Math.round((new Date(log[0].date) - new Date(log[log.length - 1].date)) / 86400000) : 0;
out.spanDays = spanDays;
out.commitsPerDay = spanDays ? Number((log.length / Math.max(spanDays, 1)).toFixed(2)) : null;
out.recentCommits = log.slice(0, 8);

// ---- code size -------------------------------------------------------------------------------------
const countLines = async (dir, exts) => {
  let files = 0;
  let lines = 0;
  const walk = async (d) => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) { if (!/node_modules|\.git|scratch|dist|out/.test(e.name)) await walk(f); }
      else if (exts.test(e.name)) {
        files++;
        lines += (await fs.readFile(f, 'utf8')).split('\n').length;
      }
    }
  };
  await walk(dir);
  return { files, lines };
};
out.code = {
  server: await countLines('server', /\.mjs$/),
  web: await countLines('web', /\.(js|html|css)$/),
  schemaSql: await countLines('db/schema', /\.sql$/),
  tests: await countLines('test', /\.mjs$/),
  harness: await countLines('desktop', /\.cjs$/),
  scripts: await countLines('scripts', /\.mjs$/),
};
out.schemaFiles = (await fs.readdir('db/schema')).filter((f) => f.endsWith('.sql')).length;

// ---- verification surface --------------------------------------------------------------------------
const baseline = JSON.parse(await fs.readFile('docs/baseline/test-results.json', 'utf8'));
out.baseline = {
  suites: baseline.suites?.length ?? baseline.totalSuites ?? null,
  assertions: baseline.totalAssertions ?? baseline.assertions ?? null,
  keys: Object.keys(baseline),
};
const verify = await fs.readFile('desktop/verify.cjs', 'utf8');
out.scenarios = (verify.match(/^  [a-zA-Z]+: \[/gm) ?? []).length;
out.steps = (verify.match(/\{ name: '/g) ?? []).length;
out.evidenceFiles = (await fs.readdir('docs/evidence')).filter((f) => f.endsWith('.json')).length;

// ---- requirement graph -----------------------------------------------------------------------------
const req = JSON.parse(await fs.readFile('docs/original-requirements.json', 'utf8'));
const counts = {};
for (const r of req.requirements) counts[r.status] = (counts[r.status] ?? 0) + 1;
out.requirements = counts;
out.requirementsTotal = req.requirements.length;
out.withDependencies = req.requirements.filter((r) => (r.dependencies ?? []).length).length;
const area = {};
for (const r of req.requirements) area[r.area] = (area[r.area] ?? 0) + 1;
out.byArea = area;

// ---- parity ------------------------------------------------------------------------------------------
const parity = JSON.parse(await fs.readFile('docs/parity.json', 'utf8'));
const pcount = {};
for (const f of parity.features) pcount[f.status] = (pcount[f.status] ?? 0) + 1;
out.parity = { total: parity.features.length, ...pcount, score: parity.score };
const byModule = {};
for (const f of parity.features) {
  byModule[f.module] ??= { total: 0, outstanding: 0 };
  byModule[f.module].total++;
  if (!['MATCHED', 'ENHANCED'].includes(f.status)) byModule[f.module].outstanding++;
}
out.parityByModule = byModule;

// ---- how much of the work sits behind verification ---------------------------------------------------
const db = new DatabaseSync('data/vh.db', { readOnly: true });
out.live = {
  tables: db.prepare("select count(*) c from sqlite_master where type='table' and name not like 'sqlite_%'").get().c,
  schemaVersion: db.prepare('select max(version) v from schema_migration').get().v,
  auditEvents: db.prepare('select count(*) c from audit_event').get().c,
  invoices: db.prepare('select count(*) c from invoice').get().c,
  payments: db.prepare('select count(*) c from payment').get().c,
};
db.close();

console.log(JSON.stringify(out, null, 1));

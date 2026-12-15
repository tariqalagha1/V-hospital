#!/usr/bin/env node
/**
 * Build a realistic synthetic dataset for load testing.
 *
 *   node scripts/seed-stress.mjs [--db data/stress.db] [--patients 400] [--reset]
 *
 * Every patient is invented. Names are drawn from a bilingual pool (Arabic + English) because the
 * product must handle both scripts; MRNs are prefixed `SYN-` so a synthetic record can never be
 * mistaken for a real one, and every note carries an explicit SYNTHETIC marker.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { openDb, migrate, audit } from '../db/lib.mjs';
import { seed } from '../db/seed.mjs';
import { hashPassword, generatePassword } from '../server/auth.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const DB = path.resolve(arg('db', 'data/stress.db'));
const PATIENT_COUNT = Number(arg('patients', 400));
const ENCOUNTER_RATIO = 0.85;

if (args.includes('--reset')) {
  for (const suffix of ['', '-wal', '-shm']) {
    await fs.rm(DB + suffix, { force: true });
  }
}

const db = openDb(DB);
migrate(db, { log: (m) => console.log(m) });
const base = await seed(db);

const GIVEN = [
  ['Amira', 'أميرة'], ['Yusuf', 'يوسف'], ['Layla', 'ليلى'], ['Omar', 'عمر'], ['Sara', 'سارة'],
  ['Karim', 'كريم'], ['Noor', 'نور'], ['Hassan', 'حسن'], ['Mariam', 'مريم'], ['Zaid', 'زيد'],
  ['Rania', 'رانيا'], ['Tariq', 'طارق'], ['Huda', 'هدى'], ['Faisal', 'فيصل'], ['Dina', 'دينا'],
  ['Ali', 'علي'], ['Salma', 'سلمى'], ['Ibrahim', 'إبراهيم'], ['Ghada', 'غادة'], ['Basil', 'باسل'],
];
const FAMILY = [
  ['Haddad', 'حداد'], ['Rahman', 'رحمن'], ['Nasser', 'ناصر'], ['Saleh', 'صالح'], ['Karim', 'كريم'],
  ['Okafor', 'أوكافور'], ['Mansour', 'منصور'], ['Aziz', 'عزيز'], ['Barakat', 'بركات'], ['Khalil', 'خليل'],
  ['Hamdan', 'حمدان'], ['Suleiman', 'سليمان'], ['Fares', 'فارس'], ['Amin', 'أمين'], ['Sabbagh', 'صباغ'],
];
const COMPLAINTS = [
  'Chest pain on exertion', 'Shortness of breath', 'Abdominal pain, right lower quadrant',
  'Fever and rigors', 'Headache with photophobia', 'Ankle sprain after fall',
  'Productive cough', 'Dizziness on standing', 'Flank pain with dysuria', 'Laceration to forearm',
  'Vomiting and diarrhoea', 'Palpitations', 'Back pain after lifting', 'Sore throat and fever',
];
const ALLERGIES = ['Penicillin', 'Aspirin', 'Ibuprofen', 'Latex', 'Sulfonamides'];
const DRUGS = ['PARA-500', 'IBU-400', 'AMOX-500', 'CEFTRI-1G', 'SALB-NEB', 'PRED-30', 'ONDA-4', 'ENAL-5', 'METFOR-500'];
const TESTS = ['LOINC 2823-3', 'LOINC 2951-2', 'LOINC 58410-2', 'LOINC 718-7', 'LOINC 2345-7', 'LOINC 2160-0', 'LOINC 1988-5', 'LOCAL ECG', 'LOCAL CXR'];
const SERVICES = [
  ['ED consultation', 15000], ['Nursing care, hourly', 1200], ['Wound dressing', 2500],
  ['IV cannulation', 3500], ['Suturing, simple', 7000], ['Nebulisation', 1800],
  ['ECG interpretation', 2000], ['Radiology report', 4500],
];
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const int = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

const staff = db.prepare("select id, role from app_user").all();
const physicians = staff.filter((s) => s.role === 'physician');
const nurses = staff.filter((s) => s.role === 'nurse');
const labTechs = staff.filter((s) => s.role === 'lab');
const clerks = staff.filter((s) => s.role === 'billing');
const locations = db.prepare('select id from location').all();
const testCodes = new Set(db.prepare('select code from test_catalogue').all().map((r) => r.code));
const drugCodes = new Set(db.prepare('select code from drug_catalogue').all().map((r) => r.code));

if (!physicians.length || !clerks.length) throw new Error('seed() must create at least one physician and one billing clerk');

const insPatient = db.prepare(`insert into patient(mrn, given_name, family_name, date_of_birth, sex, phone,
                               address_line, city, blood_group, preferred_language, national_id)
                               values (?,?,?,?,?,?,?,?,?,?,?)`);
const insEncounter = db.prepare(`insert into encounter(patient_id, location_id, kind, status, triage_level,
                                 chief_complaint, practitioner_id, arrived_at)
                                 values (?,?,?,?,?,?,?,?)`);
const insNote = db.prepare(`insert into note(encounter_id, author_id, kind, body) values (?,?,?,?)`);
const insAllergy = db.prepare('insert into patient_allergy(patient_id, substance, reaction, severity) values (?,?,?,?)');
const insOrder = db.prepare(`insert into clinical_order(encounter_id, ordered_by, kind, code, label, priority, status, ordered_at)
                             values (?,?,?,?,?,?,?,?)`);
const insSpec = db.prepare(`insert into specimen(order_id, accession, container, collected_by, collected_at, status)
                            values (?,?,?,?,?,?)`);
const insResult = db.prepare(`insert into result(order_id, reported_by, value_num, value_text, unit, ref_range, flag, status, reported_at)
                              values (?,?,?,?,?,?,?,?,?)`);
const insDx = db.prepare(`insert into diagnosis(encounter_id, system, code, label, is_primary, certainty, recorded_by)
                          values (?,?,?,?,?,?,?)`);
const insRx = db.prepare(`insert into prescription(encounter_id, patient_id, drug_code, dose, route, frequency, duration_days, status, prescribed_by)
                          values (?,?,?,?,?,?,?,?,?)`);
const insInv = db.prepare(`insert into invoice(number, patient_id, encounter_id, status, total_cents, paid_cents, version, created_by)
                           values (?,?,?,?,?,?,?,?)`);
const insLine = db.prepare(`insert into invoice_line(invoice_id, kind, ref_id, description, qty, unit_cents, amount_cents)
                            values (?,?,?,?,?,?,?)`);
const insPay = db.prepare(`insert into payment(invoice_id, amount_cents, method, taken_by) values (?,?,?,?)`);
const insDisp = db.prepare(`insert into prescription_dispense(prescription_id, quantity, units, dispensed_by, note) values (?,?,?,?,?)`);
const insMove = db.prepare(`insert into stock_movement(drug_code, kind, qty, reference, actor_id, reason, at) values (?,?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`);

const dxCodes = db.prepare('select code, label from diagnosis_catalogue').all();
const tests = db.prepare('select code, label, unit, ref_low, ref_high, kind from test_catalogue').all();
const drugs = db.prepare('select code, name, route, default_dose, default_freq from drug_catalogue').all();

let invSeq = db.prepare("select coalesce(max(cast(substr(number, 14) as integer)), 0) as n from invoice where number like 'INV-%'").get().n;

const t0 = Date.now();
let patients = 0, encounters = 0, orders = 0, results = 0, prescriptions = 0, invoices = 0, payments = 0;

db.exec('begin immediate');
try {
  for (let i = 0; i < PATIENT_COUNT; i++) {
    const given = pick(GIVEN);
    const family = pick(FAMILY);
    const pid = Number(insPatient.run(
      `SYN-${String(i + 1).padStart(6, '0')}`,
      given[0], family[0],
      `${int(1938, 2018)}-${String(int(1, 12)).padStart(2, '0')}-${String(int(1, 28)).padStart(2, '0')}`,
      pick(['female', 'male']),
      `+9627${int(70000000, 99999999)}`,
      `${int(1, 200)} ${pick(['Al Rabiah', 'Queen Rania St', 'Al Madinah St', 'Airport Rd'])}`,
      pick(['Amman', 'Zarqa', 'Irbid', 'Aqaba', 'Salt']),
      pick(['A+', 'A-', 'B+', 'O+', 'O-', 'AB+']),
      pick(['ar', 'en']),
      null,
    ).lastInsertRowid);
    patients++;

    if (Math.random() > 0.2) insAllergy.run(pid, pick(ALLERGIES), 'rash', pick(['mild', 'moderate']));

    if (Math.random() > 1 - ENCOUNTER_RATIO) {
      const doc = pick(physicians);
      const eid = Number(insEncounter.run(
        pid, pick(locations)?.id ?? null, pick(['ed', 'ed', 'ed', 'outpatient']), 'open', int(1, 4),
        pick(COMPLAINTS), doc.id, new Date(Date.now() - int(1, 72) * 3600_000).toISOString(),
      ).lastInsertRowid);
      encounters++;

      insNote.run(eid, doc.id, 'history', `SYNTHETIC LOAD DATA — sample history. ${pick(COMPLAINTS)} for ${int(1, 10)} days. No fever.`);

      const dx = pick(dxCodes);
      insDx.run(eid, 'ICD-10', dx.code, dx.label, 1, pick(['suspected', 'probable', 'confirmed']), doc.id);

      // orders → specimen → result
      const nTests = int(1, 3);
      for (let t = 0; t < nTests; t++) {
        const test = pick(tests.filter((x) => testCodes.has(x.code)));
        const nurse = pick(nurses);
        const oid = Number(insOrder.run(
          eid, doc.id, test.kind, test.code, test.label, pick(['routine', 'urgent']),
          'resulted', new Date(Date.now() - int(1, 48) * 3600_000).toISOString(),
        ).lastInsertRowid);
        orders++;
        const sid = Number(insSpec.run(
          oid, `ACC-SYN-${String(orders).padStart(6, '0')}`, pick(['EDTA', 'serum', 'lithium heparin']),
          nurse?.id ?? doc.id, new Date(Date.now() - int(1, 40) * 3600_000).toISOString(), 'collected',
        ).lastInsertRowid);
        const low = test.ref_low, high = test.ref_high;
        const value = low != null && high != null
          ? Math.round((low + Math.random() * (high - low) * 1.8) * 100) / 100
          : Math.round(Math.random() * 100) / 100;
        const flag = high != null && value > high ? 'high' : low != null && value < low ? 'low' : 'normal';
        insResult.run(oid, pick(labTechs)?.id ?? doc.id, value, null, test.unit,
          low != null && high != null ? `${low}-${high}` : null, flag, 'final',
          new Date(Date.now() - int(1, 30) * 3600_000).toISOString());
        results++;
        void sid;
      }

      // prescriptions
      for (let p = 0; p < int(0, 2); p++) {
        const drug = pick(drugs.filter((x) => drugCodes.has(x.code)));
        const status = pick(['active', 'dispensed']);
        const rxId = Number(insRx.run(eid, pid, drug.code, drug.default_dose, drug.route, drug.default_freq, int(1, 7),
          status, doc.id).lastInsertRowid);
        prescriptions++;
        // a 'dispensed' prescription without a dispense row is an impossible state
        if (status === 'dispensed') {
          insDisp.run(rxId, drug.default_dose, 1, pick(nurses)?.id ?? doc.id, null);
          // a seeded dispense has to move stock too, or the ledger and the balance disagree
          insMove.run(drug.code, 'dispense', -1, `rx:${rxId}`, doc.id, null);
          db.prepare('update stock_item set on_hand = on_hand - 1 where drug_code = ? and on_hand > 0').run(drug.code);
          db.prepare(`update stock_batch set qty = qty - 1
                      where id = (select id from stock_batch where drug_code = ? and qty > 0 order by expires_on asc, id asc limit 1)`)
            .run(drug.code);
        }
      }

      // invoice with lines, sometimes paid
      if (Math.random() > 0.25 && clerks.length) {
        const lines = [];
        const nLines = int(1, 4);
        for (let l = 0; l < nLines; l++) {
          const [desc, unit] = pick(SERVICES);
          const qty = int(1, 3);
          lines.push([desc, qty, unit]);
        }
        const total = lines.reduce((s, [, q, u]) => s + q * u, 0);
        const paidFraction = pick([0, 0, 0.5, 1]);
        const paid = Math.round(total * paidFraction);
        invSeq++;
        const clerk = pick(clerks);
        const iid = Number(insInv.run(
          `INV-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${String(invSeq).padStart(5, '0')}`,
          pid, eid, paid >= total && total > 0 ? 'paid' : 'open', total, paid, 1, clerk.id,
        ).lastInsertRowid);
        invoices++;
        for (const [desc, qty, unit] of lines) insLine.run(iid, 'service', null, desc, qty, unit, qty * unit);
        audit(db, { actorId: clerk.id, actorLabel: 'seeded', action: 'invoice.create', entity: 'invoice', entityId: iid,
          detail: { number: `INV-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${String(invSeq).padStart(5, '0')}`, lines: lines.length, total } });
        if (paid > 0) {
          insPay.run(iid, paid, pick(['cash', 'card', 'insurance']), clerk.id);
          payments++;
          audit(db, { actorId: clerk.id, actorLabel: 'seeded', action: 'payment.take', entity: 'invoice', entityId: iid,
            detail: { amount: paid, method: 'seeded' } });
        }
      }
    }
  }
  db.exec('commit');
} catch (err) {
  db.exec('rollback');
  throw err;
}

const credFile = path.resolve('data/stress-credentials.txt');
const NL = String.fromCharCode(10); const SEP = String.fromCharCode(9);
const credBody = ['# synthetic load-test accounts - generated ' + new Date().toISOString() + ', never for production']
  .concat(base.credentials.map((c) => [c.username, c.role, c.password].join(SEP)))
  .join(NL) + NL;
await fs.writeFile(credFile, credBody, { mode: 0o600 });

// Keep the numbering sequence in step with the invoices written above, or the next live invoice
// will collide on the unique number index.
const today = new Date().toISOString().slice(0, 10).replaceAll('-', '');
db.prepare(`insert into invoice_sequence(day, seq) values (?, ?)
            on conflict(day) do update set seq = max(seq, excluded.seq)`).run(today, invSeq);

const ms = Date.now() - t0;
console.log(JSON.stringify({
  db: DB, ms, creds: credFile,
  seeded: { patients, encounters, orders, results, prescriptions, invoices, payments },
  credentials: base.credentials.map((c) => ({ username: c.username, role: c.role })),
}, null, 2));
db.close();

/** Seed a working demo dataset: staff, locations, patients, encounters, notes, AI prompts. */

import { openDb, migrate, now } from './lib.mjs';
import { hashPassword, generatePassword } from '../server/auth.mjs';

const iso = (h) => new Date(Date.now() - h * 3600_000).toISOString();

export async function seed(db) {
  const users = [
    ['dr.haddad', 'Dr. Layla Haddad', 'physician', 'MD-4471'],
    ['dr.rahman', 'Dr. Sami Rahman', 'physician', 'MD-5582'],
    ['rn.okafor', 'N. Okafor', 'nurse', null],
    ['lab.tech', 'T. Yilmaz', 'lab', null],
    ['pharm.ali', 'F. Al-Amin', 'nurse', 'RPh-2210', 'pharmacist'],
    ['reg.ali', 'A. Ali', 'registrar', null],
    ['bill.sami', 'Sami Haddad', 'billing', null],
    ['admin', 'System Administrator', 'admin', null],
  ];
  const userStmt = db.prepare('insert or ignore into app_user(username, display_name, role, license_no) values (?,?,?,?)');
  const profileStmt = db.prepare('insert or replace into staff_profile(user_id, profile) values (?, ?)');
  for (const u of users) {
    userStmt.run(u[0], u[1], u[2], u[3]);
    if (u[4]) {
      const row = db.prepare('select id from app_user where username = ?').get(u[0]);
      if (row) profileStmt.run(row.id, u[4]);
    }
  }

  // Passwords are generated, never defaulted — there is no guessable credential in the tree.
  const credentials = [];
  for (const [username, , role, , profile] of users) {
    const row = db.prepare('select id, password_hash from app_user where username = ?').get(username);
    if (!row || row.password_hash) continue;
    const password = generatePassword();
    const { hash, salt, algo } = await hashPassword(password);
    db.prepare('update app_user set password_hash = ?, password_salt = ?, password_algo = ? where id = ?')
      .run(hash, salt, algo, row.id);
    credentials.push({ username, role: profile ?? role, password });
  }

  const locStmt = db.prepare('insert or ignore into location(code, name, kind) values (?,?,?)');
  for (const l of [
    ['ED-1', 'Emergency Department — Bay 1', 'ed'],
    ['ED-2', 'Emergency Department — Bay 2', 'ed'],
    ['OPD-A', 'Outpatient Clinic A', 'clinic'],
    ['WARD-3', 'Ward 3 — Internal Medicine', 'ward'],
    ['LAB', 'Central Laboratory', 'lab'],
  ]) locStmt.run(...l);

  const id = (table, where, args) => {
    const row = db.prepare(`select id from ${table} where ${where}`).get(...args);
    if (!row) throw new Error(`seed: missing ${table} ${where}`);
    return row.id;
  };
  const uDrHaddad = id('app_user', 'username = ?', ['dr.haddad']);
  const userId = (username) => id('app_user', 'username = ?', [username]);
  const locEd1 = id('location', 'code = ?', ['ED-1']);
  const locOpd = id('location', 'code = ?', ['OPD-A']);

  const patients = [
    ['MRN-100241', 'Yusuf', 'Karam', '1961-03-14', 'male', '+964 770 118 2244', 'O+', 'Chest tightness since this morning'],
    ['MRN-100242', 'Mariam', 'Saleh', '1988-11-02', 'female', '+964 771 903 5510', 'A-', 'Fever and flank pain for 2 days'],
    ['MRN-100243', 'Omar', 'Nasser', '2007-05-27', 'male', '+964 750 442 8891', 'B+', 'Ankle injury after football'],
    ['MRN-100244', 'Huda', 'Ibrahim', '1949-08-19', 'female', '+964 780 226 7731', 'AB+', 'Shortness of breath, known COPD'],
    ['MRN-100245', 'Karim', 'Dawood', '1995-02-08', 'male', '+964 772 550 1120', 'O-', 'Abdominal pain, right lower quadrant'],
    ['MRN-100246', 'Sara', 'Hameed', '2019-09-30', 'female', '+964 770 331 9084', 'A+', 'Fever 39.2 and rash'],
  ];
  const pStmt = db.prepare(`insert or ignore into patient
    (mrn, given_name, family_name, date_of_birth, sex, phone, blood_group, created_at, updated_at)
    values (?,?,?,?,?,?,?,?,?)`);
  for (const [mrn, g, f, dob, sex, phone, blood, ] of patients) pStmt.run(mrn, g, f, dob, sex, phone, blood, now(), now());

  const pid = (mrn) => id('patient', 'mrn = ?', [mrn]);

  // allergies
  const aStmt = db.prepare('insert into patient_allergy(patient_id, substance, reaction, severity, recorded_by) values (?,?,?,?,?)');
  const allergyCount = db.prepare('select count(*) c from patient_allergy').get().c;
  if (allergyCount === 0) {
    aStmt.run(pid('MRN-100241'), 'Penicillin', 'urticaria', 'moderate', uDrHaddad);
    aStmt.run(pid('MRN-100244'), 'Aspirin', 'bronchospasm', 'severe', uDrHaddad);
    aStmt.run(pid('MRN-100242'), 'Sulfonamides', 'rash', 'mild', uDrHaddad);
  }

  // prompt library — prompts are data, not code
  const promptStmt = db.prepare('insert or ignore into ai_prompt(name, context_name, body, version) values (?,?,?,?)');
  promptStmt.run('encounter.summary', 'encounter', [
    'You are a clinical documentation assistant inside an emergency department information system.',
    'Draft a concise SOAP-style summary of the encounter from the structured facts supplied.',
    'Rules:',
    '- Use only the facts provided. Never invent vitals, medications, results, or history.',
    '- If a section has no supporting facts, write "Not documented" for that section.',
    '- Flag anything that looks like a red-flag finding in a final "Attention" line.',
    '- Write for a physician colleague: terse, no filler, no patient-facing language.',
    '- Do not give treatment orders or dosages.',
  ].join('\n'), 1);
  promptStmt.run('patient.handover', 'patient', 'Summarise this patient for a shift handover in at most 6 bullet points, facts only.', 1);


  // ---- clinical catalogues (hand-authored starter set; import your own for production) ----
  const dxCatalogue = [
    ['R07.9', 'Chest pain, unspecified', 'Symptoms'],
    ['I21.9', 'Acute myocardial infarction, unspecified', 'Circulatory'],
    ['I10', 'Essential (primary) hypertension', 'Circulatory'],
    ['I48.91', 'Unspecified atrial fibrillation', 'Circulatory'],
    ['J44.1', 'COPD with acute exacerbation', 'Respiratory'],
    ['J18.9', 'Pneumonia, unspecified organism', 'Respiratory'],
    ['J45.901', 'Unspecified asthma with (acute) exacerbation', 'Respiratory'],
    ['R06.02', 'Shortness of breath', 'Symptoms'],
    ['N39.0', 'Urinary tract infection, site not specified', 'Genitourinary'],
    ['R10.31', 'Right lower quadrant pain', 'Symptoms'],
    ['K35.80', 'Unspecified acute appendicitis', 'Digestive'],
    ['A09', 'Infectious gastroenteritis and colitis, unspecified', 'Infectious'],
    ['S93.4', 'Sprain of ankle', 'Injury'],
    ['S52.501A', 'Fracture of shaft of radius, right arm, initial encounter', 'Injury'],
    ['L03.115', 'Cellulitis of right lower limb', 'Skin'],
    ['E11.9', 'Type 2 diabetes mellitus without complications', 'Endocrine'],
    ['R50.9', 'Fever, unspecified', 'Symptoms'],
    ['R42', 'Dizziness and giddiness', 'Symptoms'],
    ['R51', 'Headache', 'Symptoms'],
    ['F41.9', 'Anxiety disorder, unspecified', 'Mental'],
  ];
  const dxStmt2 = db.prepare('insert or ignore into diagnosis_catalogue(code, label, chapter) values (?,?,?)');
  for (const [code, label, chapter] of dxCatalogue) dxStmt2.run(code, label, chapter);

  const testCatalogue = [
    ['LOINC 2823-3', 'Potassium', 'mmol/L', 3.5, 5.1, '3.5-5.1', 'serum', 'lab', 2],
    ['LOINC 2951-2', 'Sodium', 'mmol/L', 135, 145, '135-145', 'serum', 'lab', 2],
    ['LOINC 58410-2', 'Full blood count — white cells', '10^9/L', 4, 11, '4-11', 'EDTA', 'lab', 2],
    ['LOINC 718-7', 'Haemoglobin', 'g/dL', 12, 16, '12-16', 'EDTA', 'lab', 2],
    ['LOINC 10839-9', 'Troponin I (high sensitivity)', 'ng/mL', null, 0.04, '< 0.04', 'serum', 'lab', 1],
    ['LOINC 2345-7', 'Glucose', 'mg/dL', 70, 110, '70-110', 'serum', 'lab', 1],
    ['LOINC 3094-0', 'Urea', 'mg/dL', 7, 20, '7-20', 'serum', 'lab', 2],
    ['LOINC 2160-0', 'Creatinine', 'mg/dL', 0.6, 1.2, '0.6-1.2', 'serum', 'lab', 2],
    ['LOINC 1975-2', 'Bilirubin, total', 'mg/dL', 0.1, 1.2, '0.1-1.2', 'serum', 'lab', 2],
    ['LOINC 2532-0', 'ALT', 'U/L', 7, 56, '7-56', 'serum', 'lab', 2],
    ['LOINC 24338-6', 'Arterial blood gas — pO2', 'mmHg', 80, 100, '80-100', 'arterial', 'lab', 1],
    ['LOINC 1988-5', 'C-reactive protein', 'mg/L', null, 5, '< 5', 'serum', 'lab', 3],
    ['LOCAL ECG', '12-lead ECG', null, null, null, null, null, 'procedure', 1],
    ['LOCAL CXR', 'Chest X-ray', null, null, null, null, null, 'imaging', 2],
  ];
  const testStmt2 = db.prepare(`insert or ignore into test_catalogue
    (code, label, unit, ref_low, ref_high, ref_text, specimen, kind, turnaround_hrs)
    values (?,?,?,?,?,?,?,?,?)`);
  for (const row of testCatalogue) testStmt2.run(...row);



  // ---- pharmacy reference data ----
  const drugs = [
    ['PARA-500', 'Paracetamol', 'analgesic', 'tablet', '500 mg', 'oral', '1 g', 'four times daily', 0],
    ['IBU-400', 'Ibuprofen', 'nsaid', 'tablet', '400 mg', 'oral', '400 mg', 'three times daily', 0],
    ['ASP-300', 'Aspirin', 'antiplatelet', 'tablet', '300 mg', 'oral', '300 mg', 'once', 0],
    ['CLOP-75', 'Clopidogrel', 'antiplatelet', 'tablet', '75 mg', 'oral', '75 mg', 'once daily', 0],
    ['WARF-5', 'Warfarin', 'anticoagulant', 'tablet', '5 mg', 'oral', '5 mg', 'once daily', 0],
    ['HEPARIN-5000', 'Heparin', 'anticoagulant', 'injection', '5000 units/mL', 'subcutaneous', '5000 units', 'twice daily', 0],
    ['AMOX-500', 'Amoxicillin', 'penicillin', 'capsule', '500 mg', 'oral', '500 mg', 'three times daily', 0],
    ['CEFTRI-1G', 'Ceftriaxone', 'cephalosporin', 'vial', '1 g', 'intravenous', '1 g', 'once daily', 0],
    ['SALB-NEB', 'Salbutamol', 'beta-2 agonist', 'nebuliser', '5 mg', 'inhaled', '5 mg', 'four times daily', 0],
    ['PRED-30', 'Prednisolone', 'corticosteroid', 'tablet', '30 mg', 'oral', '30 mg', 'once daily', 0],
    ['MORPH-10', 'Morphine sulfate', 'opioid', 'injection', '10 mg/mL', 'intravenous', '5 mg', 'as required', 1],
    ['ONDA-4', 'Ondansetron', 'antiemetic', 'injection', '4 mg', 'intravenous', '4 mg', 'as required', 0],
    ['ENAL-5', 'Enalapril', 'ace inhibitor', 'tablet', '5 mg', 'oral', '5 mg', 'once daily', 0],
    ['METFOR-500', 'Metformin', 'biguanide', 'tablet', '500 mg', 'oral', '500 mg', 'twice daily', 0],
  ];
  const drugStmt = db.prepare(`insert or ignore into drug_catalogue
    (code, name, drug_class, form, strength, route, default_dose, default_freq, is_controlled)
    values (?,?,?,?,?,?,?,?,?)`);
  for (const row of drugs) drugStmt.run(...row);

  const interactions = [
    ['ASP-300', 'WARF-5', 'major', 'additive bleeding risk'],
    ['CLOP-75', 'WARF-5', 'major', 'additive bleeding risk'],
    ['IBU-400', 'WARF-5', 'major', 'GI bleeding risk'],
    ['ASP-300', 'IBU-400', 'moderate', 'reduced antiplatelet effect'],
    ['ENAL-5', 'IBU-400', 'moderate', 'reduced renal function'],
    ['AMOX-500', 'WARF-5', 'moderate', 'raised INR'],
    ['MORPH-10', 'ONDA-4', 'minor', 'additive QT prolongation'],
  ];
  const ixStmt = db.prepare('insert or ignore into drug_interaction(drug_a, drug_b, severity, effect) values (?,?,?,?)');
  for (const row of interactions) ixStmt.run(...row);

  // Starting stock: one synthetic lot per drug, above the early-return guard below so an existing
  // database still receives it (the trap that starved the catalogues in C4).
  const stockStmt = db.prepare(`insert or ignore into stock_item(drug_code, on_hand, reorder_level, updated_at)
                                values (?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`);
  const batchStmt = db.prepare(`insert or ignore into stock_batch(drug_code, lot, expires_on, qty) values (?,?,?,?)`);
  const openingStmt = db.prepare(`insert into stock_movement(drug_code, batch_id, kind, qty, reference, reason, at)
                                  select ?, b.id, 'receipt', 100, 'opening', 'seeded opening balance',
                                         strftime('%Y-%m-%dT%H:%M:%fZ','now')
                                  from stock_batch b where b.drug_code = ? and b.lot = ?`);
  for (const row of drugs) {
    const code = row[0];
    stockStmt.run(code, 100, 20);
    batchStmt.run(code, `SYN-${code}`, '2027-12-31', 100);
    // without an opening movement the ledger and the balance disagree from the first day
    if (!db.prepare('select 1 as x from stock_movement where drug_code = ?').get(code)) {
      openingStmt.run(code, code, `SYN-${code}`);
    }
  }

  // Consulting rooms and their opening hours are reference data, not encounter data: they must be
  // seeded above the encounter guard or an existing database can never book an appointment.
  const rooms = [['room', 'Consulting Room 1'], ['room', 'Consulting Room 2'], ['chair', 'Treatment Chair 1']];
  const roomStmt = db.prepare(`insert or ignore into resource (kind, name, location_id, active, created_at) values (?,?,?,1,?)`);
  const hourStmt = db.prepare(`insert or ignore into work_hour (resource_id, weekday, start_min, end_min) values (?,?,?,?)`);
  for (const [kind, name] of rooms) {
    roomStmt.run(kind, name, locEd1 ?? null, now());
    const room = db.prepare('select id from resource where name = ?').get(name);
    for (let wd = 0; wd <= 6; wd += 1) hourStmt.run(room.id, wd, 8 * 60, 17 * 60);
  }

  // Optical tariffs live on the existing price list; the shop cannot sell what has no tariff.
  const opticalTariffs = [
    ['OPT-FRAME-1', 'Frame — acetate, black', 12000],
    ['OPT-FRAME-2', 'Frame — titanium, gunmetal', 26000],
    ['OPT-LENS-SV', 'Lens — single vision', 8000],
    ['OPT-LENS-PAL', 'Lens — progressive', 22000],
    ['OPT-LENS-PHOTO', 'Lens — photochromic single vision', 14000],
    ['OPT-CL-1', 'Contact lens — monthly pair', 9000],
  ];
  const tariffStmt = db.prepare(`insert or ignore into price_item (code, description, kind, unit_cents, active)
                                 values (?,?, 'order', ?, 1)`);
  for (const [code, description, cents] of opticalTariffs) tariffStmt.run(code, description, cents);

  // A ward with beds is reference data too: without it the bed board is empty on a fresh install.
  // The bed kind vocabulary is fixed by the schema check — standard, not "bed".
  db.prepare(`insert or ignore into ward (name, specialty, floor, active, created_at) values (?,?,?,1,?)`)
    .run('Ward A', 'Internal medicine', '2', now());
  const seededWard = db.prepare('select id from ward where name = ?').get('Ward A');
  const bedStmt = db.prepare(`insert or ignore into bed (ward_id, label, kind, active, created_at) values (?,?,?,1,?)`);
  for (const label of ['A-1', 'A-2', 'A-3', 'A-4']) bedStmt.run(seededWard.id, label, 'standard', now());

  const encCount = db.prepare('select count(*) c from encounter').get().c;
  if (encCount > 0) return { seeded: false, reason: 'encounters already present', credentials };

  const eStmt = db.prepare(`insert into encounter
    (patient_id, practitioner_id, location_id, kind, status, arrived_at, started_at, chief_complaint, triage_level, created_at, updated_at)
    values (?,?,?,?,?,?,?,?,?,?,?)`);

  const ed1 = eStmt.run(pid('MRN-100241'), uDrHaddad, locEd1, 'ed', 'open', iso(3), iso(2.5), 'Central chest pain radiating to left arm', 2, now(), now());
  const ed2 = eStmt.run(pid('MRN-100244'), uDrHaddad, locEd1, 'ed', 'open', iso(1.5), iso(1.2), 'Acute shortness of breath, COPD exacerbation', 2, now(), now());
  const opd = eStmt.run(pid('MRN-100242'), userId('dr.rahman'), locOpd, 'outpatient', 'open', iso(0.8), iso(0.7), 'Flank pain and fever', 3, now(), now());

  const encId = (res) => Number(res.lastInsertRowid);

  const noteStmt = db.prepare('insert into note(encounter_id, author_id, kind, body, source) values (?,?,?,?,?)');
  noteStmt.run(encId(ed1), userId('rn.okafor'), 'triage',
    'Triage: 58M, central chest pressure onset ~3h ago while at rest, radiates to left arm, associated diaphoresis and nausea. No prior cardiac history documented. Pain 7/10. ECG obtained, awaiting interpretation. IV access left antecubital, 18G.', 'human');
  noteStmt.run(encId(ed1), uDrHaddad, 'history',
    'History: hypertension on amlodipine, smoker 30 pack-years, no known diabetes. Denies pleuritic component. No calf pain or recent immobility. Family history: father MI at 61.', 'human');
  noteStmt.run(encId(ed2), uDrHaddad, 'history',
    'Known COPD (GOLD 3), two admissions in the past year. Increasing breathlessness and purulent sputum over 3 days. On home tiotropium. Aspirin allergy — bronchospasm.', 'human');
  noteStmt.run(encId(opd), userId('dr.rahman'), 'history',
    '2 days of fever to 38.9 with right flank pain and dysuria. No vomiting. Not pregnant. No prior urinary tract surgery.', 'human');

  const obStmt = db.prepare('insert into observation(encounter_id, code, label, value_num, value_text, unit, taken_at, recorded_by) values (?,?,?,?,?,?,?,?)');
  const vitals = [
    [encId(ed1), 'sbp', 'Systolic BP', 148, null, 'mmHg', iso(2.4)],
    [encId(ed1), 'dbp', 'Diastolic BP', 92, null, 'mmHg', iso(2.4)],
    [encId(ed1), 'hr', 'Heart rate', 102, null, 'bpm', iso(2.4)],
    [encId(ed1), 'rr', 'Respiratory rate', 20, null, 'breaths/min', iso(2.4)],
    [encId(ed1), 'spo2', 'SpO2', 96, null, '%', iso(2.4)],
    [encId(ed1), 'temp_c', 'Temperature', 36.9, null, '°C', iso(2.4)],
    [encId(ed2), 'sbp', 'Systolic BP', 132, null, 'mmHg', iso(1.1)],
    [encId(ed2), 'dbp', 'Diastolic BP', 78, null, 'mmHg', iso(1.1)],
    [encId(ed2), 'hr', 'Heart rate', 96, null, 'bpm', iso(1.1)],
    [encId(ed2), 'spo2', 'SpO2', 88, null, '%', iso(1.1)],
    [encId(ed2), 'rr', 'Respiratory rate', 26, null, 'breaths/min', iso(1.1)],
    [encId(ed2), 'temp_c', 'Temperature', 37.4, null, '°C', iso(1.1)],
    [encId(opd), 'temp_c', 'Temperature', 38.7, null, '°C', iso(0.6)],
    [encId(opd), 'hr', 'Heart rate', 104, null, 'bpm', iso(0.6)],
    [encId(opd), 'sbp', 'Systolic BP', 118, null, 'mmHg', iso(0.6)],
  ];
  for (const [enc, code, label, num, txt, unit, at] of vitals) obStmt.run(enc, code, label, num, txt, unit, at, uDrHaddad);

  const dxStmt = db.prepare('insert into diagnosis(encounter_id, system, code, label, is_primary, certainty, recorded_by) values (?,?,?,?,?,?,?)');
  dxStmt.run(encId(ed2), 'ICD-10', 'J44.1', 'COPD with acute exacerbation', 1, 'probable', uDrHaddad);
  dxStmt.run(encId(ed2), 'ICD-10', 'R06.0', 'Dyspnoea', 0, 'confirmed', uDrHaddad);

  // ---- demo orders covering every state in the loop ------------------------
  if (!db.prepare('select count(*) c from clinical_order').get().c) {
    const uLab = userId('lab.tech');
    const uNurse = userId('rn.okafor');
    const orderStmt = db.prepare(`insert into clinical_order(encounter_id, ordered_by, kind, code, label, priority, status, ordered_at)
                                  values (?,?,?,?,?,?,?,?)`);
    const specStmt = db.prepare(`insert into specimen(order_id, accession, container, collected_by, collected_at, status)
                                 values (?,?,?,?,?,?)`);
    const resStmt = db.prepare(`insert into result(order_id, reported_by, reported_at, value_num, value_text, unit, ref_range, flag, comment, status)
                                values (?,?,?,?,?,?,?,?,?,?)`);

    // encounter 1 — chest pain: troponin resulted high, ECG still awaiting a result
    const trop = Number(orderStmt.run(encId(ed1), uDrHaddad, 'lab', 'LOINC 10839-9', 'Troponin I (high sensitivity)', 'stat', 'resulted', iso(2.2)).lastInsertRowid);
    specStmt.run(trop, 'ACC-20261125-4412', 'serum', uNurse, iso(2.0), 'received');
    resStmt.run(trop, uLab, iso(1.4), 0.42, null, 'ng/mL', '< 0.04', 'high', 'Repeat in 3 hours per chest pain pathway.', 'final');

    const ecg = Number(orderStmt.run(encId(ed1), uDrHaddad, 'procedure', 'LOCAL ECG', '12-lead ECG', 'stat', 'ordered', iso(2.3)).lastInsertRowid);
    void ecg;

    // encounter 2 — COPD: CBC collected awaiting result, ABG ordered only
    const cbc = Number(orderStmt.run(encId(ed2), uDrHaddad, 'lab', 'LOINC 58410-2', 'Full blood count', 'urgent', 'collected', iso(1.0)).lastInsertRowid);
    specStmt.run(cbc, 'ACC-20261125-6188', 'EDTA', uNurse, iso(0.9), 'received');
    orderStmt.run(encId(ed2), uDrHaddad, 'lab', 'LOINC 24338-6', 'Arterial blood gas', 'urgent', 'ordered', iso(0.85));
  }

  return { seeded: true, encounters: 3, patients: patients.length, credentials };
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('seed.mjs')) {
  const db = openDb(process.env.VH_DB || undefined);
  migrate(db, { log: (m) => console.log(m) });
  const result = await seed(db);
  console.log(JSON.stringify(result, null, 2));
  db.close();
}

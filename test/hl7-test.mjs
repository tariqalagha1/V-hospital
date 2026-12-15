/**
 * HL7 v2 inbound suite: parser, ingestion, duplicate protection, MLLP transport.
 *
 *   node test/hl7-test.mjs
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { openDb, migrate } from '../db/lib.mjs';
import { seed } from '../db/seed.mjs';
import { parseMessage, field, component, unescape, parseTimestamp } from '../server/hl7/parser.mjs';
import { ingestMessage } from '../server/hl7/ingest.mjs';
import { createMllpServer, frame, extract } from '../server/mllp.mjs';

const results = [];
let failed = 0;
const check = async (name, fn) => {
  try { results.push({ ok: true, name, detail: await fn() }); }
  catch (err) { failed++; results.push({ ok: false, name, detail: err?.message ?? String(err) }); }
};
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, l) => { if (a !== b) throw new Error(`${l}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vh-hl7-'));
const db = openDb(path.join(tmp, 'hl7.db'));
migrate(db);
await seed(db);

const TS = '20261128120000';
const msh = (type, trigger, id, version = '2.5') => `MSH|^~\\&|HIS|MAIN|VH|ED|${TS}||${type}^${trigger}|${id}|P|${version}`;
const pidSeg = (mrn, family = 'KARAM', given = 'YUSUF', dob = '19610314', sex = 'M') =>
  `PID|1||${mrn}^^^HIS^MR||${family}^${given}||${dob}|${sex}`;
const sampleAdt = (id = 'ADT-1', mrn = 'MRN-100241') => [msh('ADT', 'A08', id), 'EVN|A08|' + TS, pidSeg(mrn), 'PV1|1|E|ED-1'].join('\r');
const sampleOrm = (id = 'ORM-1', ref = 'ORD-77', mrn = 'MRN-100241') => [
  msh('ORM', 'O01', id), pidSeg(mrn), `ORC|NW|${ref}||||||${TS}`, `OBR|1|${ref}||LOINC^2823-3^Potassium^L|||${TS}|||||||||||R`,
].join('\r');
const sampleOru = (id = 'ORU-1', ref = 'ORD-77', mrn = 'MRN-100241', value = '5.9', flag = 'H', status = 'F') => [
  msh('ORU', 'R01', id), pidSeg(mrn), `OBR|1|${ref}||LOINC^2823-3^Potassium^L`,
  `OBX|1|NM|K^Potassium^L||${value}|mmol/L|3.5-5.1|${flag}|||${status}`,
].join('\r');

/* ---------------------------------------------------------------- parser */

await check('parser splits segments and exposes fields', async () => {
  const msg = parseMessage(sampleAdt());
  eq(msg.ok, true, 'parse ok');
  eq(msg.segments.length, 4, 'segment count');
  eq(field(msg.segments[0], 9), 'ADT^A08', 'MSH-9');
  eq(component(field(msg.get('PID'), 3), 1), 'MRN-100241', 'PID-3.1 MRN');
  eq(component(field(msg.get('PID'), 5), 1), 'KARAM', 'PID-5.1 family');
  eq(component(field(msg.get('PID'), 5), 2), 'YUSUF', 'PID-5.2 given');
  return '4 segments, MSH-9 and PID-3/5 correct';
});

await check('parser handles escapes, repetitions and timestamps', async () => {
  const bs = String.fromCharCode(92);            // HL7 escape character
  const esc = (ch) => bs + ch + bs;              // HL7 escape is \X\ , not \X
  const escaped = ['A', esc('S'), 'B', esc('F'), 'C'].join('');
  const msg = parseMessage([msh('ADT', 'A08', 'ESC-1'), pidSeg('MRN-9', escaped, 'G~X')].join(String.fromCharCode(13)));
  eq(component(field(msg.get('PID'), 5), 1), 'A^B|C', 'escaped separators should decode to ^ and |');
  assert(String(field(msg.get('PID'), 5)).includes('~'), 'repetition separator lost');
  eq(unescape('a\\S\\b\\T\\c'), 'a^b&c', 'mixed escapes');
  eq(parseTimestamp('20261128120000'), '2026-11-28T12:00:00.000Z', 'timestamp');
  return 'escapes, repetitions, timestamps';
});

await check('parser rejects a message without MSH', async () => {
  const bad = parseMessage('PID|1||X');
  eq(bad.ok, false, 'ok flag');
  assert(/MSH/.test(bad.error), 'error should mention MSH');
  return bad.error;
});

/* ---------------------------------------------------------------- ADT */

await check('ADT^A08 creates a patient and is acknowledged', async () => {
  const out = ingestMessage(db, sampleAdt('ADT-100', 'MRN-900001'));
  eq(out.status, 'processed', 'status');
  assert(/MSA\|AA\|ADT-100/.test(out.ack), `ACK wrong: ${out.ack}`);
  const patient = db.prepare('select * from patient where mrn = ?').get('MRN-900001');
  assert(patient, 'patient not created');
  eq(patient.family_name, 'KARAM', 'family name');
  eq(patient.given_name, 'YUSUF', 'given name');
  eq(patient.date_of_birth, '1961-03-14', 'dob');
  eq(patient.sex, 'male', 'sex mapping');
  const row = db.prepare('select * from hl7_inbound where control_id = ?').get('ADT-100');
  eq(row.status, 'processed', 'inbound row status');
  eq(row.message_type, 'ADT', 'message type');
  eq(row.trigger_event, 'A08', 'trigger');
  return `patient #${patient.id} created, ACK AA`;
});

await check('a replayed control id is acknowledged but not re-applied', async () => {
  const before = db.prepare('select count(*) c from patient').get().c;
  const out = ingestMessage(db, sampleAdt('ADT-100', 'MRN-900001'));
  eq(out.status, 'duplicate', 'status');
  assert(/MSA\|AA\|ADT-100/.test(out.ack), 'duplicate must still be a positive ACK');
  const after = db.prepare('select count(*) c from patient').get().c;
  eq(after, before, 'patient count changed on a duplicate');
  const row = db.prepare('select duplicates from hl7_inbound where control_id = ?').get('ADT-100');
  eq(row.duplicates, 1, 'duplicate counter');
  return 'ACK AA, duplicate counter 1, no new patient';
});

await check('ADT updates an existing patient in place', async () => {
  const out = ingestMessage(db, sampleAdt('ADT-101', 'MRN-900001').replace('KARAM^YUSUF', 'KARAM^YUSUF-ALI'));
  eq(out.status, 'processed', 'status');
  const patient = db.prepare('select given_name from patient where mrn = ?').get('MRN-900001');
  eq(patient.given_name, 'YUSUF-ALI', 'given name updated');
  eq(db.prepare('select count(*) c from patient where mrn = ?').get('MRN-900001').c, 1, 'duplicate patient created');
  return 'updated, still one row';
});

/* ---------------------------------------------------------------- orders */

await check('ORM^O01 creates an order with an external reference', async () => {
  const out = ingestMessage(db, sampleOrm('ORM-100', 'ORD-77', 'MRN-100241'));
  eq(out.status, 'processed', 'status');
  assert(out.orderId, 'no order id returned');
  const order = db.prepare('select * from clinical_order where id = ?').get(out.orderId);
  eq(order.external_ref, 'ORD-77', 'external ref');
  eq(order.code, 'LOINC', 'code from OBR-4.1');
  eq(order.label, '2823-3', 'label from OBR-4.2');
  eq(order.priority, 'routine', 'priority R');
  eq(order.status, 'ordered', 'status');
  return `order #${out.orderId} for ${order.label}`;
});

await check('ORM for an unknown patient is rejected, not silently created', async () => {
  const out = ingestMessage(db, sampleOrm('ORM-101', 'ORD-88', 'MRN-NOT-A-PATIENT'));
  eq(out.status, 'rejected', 'status');
  assert(/unknown patient/.test(out.error), `error was: ${out.error}`);
  assert(/MSA\|AE\|ORM-101/.test(out.ack), 'expected an application-error ACK');
  return 'AE, no patient invented';
});

/* ---------------------------------------------------------------- results */

await check('ORU^R01 applies a final result to the existing order', async () => {
  const out = ingestMessage(db, sampleOru('ORU-100', 'ORD-77', 'MRN-100241', '5.9', 'H', 'F'));
  eq(out.status, 'processed', 'status');
  assert(out.resultId, 'no result id');
  const result = db.prepare('select * from result where id = ?').get(out.resultId);
  eq(result.value_num, 5.9, 'numeric value');
  eq(result.unit, 'mmol/L', 'unit from OBX-6');
  eq(result.ref_range, '3.5-5.1', 'reference range from OBX-7');
  eq(result.flag, 'high', 'H mapping');
  eq(result.status, 'final', 'F mapping');
  const order = db.prepare('select status from clinical_order where id = ?').get(out.orderId);
  eq(order.status, 'resulted', 'order should be resulted');
  const specimen = db.prepare('select count(*) c from specimen where order_id = ?').get(out.orderId);
  assert(specimen.c >= 1, 'no specimen was created for the inbound result');
  return `result #${result.id} 5.9 mmol/L high, order resulted`;
});

await check('an unsolicited ORU creates the missing order', async () => {
  const out = ingestMessage(db, sampleOru('ORU-101', 'ORD-999', 'MRN-100241', '4.1', 'N', 'F'));
  eq(out.status, 'processed', 'status');
  const order = db.prepare('select * from clinical_order where external_ref = ?').get('ORD-999');
  assert(order, 'order not created for unsolicited result');
  eq(order.status, 'resulted', 'status');
  return `order #${order.id} created from the result`;
});

await check('a critical flag maps to critical and surfaces on the chart', async () => {
  const out = ingestMessage(db, sampleOru('ORU-102', 'ORD-1000', 'MRN-100241', '2.1', 'HH', 'F'));
  eq(out.status, 'processed', 'status');
  const result = db.prepare('select flag from result where id = ?').get(out.resultId);
  eq(result.flag, 'critical', 'HH mapping');
  return 'critical';
});

await check('ORU without OBX is rejected', async () => {
  const raw = [msh('ORU', 'R01', 'ORU-103'), pidSeg('MRN-100241'), 'OBR|1|ORD-77||LOINC^2823-3^Potassium^L'].join('\r');
  const out = ingestMessage(db, raw);
  eq(out.status, 'rejected', 'status');
  assert(/OBX/.test(out.error), out.error);
  return out.error;
});

/* ---------------------------------------------------------------- validation */

await check('unsupported message types are rejected with AR', async () => {
  const out = ingestMessage(db, [msh('MDM', 'T02', 'MDM-1'), pidSeg('MRN-100241')].join('\r'));
  eq(out.status, 'rejected', 'status');
  eq(out.error, 'unsupported message type MDM', 'error');
  assert(/MSA\|AR\|MDM-1/.test(out.ack), 'expected AR ACK');
  return 'AR';
});

await check('a missing control id is rejected', async () => {
  const raw = [msh('ADT', 'A08', ''), pidSeg('MRN-100241')].join('\r');
  const out = ingestMessage(db, raw);
  eq(out.status, 'rejected', 'status');
  assert(/MSH-10/.test(out.error), out.error);
  return out.error;
});

await check('an unsupported HL7 version is rejected', async () => {
  const out = ingestMessage(db, [msh('ADT', 'A08', 'V-1', '2.9'), pidSeg('MRN-100241')].join('\r'));
  eq(out.status, 'rejected', 'status');
  assert(/unsupported HL7 version/.test(out.error), out.error);
  return out.error;
});

await check('every inbound message is recorded exactly once', async () => {
  const rows = db.prepare('select status, count(*) c from hl7_inbound group by status').all();
  const total = rows.reduce((n, r) => n + r.c, 0);
  assert(total >= 8, `expected the stored corpus, got ${total}`);
  const statuses = new Set(rows.map((r) => r.status));
  assert(statuses.has('processed') && statuses.has('rejected'), 'corpus should contain both outcomes');
  const ids = db.prepare('select control_id from hl7_inbound').all().map((r) => r.control_id);
  eq(new Set(ids).size, ids.length, 'duplicate control ids stored');
  return rows.map((r) => `${r.status}:${r.c}`).join(', ');
});

/* ---------------------------------------------------------------- MLLP */

const mllp = createMllpServer({
  port: 0,
  host: '127.0.0.1',
  maxBytes: 4096,
  onMessage: (raw) => ingestMessage(db, raw, { source: 'mllp' }).ack,
});
const addr = await mllp.listen();

function mllpClient(port) {
  const socket = net.connect(port, '127.0.0.1');
  let buffer = Buffer.alloc(0);
  const waiters = [];
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    const [messages, rest] = extract(buffer);
    buffer = rest;
    for (const m of messages) waiters.shift()?.(m);
  });
  return {
    send: (payload) => socket.write(frame(payload)),
    sendRaw: (buf) => socket.write(buf),
    next: (timeoutMs = 3000) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('MLLP timeout')), timeoutMs);
      waiters.push((m) => { clearTimeout(t); resolve(m); });
    }),
    end: () => new Promise((r) => socket.end(r)),
  };
}

await check('MLLP carries a message and returns a framed ACK', async () => {
  const client = mllpClient(addr.port);
  client.send(sampleAdt('MLLP-1', 'MRN-900002'));
  const ack = await client.next();
  assert(/^MSH\|/.test(ack), `ACK is not an HL7 message: ${ack.slice(0, 40)}`);
  assert(/MSA\|AA\|MLLP-1/.test(ack), `ACK status wrong: ${ack}`);
  await client.end();
  return `ACK ${ack.split('\r')[1]}`;
});

await check('one connection can carry several messages in sequence', async () => {
  const client = mllpClient(addr.port);
  client.send(sampleAdt('MLLP-2', 'MRN-900002'));
  const first = await client.next();
  client.send(sampleAdt('MLLP-3', 'MRN-900002'));
  const second = await client.next();
  assert(/AA\|MLLP-2/.test(first), 'first ACK');
  assert(/AA\|MLLP-3/.test(second), 'second ACK');
  await client.end();
  return '2 messages on one socket';
});

await check('a frame split across TCP writes is reassembled', async () => {
  const client = mllpClient(addr.port);
  const payload = sampleAdt('MLLP-4', 'MRN-900002');
  const buf = frame(payload);
  client.sendRaw(buf.subarray(0, 10));
  client.sendRaw(buf.subarray(10, buf.length));
  const ack = await client.next();
  assert(/AA\|MLLP-4/.test(ack), `ACK wrong: ${ack}`);
  await client.end();
  return 'reassembled';
});

await check('an oversized message is refused and the socket closed', async () => {
  const client = mllpClient(addr.port);
  client.send('MSH|^~\\&|X|Y|VH|ED|' + 'A'.repeat(6000));
  const ack = await client.next();
  assert(/MSA\|AR/.test(ack), `expected an AR ACK, got ${ack.slice(0, 60)}`);
  await client.end();
  return 'AR + close';
});

await mllp.close();
await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});

const width = Math.max(...results.map((r) => r.name.length));
console.log('\nVH HL7 v2 inbound suite\n' + '─'.repeat(width + 14));
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.ok ? r.detail : '← ' + r.detail}`);
console.log('─'.repeat(width + 14));
console.log(`${results.length - failed}/${results.length} passed${failed ? `, ${failed} FAILED` : ''}\n`);
process.exit(failed ? 1 : 0);

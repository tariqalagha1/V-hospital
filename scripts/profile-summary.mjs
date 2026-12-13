/**
 * Summarise a V8 .cpuprofile: self time per function, and per file. Profiles the whole process (driver + server share it),
 * which is why the report labels it "process" rather than "server".
 */
import { readFileSync } from 'node:fs';

const file = process.argv[2] ?? 'data/profiles/mission-002.cpuprofile';
const p = JSON.parse(readFileSync(file, 'utf8'));
const byId = new Map(p.nodes.map((n) => [n.id, n]));
const self = new Map();
const total = p.timeDeltas.reduce((a, b) => a + b, 0) || 1;
p.samples.forEach((id, i) => {
  const n = byId.get(id);
  if (!n) return;
  const f = n.callFrame;
  const key = `${f.functionName || '(anonymous)'} @ ${(f.url || '').replace(/^file:\/\/\//, '').split('/').slice(-2).join('/')}:${f.lineNumber}`;
  self.set(key, (self.get(key) ?? 0) + (p.timeDeltas[i] ?? 0));
});
const rows = [...self.entries()].sort((a, b) => b[1] - a[1]);
const ms = (us) => +(us / 1000).toFixed(1);
console.log('profile', file, 'duration(s)', ms(total) / 1000, 'samples', p.samples.length);
console.log('top self-time:');
for (const [k, v] of rows.slice(0, 25)) console.log(String(ms(v)).padStart(9), 'ms', (100 * v / total).toFixed(1) + '%', k);
const byFile = new Map();
for (const [k, v] of rows) {
  const f = k.split(' @ ')[1]?.split(':')[0] ?? 'unknown';
  byFile.set(f, (byFile.get(f) ?? 0) + v);
}
console.log('by file:');
for (const [k, v] of [...byFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
  console.log(String(ms(v)).padStart(9), 'ms', (100 * v / total).toFixed(1) + '%', k);
}

/**
 * Evidence for the priority review. Read-only: this prints facts about what exists, and changes nothing.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const parity = JSON.parse(readFileSync(path.join(root, 'docs/parity.json'), 'utf8'));
const req = JSON.parse(readFileSync(path.join(root, 'docs/original-requirements.json'), 'utf8'));
const out = {};

const byModule = (m) => parity.features.filter((f) => f.module === m);
const statuses = (fs) => fs.reduce((acc, f) => { acc[f.status] = (acc[f.status] ?? 0) + 1; return acc; }, {});

for (const m of ['Medical', 'ERP']) {
  const fs = byModule(m);
  out[m] = {
    total: fs.length,
    statuses: statuses(fs),
    outstanding: fs.filter((f) => !['MATCHED', 'ENHANCED'].includes(f.status)).map((f) => ({
      feature: f.feature, status: f.status, examined: f.examined, gap: (f.gap ?? '').slice(0, 150),
    })),
  };
}

// dependency edges between modules, from the requirement graph
const reqById = new Map(req.requirements.map((r) => [r.id, r]));
const edges = [];
for (const r of req.requirements) {
  for (const d of r.dependencies ?? []) {
    const to = reqById.get(d);
    if (to) edges.push({ from: r.id, fromModule: r.module, to: d, toModule: to.module });
  }
}
out.edges = {
  total: edges.length,
  medicalDependsOnErp: edges.filter((e) => e.fromModule === 'Medical' && e.toModule === 'ERP'),
  erpDependsOnMedical: edges.filter((e) => e.fromModule === 'ERP' && e.toModule === 'Medical'),
  crossModuleOther: edges.filter((e) => e.fromModule !== e.toModule
    && !(e.fromModule === 'Medical' && e.toModule === 'ERP')
    && !(e.fromModule === 'ERP' && e.toModule === 'Medical')),
};

// readiness per module: whose prerequisites are already built (PARTIAL counts as available capability)
const available = new Set(parity.features.filter((f) => ['MATCHED', 'ENHANCED', 'PARTIAL'].includes(f.status))
  .map((f) => f.feature));
const reqReadiness = (m) => {
  const rs = req.requirements.filter((r) => r.module === m && r.status !== 'accepted');
  const ready = rs.filter((r) => (r.dependencies ?? []).every((d) => {
    const dep = reqById.get(d);
    if (!dep) return true;
    return dep.status === 'accepted' || available.has(dep.parity_feature);
  }));
  return { open: rs.length, ready: ready.length, names: ready.map((r) => r.parity_feature) };
};
out.readiness = { Medical: reqReadiness('Medical'), ERP: reqReadiness('ERP') };

// how many of each module's requirements have packaged evidence at all
const fs = await import('node:fs');
const evidence = new Set(fs.readdirSync(path.join(root, 'docs/evidence')).filter((f) => f.endsWith('.json'))
  .map((f) => f.replace('.json', '')));
out.evidence = {
  ids: [...evidence].sort(),
};

console.log(JSON.stringify(out, null, 1));

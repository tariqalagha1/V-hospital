/** Inventory the reference database: modules, UI tree, forms, reports, permissions, AI, row counts. */
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';

const db = new DatabaseSync('C:/Users/tariq/Documents/HM7-binary/app/demo.db.db3', { readOnly: true });
const all = (sql) => { try { return db.prepare(sql).all(); } catch { return []; } };
const safe = (name) => `"${name.replace(/"/g, '""')}"`;

const tables = all("select name from sqlite_master where type='table' and name not like 'sqlite_%' order by name").map((r) => r.name);
const counts = {};
for (const t of tables) {
  try { counts[t] = db.prepare(`select count(*) c from ${safe(t)}`).get().c; } catch { counts[t] = null; }
}

const out = {
  source: { file: 'demo.db.db3', sha256: '18aa85e8570162b510851a57da0efd7f2924982810de455ada259bbc187899a3' },
  tables: tables.length,
  modules: all('select ID, Name, Version from VS_Module order by ID'),
  uiModules: all('select * from VS_UIModule order by ID limit 200'),
  formTemplates: all('select ID, Name from VS_FormTemplate order by ID'),
  reportTemplates: all('select ID, Name from VS_ReportTemplate order by ID limit 100'),
  reportTemplateCount: all('select count(*) c from VS_ReportTemplate')[0]?.c ?? null,
  permissions: all('select * from VS_Permission order by ID limit 200'),
  permissionCount: all('select count(*) c from VS_Permission')[0]?.c ?? null,
  roles: all('select ID, Name from VS_Role order by ID'),
  groups: all('select ID, Name from VS_Group order by ID'),
  users: all('select ID, Name from VS_User order by ID'),
  aiModels: all('select ID, DisplayName, ApiName, ModelName, UriString from VS_AIModel'),
  aiPrompts: all('select ID, DisplayName, ContextName, PromptType from VS_AIPrompt'),
  aiSessions: all('select count(*) c from VS_AIChatSession')[0]?.c ?? null,
  drugs: { names: all('select count(*) c from VS_DrugName')[0]?.c ?? 0, groups: all('select count(*) c from VS_DrugGroup')[0]?.c ?? 0, interactions: all('select count(*) c from VS_DrugInteraction')[0]?.c ?? 0 },
  tests: { groups: all('select count(*) c from VS_MedicalTestGroup')[0]?.c ?? 0, tests: all('select count(*) c from VS_MedicalTest')[0]?.c ?? 0, fields: all('select count(*) c from VS_MedicalTestField')[0]?.c ?? 0 },
  items: { items: all('select count(*) c from VS_Item')[0]?.c ?? 0, categories: all('select count(*) c from VS_ItemCategory')[0]?.c ?? 0, priceLists: all('select count(*) c from VS_PriceList')[0]?.c ?? 0 },
  patients: all('select count(*) c from VS_Patient')[0]?.c ?? 0,
  consultations: all('select count(*) c from VS_PatientConsultation')[0]?.c ?? 0,
  claims: all('select count(*) c from VS_PatientClaim')[0]?.c ?? 0,
  claimsProcessors: all('select ID, ProviderCode from VS_ClaimsProcessorConfig'),
  dicomProviders: all('select ID, Name from VS_DicomProvider'),
  medicalChannels: all('select ID, Name from VS_MedicalChannel'),
  rowCounts: counts,
  nonEmptyTables: Object.entries(counts).filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1]),
};
db.close();
writeFileSync('docs/evidence/hm7-inventory.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify({
  tables: out.tables,
  nonEmpty: out.nonEmptyTables.length,
  modules: out.modules.map((m) => m.Name),
  forms: out.formTemplates.length,
  reports: out.reportTemplateCount,
  permissions: out.permissionCount,
  roles: out.roles.map((r) => r.Name),
  aiModels: out.aiModels,
  aiPrompts: out.aiPrompts.length,
  drugs: out.drugs, tests: out.tests, items: out.items,
  patients: out.patients, consultations: out.consultations, claims: out.claims,
  topTables: out.nonEmptyTables.slice(0, 25),
}, null, 2));

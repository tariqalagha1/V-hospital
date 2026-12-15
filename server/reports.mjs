/**
 * Reports — a designer-backed reporting surface, not a CSV button.
 *
 * Every report is a stored definition: dataset key, chosen columns, filters, sort and layout. The server
 * owns the only SQL, and it is built from a whitelist keyed by dataset — a template names columns and
 * filters by key, never by expression, so nothing a user types can reach the statement text. That is the
 * whole point: a hospital report designer that accepts SQL is a query console on patient and financial
 * data, and the requirement is authorised data-source selection.
 *
 * Runs are append-only, so "who rendered the revenue report last Tuesday, and with which dates" survives.
 */

import { withTx } from '../db/tx.mjs';
import { HttpError } from './errors.mjs';
import { audit } from '../db/lib.mjs';
import { assertSqlIdentifier } from './sql-ident.mjs';

const MAX_ROWS = 5000;

/**
 * The whitelist. Each dataset exposes readable columns, the filters it may carry, and the ORDER BY
 * expressions it allows. `sql` here is authored by us, never by the caller.
 */
export const DATASETS = {
  invoices: {
    label: 'Invoices',
    columns: {
      number: { label: 'Invoice', sql: 'i.number' },
      mrn: { label: 'MRN', sql: 'p.mrn' },
      patient: { label: 'Patient', sql: "p.given_name || ' ' || p.family_name" },
      status: { label: 'Status', sql: 'i.status' },
      total: { label: 'Total', sql: 'round(i.total_cents / 100.0, 2)' },
      paid: { label: 'Paid', sql: 'round(i.paid_cents / 100.0, 2)' },
      balance: { label: 'Balance', sql: 'round((i.total_cents - i.credited_cents - i.paid_cents) / 100.0, 2)' },
      issued_on: { label: 'Issued', sql: "date(i.created_at)" },
    },
    from: 'invoice i join patient p on p.id = i.patient_id',
    filters: {
      status: { type: 'enum', values: ['open', 'partial', 'paid', 'void'], sql: 'i.status = ?' },
      from_date: { type: 'date', sql: "date(i.created_at) >= date(?)" },
      to_date: { type: 'date', sql: "date(i.created_at) <= date(?)" },
    },
    order: { issued_on: 'i.created_at', total: 'i.total_cents', balance: 'i.total_cents - i.credited_cents - i.paid_cents' },
  },
  payments: {
    label: 'Payments taken',
    columns: {
      invoice: { label: 'Invoice', sql: 'i.number' },
      mrn: { label: 'MRN', sql: 'p.mrn' },
      method: { label: 'Method', sql: 'pay.method' },
      amount: { label: 'Amount', sql: 'round(pay.amount_cents / 100.0, 2)' },
      taken_on: { label: 'Taken', sql: "date(pay.received_at)" },
    },
    from: 'payment pay join invoice i on i.id = pay.invoice_id join patient p on p.id = i.patient_id',
    filters: {
      from_date: { type: 'date', sql: "date(pay.received_at) >= date(?)" },
      to_date: { type: 'date', sql: "date(pay.received_at) <= date(?)" },
    },
    order: { taken_on: 'pay.received_at', amount: 'pay.amount_cents' },
  },
  refunds: {
    label: 'Refunds and reversals',
    columns: {
      invoice: { label: 'Invoice', sql: 'i.number' },
      kind: { label: 'Kind', sql: 'adj.kind' },
      amount: { label: 'Amount', sql: 'round(adj.amount_cents / 100.0, 2)' },
      reason: { label: 'Reason', sql: 'adj.reason' },
      refunded_on: { label: 'Refunded', sql: "date(adj.created_at)" },
    },
    from: 'payment_adjustment adj join payment pay on pay.id = adj.payment_id join invoice i on i.id = pay.invoice_id',
    filters: {
      kind: { type: 'enum', values: ['refund', 'reversal'], sql: 'adj.kind = ?' },
      from_date: { type: 'date', sql: "date(adj.created_at) >= date(?)" },
      to_date: { type: 'date', sql: "date(adj.created_at) <= date(?)" },
    },
    order: { refunded_on: 'adj.created_at', amount: 'adj.amount_cents' },
  },
  appointments: {
    label: 'Appointments',
    columns: {
      starts_at: { label: 'Starts', sql: "strftime('%Y-%m-%d %H:%M', a.starts_at)" },
      patient: { label: 'Patient', sql: "p.given_name || ' ' || p.family_name" },
      mrn: { label: 'MRN', sql: 'p.mrn' },
      resource: { label: 'Room', sql: 'r.name' },
      clinician: { label: 'Clinician', sql: 'u.display_name' },
      status: { label: 'Status', sql: 'a.status' },
    },
    from: 'appointment a join patient p on p.id = a.patient_id left join resource r on r.id = a.resource_id left join app_user u on u.id = a.clinician_id',
    filters: {
      status: { type: 'enum', values: ['booked', 'completed', 'cancelled', 'no_show'], sql: 'a.status = ?' },
      from_date: { type: 'date', sql: "date(a.starts_at) >= date(?)" },
      to_date: { type: 'date', sql: "date(a.starts_at) <= date(?)" },
    },
    order: { starts_at: 'a.starts_at', patient: 'p.family_name' },
  },
  admissions: {
    label: 'Admissions',
    columns: {
      admitted_on: { label: 'Admitted', sql: "strftime('%Y-%m-%d %H:%M', ad.admitted_at)" },
      mrn: { label: 'MRN', sql: 'p.mrn' },
      patient: { label: 'Patient', sql: "p.given_name || ' ' || p.family_name" },
      ward: { label: 'Ward', sql: 'w.name' },
      bed: { label: 'Bed', sql: 'b.label' },
      status: { label: 'Status', sql: 'ad.status' },
    },
    from: 'admission ad join patient p on p.id = ad.patient_id left join bed b on b.id = ad.bed_id left join ward w on w.id = b.ward_id',
    filters: {
      status: { type: 'enum', values: ['admitted', 'discharged'], sql: 'ad.status = ?' },
      from_date: { type: 'date', sql: "date(ad.admitted_at) >= date(?)" },
      to_date: { type: 'date', sql: "date(ad.admitted_at) <= date(?)" },
    },
    order: { admitted_on: 'ad.admitted_at', patient: 'p.family_name' },
  },
  stock: {
    label: 'Stock on hand',
    columns: {
      code: { label: 'Code', sql: 'd.code' },
      drug: { label: 'Item', sql: 'd.name' },
      form: { label: 'Form', sql: 'd.form' },
      on_hand: { label: 'On hand', sql: 's.on_hand' },
      reorder_level: { label: 'Reorder at', sql: 's.reorder_level' },
      unit: { label: 'Unit', sql: 'coalesce(d.inventory_unit, d.dispense_unit)' },
    },
    from: 'stock_item s join drug_catalogue d on d.code = s.drug_code',
    filters: {
      low: { type: 'flag', sql: 's.on_hand <= s.reorder_level' },
    },
    order: { drug: 'd.name', on_hand: 's.on_hand' },
  },
  patients: {
    label: 'Patient register',
    columns: {
      mrn: { label: 'MRN', sql: 'p.mrn' },
      family_name: { label: 'Family name', sql: 'p.family_name' },
      given_name: { label: 'Given name', sql: 'p.given_name' },
      sex: { label: 'Sex', sql: 'p.sex' },
      date_of_birth: { label: 'Born', sql: 'p.date_of_birth' },
      registered_on: { label: 'Registered', sql: "date(p.created_at)" },
    },
    from: 'patient p',
    filters: {
      from_date: { type: 'date', sql: "date(p.created_at) >= date(?)" },
      to_date: { type: 'date', sql: "date(p.created_at) <= date(?)" },
    },
    order: { family_name: 'p.family_name', registered_on: 'p.created_at' },
  },
};

export function listDatasets() {
  return Object.entries(DATASETS).map(([key, d]) => ({
    key,
    label: d.label,
    columns: Object.entries(d.columns).map(([k, c]) => ({ key: k, label: c.label })),
    filters: Object.entries(d.filters).map(([k, f]) => ({ key: k, type: f.type, values: f.values ?? null })),
    sortable: Object.keys(d.order),
  }));
}

const json = (text, fallback) => { try { return JSON.parse(text); } catch { return fallback; } };
const clean = (v) => (typeof v === 'string' ? v.trim() : v);

function roleList(text) {
  return String(text || '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** Read role gating mirrors HM7's ReadRoleID: an empty list means "anyone holding report.read". */
function canRead(template, role) {
  const roles = roleList(template.read_roles);
  return roles.length === 0 || roles.includes(role);
}

function shape(template) {
  return {
    id: template.id,
    name: template.name,
    folder: template.folder_name ?? null,
    dataset: template.dataset,
    columns: json(template.columns_json, []),
    filters: json(template.filters_json, []),
    sort: json(template.sort_json, []),
    layout: json(template.layout_json, {}),
    readRoles: roleList(template.read_roles),
    writeRoles: roleList(template.write_roles),
    version: template.version,
    createdAt: template.created_at,
    updatedAt: template.updated_at,
  };
}

function validateDefinition(db, def, { partial = false } = {}) {
  const out = {};
  if (!partial || def.dataset !== undefined) {
    const key = clean(def.dataset);
    try { assertSqlIdentifier(key, Object.keys(DATASETS), 'report dataset'); }
    catch { throw new HttpError(400, 'unknown_dataset', `No such dataset: ${key}`); }
    out.dataset = key;
  }
  const dataset = DATASETS[clean(def.dataset)] ?? null;

  if (!partial || def.columns !== undefined) {
    const cols = Array.isArray(def.columns) ? def.columns : [];
    if (cols.length === 0) throw new HttpError(400, 'columns_required', 'Choose at least one column.');
    const seen = new Set();
    out.columns = cols.map((c) => {
      const key = clean(c?.key ?? c);
      if (!dataset) {
        // dataset not supplied on a partial patch: validate against the stored template instead
        return { key, label: clean(c?.label) || key };
      }
      if (!dataset.columns[key]) throw new HttpError(400, 'unknown_column', `Dataset has no column ${key}`);
      if (seen.has(key)) throw new HttpError(400, 'duplicate_column', `Column ${key} chosen twice`);
      seen.add(key);
      return { key, label: clean(c?.label) || dataset.columns[key].label };
    });
  }
  if (!partial || def.filters !== undefined) {
    const filters = Array.isArray(def.filters) ? def.filters : [];
    out.filters = filters.map((f) => {
      const key = clean(f?.key);
      if (dataset && !dataset.filters[key]) throw new HttpError(400, 'unknown_filter', `Dataset has no filter ${key}`);
      return { key, value: f?.value ?? null };
    });
  }
  if (!partial || def.sort !== undefined) {
    const sort = Array.isArray(def.sort) ? def.sort : [];
    out.sort = sort.map((s) => {
      const key = clean(s?.key);
      const dir = String(s?.dir || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc';
      if (dataset && !dataset.order[key]) throw new HttpError(400, 'unknown_sort', `Dataset cannot sort by ${key}`);
      return { key, dir };
    });
  }
  return out;
}

function templateRow(db, id) {
  const row = db.prepare(`select t.*, f.name as folder_name from report_template t
                          left join report_folder f on f.id = t.folder_id where t.id = ?`).get(Number(id));
  if (!row) throw new HttpError(404, 'template_not_found', 'No such report template.');
  return row;
}

export function listTemplates(db, { role = null } = {}) {
  const rows = db.prepare(`select t.*, f.name as folder_name from report_template t
                           left join report_folder f on f.id = t.folder_id order by t.name`).all();
  return rows.filter((r) => role === null || canRead(r, role)).map(shape);
}

export function listFolders(db) {
  return db.prepare('select id, name from report_folder order by name').all();
}

export function createFolder(db, { name, actorId = null }) {
  const clean_name = clean(name);
  if (!clean_name) throw new HttpError(400, 'name_required', 'A folder needs a name.');
  return withTx(db, () => {
    const existing = db.prepare('select * from report_folder where name = ?').get(clean_name);
    if (existing) return existing;
    const { lastInsertRowid } = db.prepare('insert into report_folder (name) values (?)').run(clean_name);
    audit(db, { actorId, action: 'report.folder.create', entity: 'report_folder', entityId: Number(lastInsertRowid), detail: { name: clean_name } });
    return db.prepare('select * from report_folder where id = ?').get(Number(lastInsertRowid));
  });
}

export function createTemplate(db, { name, dataset, columns, filters = [], sort = [], layout = {}, readRoles = '', writeRoles = '', folder = null, actorId = null }) {
  const clean_name = clean(name);
  if (!clean_name) throw new HttpError(400, 'name_required', 'A report needs a name.');
  const def = validateDefinition(db, { dataset, columns, filters, sort });
  return withTx(db, () => {
    if (db.prepare('select id from report_template where name = ?').get(clean_name)) {
      throw new HttpError(409, 'name_taken', `A report called “${clean_name}” already exists.`);
    }
    let folderId = null;
    if (folder) {
      const f = db.prepare('select id from report_folder where name = ?').get(clean(folder))
        ?? db.prepare('insert into report_folder (name) values (?) returning id').get(clean(folder));
      folderId = f.id;
    }
    const { lastInsertRowid } = db.prepare(`insert into report_template
      (name, folder_id, dataset, columns_json, filters_json, sort_json, layout_json, read_roles, write_roles, created_by)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(clean_name, folderId, def.dataset, JSON.stringify(def.columns), JSON.stringify(def.filters),
        JSON.stringify(def.sort), JSON.stringify(layout ?? {}), roleList(readRoles).join(','), roleList(writeRoles).join(','), actorId ?? null);
    const id = Number(lastInsertRowid);
    audit(db, { actorId, action: 'report.template.create', entity: 'report_template', entityId: id, detail: { name: clean_name, dataset: def.dataset } });
    return shape(templateRow(db, id));
  });
}

export function updateTemplate(db, { id, version, patch = {}, actorId = null }) {
  return withTx(db, () => {
    const before = templateRow(db, id);
    if (Number(version) !== before.version) {
      throw new HttpError(409, 'stale_version', `This report was changed by someone else (v${before.version}).`);
    }
    const def = validateDefinition(db, { dataset: patch.dataset ?? before.dataset, columns: patch.columns ?? json(before.columns_json, []), filters: patch.filters ?? json(before.filters_json, []), sort: patch.sort ?? json(before.sort_json, []) });
    const layout = patch.layout ?? json(before.layout_json, {});
    db.prepare(`update report_template set dataset = ?, columns_json = ?, filters_json = ?, sort_json = ?,
                layout_json = ?, read_roles = ?, write_roles = ?, version = version + 1,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?`)
      .run(def.dataset, JSON.stringify(def.columns), JSON.stringify(def.filters), JSON.stringify(def.sort),
        JSON.stringify(layout), patch.readRoles !== undefined ? roleList(patch.readRoles).join(',') : before.read_roles,
        patch.writeRoles !== undefined ? roleList(patch.writeRoles).join(',') : before.write_roles, Number(id));
    audit(db, { actorId, action: 'report.template.update', entity: 'report_template', entityId: Number(id), detail: { version: before.version + 1 } });
    return shape(templateRow(db, id));
  });
}

export function getTemplate(db, { id, role = null }) {
  const row = templateRow(db, id);
  if (role !== null && !canRead(row, role)) throw new HttpError(403, 'forbidden_role', 'This report is restricted.');
  return shape(row);
}

/**
 * Build and run the statement. Columns, filters, ordering and the row cap all come from the whitelist,
 * so the only interpolated text is an expression this file already contains.
 */
export function runReport(db, { id, params = {}, role = null, actorId = null, format = 'preview' }) {
  const row = templateRow(db, id);
  if (role !== null && !canRead(row, role)) throw new HttpError(403, 'forbidden_role', 'This report is restricted.');
  try { assertSqlIdentifier(row.dataset, Object.keys(DATASETS), 'report dataset'); }
  catch { throw new HttpError(400, 'unknown_dataset', 'This report names a dataset that no longer exists.'); }
  const dataset = DATASETS[row.dataset];
  if (!dataset) throw new HttpError(400, 'unknown_dataset', 'This report names a dataset that no longer exists.');

  const chosen = json(row.columns_json, []);
  const select = chosen.map((c) => {
    const col = dataset.columns[c.key];
    if (!col) throw new HttpError(400, 'unknown_column', `Dataset has no column ${c.key}`);
    return `${col.sql} as "${String(c.label || col.label).replace(/"/g, '""')}"`;
  });
  if (select.length === 0) throw new HttpError(400, 'columns_required', 'This report has no columns.');

  // An unknown parameter is a typo, not a filter that happens to match nothing: refusing it stops a user
  // believing they narrowed a report when the server ignored the key.
  for (const key of Object.keys(params ?? {})) {
    if (key === 'format') continue;
    if (!dataset.filters[key]) throw new HttpError(400, 'unknown_param', `Dataset has no parameter ${key}`);
  }

  const where = [];
  const binds = [];
  for (const f of json(row.filters_json, [])) {
    const def = dataset.filters[f.key];
    if (!def) throw new HttpError(400, 'unknown_filter', `Dataset has no filter ${f.key}`);
    const value = params[f.key] !== undefined ? params[f.key] : f.value;
    if (value === null || value === undefined || value === '') continue;
    if (def.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
      throw new HttpError(400, 'bad_date', `Dates are YYYY-MM-DD (got ${value}).`);
    }
    if (def.type === 'enum' && def.values && !def.values.includes(String(value))) {
      throw new HttpError(400, 'bad_enum', `${f.key} must be one of ${def.values.join(', ')}.`);
    }
    if (def.type === 'flag') { where.push(def.sql); continue; }
    where.push(def.sql);
    binds.push(String(value));
  }

  const order = json(row.sort_json, []).map((s) => {
    const expr = dataset.order[s.key];
    if (!expr) throw new HttpError(400, 'unknown_sort', `Dataset cannot sort by ${s.key}`);
    return `${expr} ${s.dir === 'desc' ? 'desc' : 'asc'}`;
  });
  const sql = `select ${select.join(', ')} from ${dataset.from}${where.length ? ' where ' + where.join(' and ') : ''}` +
    `${order.length ? ' order by ' + order.join(', ') : ''} limit ${MAX_ROWS}`;

  const rows = db.prepare(sql).all(...binds);
  const headers = chosen.map((c) => c.label || dataset.columns[c.key].label);

  const recorded = withTx(db, () => {
    const { lastInsertRowid } = db.prepare(`insert into report_run (template_id, params_json, row_count, format, actor_id)
      values (?, ?, ?, ?, ?)`).run(Number(id), JSON.stringify(params ?? {}), rows.length, format, actorId ?? null);
    audit(db, { actorId, action: 'report.run', entity: 'report_template', entityId: Number(id), detail: { rows: rows.length, format } });
    return Number(lastInsertRowid);
  });

  return { template: shape(templateRow(db, id)), headers, rows, rowCount: rows.length, runId: recorded, sqlSource: sql.length ? undefined : undefined };
}

export function csvFor({ headers, rows }) {
  const cell = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.map(cell).join(','), ...rows.map((r) => Object.values(r).map(cell).join(','))].join('\r\n');
}

export function listRuns(db, { id }) {
  templateRow(db, id);
  return db.prepare(`select r.id, r.row_count, r.format, r.params_json, r.created_at, u.display_name as actor
                     from report_run r left join app_user u on u.id = r.actor_id
                     where r.template_id = ? order by r.id desc limit 50`).all(Number(id))
    .map((r) => ({ id: r.id, rowCount: r.row_count, format: r.format, params: json(r.params_json, {}), at: r.created_at, actor: r.actor }));
}

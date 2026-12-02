import pathlib

idx = pathlib.Path('server/index.mjs')
s = idx.read_text(encoding='utf-8')

# --- import -------------------------------------------------------------------------------------
old_import = "import { createThread, getThread, listThreads, postMessage, markRead, closeThread, unreadTotal } from './comms.mjs';"
assert old_import in s, 'comms import anchor missing'
new_import = old_import + """
import { DATASETS, listDatasets, listTemplates, listFolders, createFolder, createTemplate, updateTemplate,
  getTemplate, runReport, csvFor, listRuns } from './reports.mjs';"""
s = s.replace(old_import, new_import, 1)

# --- routes, inserted after the unread route ----------------------------------------------------
anchor = """      if (pathname === '/api/threads/unread' && method === 'GET') {
        const actor = requirePermission(db, req, 'comms.read');
        return send(res, 200, { unread: unreadTotal(db, { userId: actor.id }) });
      }
"""
assert anchor in s, 'unread route anchor missing'

routes = anchor + """
      // ---- reports: datasets, templates, rendering, export -------------------------------------
      if (pathname === '/api/reports/datasets' && method === 'GET') {
        requirePermission(db, req, 'report.read');
        return send(res, 200, listDatasets());
      }

      if (pathname === '/api/reports/folders' && method === 'GET') {
        requirePermission(db, req, 'report.read');
        return send(res, 200, listFolders(db));
      }

      if (pathname === '/api/reports/folders' && method === 'POST') {
        const actor = requirePermission(db, req, 'report.manage');
        actorId = actor.id;
        const body = await readBody(req, 8 * 1024);
        return send(res, 201, createFolder(db, { name: body.name, actorId: actor.id }));
      }

      if (pathname === '/api/reports/templates' && method === 'GET') {
        const actor = requirePermission(db, req, 'report.read');
        return send(res, 200, listTemplates(db, { role: actor.role }));
      }

      if (pathname === '/api/reports/templates' && method === 'POST') {
        const actor = requirePermission(db, req, 'report.manage');
        actorId = actor.id;
        const body = await readBody(req, 64 * 1024);
        return send(res, 201, createTemplate(db, {
          name: body.name, dataset: body.dataset, columns: body.columns, filters: body.filters ?? [],
          sort: body.sort ?? [], layout: body.layout ?? {}, readRoles: body.readRoles ?? '',
          writeRoles: body.writeRoles ?? '', folder: body.folder ?? null, actorId: actor.id,
        }));
      }

      if (pathname.match(/^\\/api\\/reports\\/templates\\/(\\d+)$/) && method === 'GET') {
        const m = pathname.match(/^\\/api\\/reports\\/templates\\/(\\d+)$/);
        const actor = requirePermission(db, req, 'report.read');
        return send(res, 200, getTemplate(db, { id: Number(m[1]), role: actor.role }));
      }

      if (pathname.match(/^\\/api\\/reports\\/templates\\/(\\d+)$/) && method === 'PATCH') {
        const m = pathname.match(/^\\/api\\/reports\\/templates\\/(\\d+)$/);
        const actor = requirePermission(db, req, 'report.manage');
        actorId = actor.id;
        const body = await readBody(req, 64 * 1024);
        return send(res, 200, updateTemplate(db, { id: Number(m[1]), version: body.version, patch: body, actorId: actor.id }));
      }

      if (pathname.match(/^\\/api\\/reports\\/templates\\/(\\d+)\\/run$/) && method === 'POST') {
        const m = pathname.match(/^\\/api\\/reports\\/templates\\/(\\d+)\\/run$/);
        const actor = requirePermission(db, req, 'report.read');
        actorId = actor.id;
        const body = await readBody(req, 16 * 1024);
        return send(res, 200, runReport(db, {
          id: Number(m[1]), params: body.params ?? {}, role: actor.role, actorId: actor.id,
          format: body.format === 'print' ? 'print' : 'preview',
        }));
      }

      if (pathname.match(/^\\/api\\/reports\\/templates\\/(\\d+)\\/export\\.csv$/) && method === 'GET') {
        const m = pathname.match(/^\\/api\\/reports\\/templates\\/(\\d+)\\/export\\.csv$/);
        const actor = requirePermission(db, req, 'report.read');
        actorId = actor.id;
        const params = {};
        for (const [k, v] of url.searchParams.entries()) params[k] = v;
        const out = runReport(db, { id: Number(m[1]), params, role: actor.role, actorId: actor.id, format: 'csv' });
        const csv = csvFor(out);
        res.writeHead(200, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="${out.template.name.replace(/[^\\w.-]+/g, '_')}.csv"`,
          'cache-control': 'no-store',
        });
        return res.end(csv + String.fromCharCode(13) + String.fromCharCode(10));
      }

      if (pathname.match(/^\\/api\\/reports\\/templates\\/(\\d+)\\/runs$/) && method === 'GET') {
        const m = pathname.match(/^\\/api\\/reports\\/templates\\/(\\d+)\\/runs$/);
        requirePermission(db, req, 'report.read');
        return send(res, 200, listRuns(db, { id: Number(m[1]) }));
      }
"""
s = s.replace(anchor, routes, 1)
idx.write_text(s, encoding='utf-8')
print('report routes wired')

# --- permissions: report.manage for the two roles that already read reports ----------------------
auth = pathlib.Path('server/auth.mjs')
a = auth.read_text(encoding='utf-8')
before = a.count("'report.read'")
a = a.replace("'shift.read', 'report.read',", "'shift.read', 'report.read', 'report.manage',")
a = a.replace("'report.read', 'tariff.manage'", "'report.read', 'report.manage', 'tariff.manage'")
auth.write_text(a, encoding='utf-8')
print('report.manage granted to', a.count("'report.manage'"), 'roles (was', before, 'report.read holders)')

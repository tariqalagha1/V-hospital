import pathlib, re

# ---- 1. scheduling: per-facility zone, configurable from env or data/facility.json -------------
p = pathlib.Path('server/scheduling.mjs'); s = p.read_text(encoding='utf-8')

old = "const hospitalTz = () => process.env.VH_TZ || DEFAULT_HOSPITAL_TZ;\nconst DEFAULT_HOSPITAL_TZ = 'Asia/Riyadh';"
assert old in s, 'tz anchor missing'
new = """const DEFAULT_HOSPITAL_TZ = 'Asia/Riyadh';

/**
 * The facility's own zone. Precedence: VH_TZ (deployment override), then data/facility.json written by
 * whoever commissioned the installation, then the default. A hospital is not in UTC unless it says so.
 */
let facilityCache = null;
const facilityFile = () => new URL('../data/facility.json', import.meta.url);
function readFacilityFile() {
  if (facilityCache !== null) return facilityCache;
  try {
    facilityCache = JSON.parse(readFileSync(facilityFile(), 'utf8'));
  } catch { facilityCache = {}; }
  return facilityCache;
}
export const hospitalTimezone = () => process.env.VH_TZ || readFacilityFile().timezone || DEFAULT_HOSPITAL_TZ;
export const facilityProfile = () => ({ timezone: hospitalTimezone(), name: readFacilityFile().name ?? 'Hospital Manager' });
const hospitalTz = () => hospitalTimezone();"""
s = s.replace(old, new, 1)

if 'readFileSync' not in s.split('\n')[0:40].__str__():
    s = "import { readFileSync } from 'node:fs';\n" + s
p.write_text(s, encoding='utf-8')
print('scheduling: per-facility timezone')

# ---- 2. route: expose the facility profile so the interface can render local times --------------
i = pathlib.Path('server/index.mjs'); t = i.read_text(encoding='utf-8')
if '/api/facility' not in t:
    anchor = "      if (pathname === '/api/health' && method === 'GET') {"
    assert anchor in t
    t = t.replace(anchor, """      if (pathname === '/api/facility' && method === 'GET') {
        const session = requireSession(db, req);
        return send(res, 200, facilityProfile());
      }

""" + anchor, 1)
    # import the profile helper alongside the other scheduling imports
    t = t.replace("from './scheduling.mjs';", "from './scheduling.mjs';", 1)
    m = re.search(r"import \{([^}]*)\} from './scheduling\.mjs';", t)
    assert m, 'scheduling import missing'
    names = [n.strip() for n in m.group(1).split(',') if n.strip()]
    if 'facilityProfile' not in names:
        names.insert(0, 'facilityProfile')
        t = t[:m.start()] + "import { " + ', '.join(names) + " } from './scheduling.mjs';" + t[m.end():]
    i.write_text(t, encoding='utf-8')
    print('route /api/facility added')
else:
    print('/api/facility already present')

# ---- 3. interface: render times in the facility zone, not as a UTC slice ------------------------
d = pathlib.Path('web/departments.js'); w = d.read_text(encoding='utf-8')
old_hdr = "async function appointments() {\n  const today = new Date().toISOString().slice(0, 10);"
assert old_hdr in w, 'appointments header anchor missing'
w = w.replace(old_hdr, """async function appointments() {
  const facility = await getJSON('/api/facility').catch(() => ({ timezone: undefined }));
  // times are stored in UTC; they must be shown on the hospital's clock, not sliced out of the ISO string
  const clock = (iso) => (iso ? new Intl.DateTimeFormat('en-GB', {
    timeZone: facility.timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)) : '');
  const dayOf = (iso) => (iso ? new Intl.DateTimeFormat('en-CA', {
    timeZone: facility.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso)) : '');
  const today = dayOf(new Date().toISOString());""", 1)

w = w.replace("msg.textContent = 'Cancelled ' + (a.mrn ?? '') + ' — ' + String(a.starts_at ?? '').slice(11, 16);",
              "msg.textContent = 'Cancelled ' + (a.mrn ?? '') + ' — ' + clock(a.starts_at);", 1)
w = w.replace("rows.map((a) => [String(a.starts_at ?? '').slice(11, 16), (a.full_name ?? '') + ' · ' + (a.mrn ?? ''),",
              "rows.map((a) => [clock(a.starts_at), (a.full_name ?? '') + ' · ' + (a.mrn ?? ''),", 1)
w = w.replace("msg.textContent = 'Booked ' + (appt.starts_at ?? '') + ' for ' + chosen.mrn;",
              "msg.textContent = 'Booked ' + clock(appt.starts_at) + ' on ' + dayOf(appt.starts_at) + ' for ' + chosen.mrn;", 1)
d.write_text(w, encoding='utf-8')
print('appointments now render facility-local times')

# ---- 4. a facility profile for this installation ------------------------------------------------
f = pathlib.Path('data/facility.json')
if not f.exists():
    f.write_text('{\n  "name": "Al Noor General Hospital",\n  "timezone": "Asia/Riyadh"\n}\n', encoding='utf-8')
    print('data/facility.json written')

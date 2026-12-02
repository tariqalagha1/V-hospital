import pathlib, re

# register the new suites in the runner and package.json
r = pathlib.Path('scripts/run-tests.mjs'); t = r.read_text(encoding='utf-8')
if 'scheduling-zone' not in t:
    m = re.search(r"(\['harness-verdict', 'harness-verdict-test\.mjs'\],)", t)
    assert m, 'runner anchor missing'
    t = t[:m.end()] + "\n  ['scheduling-zone', 'scheduling-zone-test.mjs']," + t[m.end():]
    r.write_text(t, encoding='utf-8')
    print('zone suite registered')
pk = pathlib.Path('package.json'); j = pk.read_text(encoding='utf-8')
if 'test:scheduling-zone' not in j:
    j = j.replace('"test:harness-verdict": "node test/harness-verdict-test.mjs"',
                  '"test:harness-verdict": "node test/harness-verdict-test.mjs",\n    "test:scheduling-zone": "node test/scheduling-zone-test.mjs"', 1)
    pk.write_text(j, encoding='utf-8')

# correlate the appointments scenario by the appointment id the server assigned
v = pathlib.Path('desktop/verify.cjs'); lines = v.read_text(encoding='utf-8').split('\n')
start = next(i for i, l in enumerate(lines) if "name: 'book'" in l and 'stage' not in l)
end = next(i for i, l in enumerate(lines) if "name: 'day-list-state'" in l)

new = r'''    { name: 'book', require: true, script: '(async () => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent==="Book appointment"); if(!b) return "no-book-button"; b.click(); await new Promise(r=>setTimeout(r,3500)); const list=await fetch("/api/appointments?day="+window.__appt.day).then(r=>r.json()).catch(()=>[]); const rows=Array.isArray(list)?list:[]; const mine=rows.filter(a=>a.status==="booked").pop(); if(mine) window.__appt.id=mine.id, window.__appt.at=mine.starts_at; return (document.getElementById("appt-msg").textContent||"no-status")+" id="+(window.__appt.id||"none"); })()', waitMs: 300 },
    { name: 'overlap-refused', require: true, script: '(async () => { const q=document.getElementById("appt-q"); q.value="MRN"; q.dispatchEvent(new Event("input",{bubbles:true})); await new Promise(r=>setTimeout(r,2500)); const hit=document.querySelector("#appt-hits button"); if(hit) hit.click(); await new Promise(r=>setTimeout(r,500)); const b=[...document.querySelectorAll("button")].find(x=>x.textContent==="Book appointment"); b.click(); await new Promise(r=>setTimeout(r,3000)); const t=document.getElementById("appt-msg").textContent||""; const list=await fetch("/api/appointments?day="+window.__appt.day).then(r=>r.json()).catch(()=>[]); const same=(Array.isArray(list)?list:[]).filter(a=>a.status==="booked"&&String(a.starts_at)===String(window.__appt.at)).length; if(!/already taken|slot_conflict|slot_taken/i.test(t)) return "FAIL expected a slot conflict, got: "+t; return same===1 ? ("PASS "+t+" (still one booking at that instant)") : ("FAIL duplicate booking present: "+same); })()', waitMs: 300 },
    { name: 'reschedule', require: true, script: '(async () => { const start=document.getElementById("appt-start"); start.value=window.__appt.day+"T11:00"; const list=await fetch("/api/appointments?day="+window.__appt.day).then(r=>r.json()).catch(()=>[]); const idx=(Array.isArray(list)?list:[]).findIndex(a=>String(a.id)===String(window.__appt.id)); if(idx<0) return "appointment not on day list"; const rows=[...document.querySelectorAll("#appt-list tbody tr")]; const row=rows[idx]; if(!row) return "no-row"; const btn=[...row.querySelectorAll("button")].find(b=>b.textContent==="Reschedule"); if(!btn) return "no-reschedule-button"; btn.click(); await new Promise(r=>setTimeout(r,3500)); const after=await fetch("/api/appointments?day="+window.__appt.day).then(r=>r.json()).catch(()=>[]); const moved=(Array.isArray(after)?after:[]).find(a=>String(a.id)===String(window.__appt.id)); const local=new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Riyadh",hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date(moved.starts_at)); return local==="11:00" ? ("PASS moved to "+local+" local") : ("FAIL rescheduled to "+local+" local"); })()', waitMs: 300 },
    { name: 'cancel', require: true, script: '(async () => { const list=await fetch("/api/appointments?day="+window.__appt.day).then(r=>r.json()).catch(()=>[]); const idx=(Array.isArray(list)?list:[]).findIndex(a=>String(a.id)===String(window.__appt.id)); if(idx<0) return "appointment not on day list"; const rows=[...document.querySelectorAll("#appt-list tbody tr")]; const row=rows[idx]; if(!row) return "no-row"; const btn=[...row.querySelectorAll("button")].find(b=>b.textContent==="Cancel"); if(!btn) return "no-cancel-button"; btn.click(); await new Promise(r=>setTimeout(r,3500)); const after=await fetch("/api/appointments?day="+window.__appt.day).then(r=>r.json()).catch(()=>[]); const mine=(Array.isArray(after)?after:[]).find(a=>String(a.id)===String(window.__appt.id)); return mine && mine.status==="cancelled" ? ("PASS cancelled id="+mine.id+" at "+String(mine.starts_at)) : ("FAIL status="+(mine?mine.status:"missing")); })()', waitMs: 300 },
'''
lines[start:end] = new.rstrip('\n').split('\n')
v.write_text('\n'.join(lines), encoding='utf-8')
print('appointments scenario now correlates on the appointment id')

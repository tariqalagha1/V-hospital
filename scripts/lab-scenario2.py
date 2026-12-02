import pathlib, re

v = pathlib.Path('desktop/verify.cjs')
lines = v.read_text(encoding='utf-8').split('\n')

def replace_step(name, new_line):
    i = next(k for k, l in enumerate(lines) if "name: '" + name + "'" in l and 'laboratory' not in l or False)
    return i

start = next(i for i, l in enumerate(lines) if "name: 'stage-order'" in l)
lines[start] = r'''    { name: 'stage-order', require: true, script: '(async () => { const csrf=()=>decodeURIComponent((document.cookie.match(/(?:^|; )vh_csrf=([^;]*)/)||[])[1]||""); const h=()=>({"content-type":"application/json","x-csrf-token":csrf()}); const pj=await fetch("/api/patients?limit=1").then(r=>r.json()); const pid=(Array.isArray(pj)?pj[0]:(pj.patients||[])[0])?.id; const enc=await fetch("/api/encounters",{method:"POST",headers:h(),body:JSON.stringify({patientId:pid,kind:"outpatient"})}).then(r=>r.json()); if(!enc.id) return "no-encounter:"+JSON.stringify(enc).slice(0,90); const ord=await fetch("/api/encounters/"+enc.id+"/orders",{method:"POST",headers:h(),body:JSON.stringify({code:"CBC",label:"Full blood count",kind:"lab",priority:"routine"})}); const body=await ord.json().catch(()=>({})); window.__lab={encounterId:enc.id, orderId:body.id||body.order?.id}; return ord.status+" order="+(window.__lab.orderId||JSON.stringify(body).slice(0,90)); })()', waitMs: 300 },'''

i = next(i for i, l in enumerate(lines) if "name: 'collect-specimen'" in l)
lines[i] = r'''    { name: 'collect-specimen', require: true, script: '(async () => { const list=await fetch("/api/lab/worklist?kind=lab").then(r=>r.json()).catch(()=>[]); const idx=(Array.isArray(list)?list:[]).findIndex(o=>String(o.id)===String(window.__lab.orderId)); if(idx<0) return "order-not-on-worklist"; const rows=[...document.querySelectorAll("#wl-list tbody tr")]; if(rows.length<idx+1) return "no-row"; const btn=[...rows[idx].querySelectorAll("button")].find(x=>x.textContent==="Collect"); if(!btn) return "no-collect-button:"+rows[idx].textContent.slice(0,60); btn.click(); await new Promise(r=>setTimeout(r,3000)); return document.getElementById("wl-msg")?.textContent || "no-status"; })()', waitMs: 300 },'''

j = next(i for i, l in enumerate(lines) if "name: 'enter-result'" in l)
lines[j] = r'''    { name: 'enter-result', require: true, script: '(async () => { const list=await fetch("/api/lab/worklist?kind=lab").then(r=>r.json()).catch(()=>[]); const idx=(Array.isArray(list)?list:[]).findIndex(o=>String(o.id)===String(window.__lab.orderId)); if(idx<0) return "order-not-on-worklist"; const rows=[...document.querySelectorAll("#wl-list tbody tr")]; const row=rows[idx]; if(!row) return "no-row"; const input=row.querySelector("input[type=text]"); const btn=[...row.querySelectorAll("button")].find(x=>x.textContent==="Save"); if(!input||!btn) return "no-result-controls:"+row.textContent.slice(0,60); input.value="12.4"; btn.click(); await new Promise(r=>setTimeout(r,3500)); return document.getElementById("wl-msg")?.textContent || "no-status"; })()', waitMs: 300 },'''

k = next(i for i, l in enumerate(lines) if "name: 'database-state'" in l)
lines[k] = r'''    { name: 'database-state', require: true, script: '(async () => { const rows=await fetch("/api/lab/worklist?kind=lab").then(r=>r.json()).catch(()=>[]); const row=(Array.isArray(rows)?rows:[]).find(r=>String(r.id)===String(window.__lab.orderId))||null; if(!row) return "FAIL order missing"; const ok=row.results>=1; return (ok?"PASS":"FAIL")+" order="+row.id+" status="+row.status+" results="+row.results+" flag="+(row.last_flag||"none")+" accession="+(row.accession||"none"); })()', waitMs: 300 },'''

v.write_text('\n'.join(lines), encoding='utf-8')
print('laboratory steps now act on the order created in this run')

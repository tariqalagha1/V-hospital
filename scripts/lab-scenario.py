import pathlib

v = pathlib.Path('desktop/verify.cjs')
src = v.read_text(encoding='utf-8')
if '  laboratory: [' in src:
    print('laboratory scenario already present')
    raise SystemExit(0)

scen = r'''  // GUI-02 — a laboratory order is staged, then collected and resulted through the worklist controls
  laboratory: [
    { name: 'sign-in', script: '(() => { const b=[...document.querySelectorAll(".dev-login")].find(x=>x.textContent.includes("Doctor")); if(!b) return "no-login"; b.click(); return "doctor"; })()', waitMs: 6000 },
    { name: 'stage-order', require: true, script: '(async () => { const csrf=()=>decodeURIComponent((document.cookie.match(/(?:^|; )vh_csrf=([^;]*)/)||[])[1]||""); const h=()=>({"content-type":"application/json","x-csrf-token":csrf()}); const pj=await fetch("/api/patients?limit=1").then(r=>r.json()); const pid=(Array.isArray(pj)?pj[0]:(pj.patients||[])[0])?.id; const enc=await fetch("/api/encounters",{method:"POST",headers:h(),body:JSON.stringify({patientId:pid,kind:"outpatient"})}).then(r=>r.json()); if(!enc.id) return "no-encounter:"+JSON.stringify(enc).slice(0,90); const ord=await fetch("/api/encounters/"+enc.id+"/orders",{method:"POST",headers:h(),body:JSON.stringify({code:"CBC",kind:"lab",priority:"routine"})}); const body=await ord.json().catch(()=>({})); window.__lab={encounterId:enc.id, orderId:body.id||body.order?.id}; return ord.status+" order="+(window.__lab.orderId||JSON.stringify(body).slice(0,90)); })()', waitMs: 300 },
    { name: 'open-laboratory', require: true, script: '(async () => { const b=document.querySelector(".dept[data-dept=laboratory]"); if(!b) return "no-rail"; for(let i=0;i<3;i++){ b.click(); await new Promise(r=>setTimeout(r,2500)); if(document.getElementById("wl-list")) return "laboratory"; } return "no-panel"; })()', waitMs: 300 },
    { name: 'collect-specimen', require: true, script: '(async () => { const rows=[...document.querySelectorAll("#wl-list tbody tr")]; if(!rows.length) return "no-worklist"; const btn=[...rows[0].querySelectorAll("button")].find(x=>x.textContent==="Collect"); if(!btn) return "no-collect-button:"+rows[0].textContent.slice(0,50); btn.click(); await new Promise(r=>setTimeout(r,3000)); return document.getElementById("wl-msg")?.textContent || "no-status"; })()', waitMs: 300 },
    { name: 'enter-result', require: true, script: '(async () => { const rows=[...document.querySelectorAll("#wl-list tbody tr")]; if(!rows.length) return "no-worklist"; const row=rows.find(r=>[...r.querySelectorAll("button")].some(b=>b.textContent==="Save")); if(!row) return "no-save-button"; const input=row.querySelector("input[type=text]"); const btn=[...row.querySelectorAll("button")].find(x=>x.textContent==="Save"); input.value="12.4"; btn.click(); await new Promise(r=>setTimeout(r,3500)); return document.getElementById("wl-msg")?.textContent || "no-status"; })()', waitMs: 300 },
    { name: 'database-state', require: true, script: '(async () => { const rows=await fetch("/api/lab/worklist?kind=lab").then(r=>r.json()).catch(()=>[]); const row=(Array.isArray(rows)?rows:[]).find(r=>String(r.id)===String(window.__lab.orderId))||null; return row ? ("PASS order="+row.id+" status="+row.status+" results="+row.results+" flag="+(row.last_flag||"none")+" accession="+(row.accession||"none")) : ("order not on worklist; rows="+(rows.length||0)); })()', waitMs: 300 },
  ],
'''
src = src.replace("  // the full payables cycle driven through the graphical interface", scen + "  // the full payables cycle driven through the graphical interface", 1)
v.write_text(src, encoding='utf-8')
print('laboratory scenario added')

import pathlib, re

v = pathlib.Path('desktop/verify.cjs')
lines = v.read_text(encoding='utf-8').split('\n')
start = next(i for i, l in enumerate(lines) if l.strip().startswith('// GUI-01'))
end = next(i for i, l in enumerate(lines) if l.strip().startswith('// the full payables cycle'))

new = r'''  // GUI-01 — admission, transfer and discharge driven through the wards workspace
  wards: [
    { name: 'sign-in', script: '(() => { const b=[...document.querySelectorAll(".dev-login")].find(x=>x.textContent.includes("Nurse")); if(!b) return "no-login"; b.click(); return "nurse"; })()', waitMs: 6000 },
    { name: 'open-wards', require: true, script: '(async () => { const b=document.querySelector(".dept[data-dept=wards]"); if(!b) return "no-rail"; for(let i=0;i<3;i++){ b.click(); await new Promise(r=>setTimeout(r,2500)); if(document.getElementById("ward-board") && document.querySelector(".slot")) return "wards"; } return "no-panel"; })()', waitMs: 300 },
    { name: 'find-patient', require: true, script: '(async () => { const q=document.getElementById("ward-q"); if(!q) return "no-search"; q.value="MRN"; q.dispatchEvent(new Event("input",{bubbles:true})); await new Promise(r=>setTimeout(r,2500)); const hits=document.querySelectorAll("#ward-hits button"); return hits.length ? ("hits="+hits.length) : "no-hits"; })()', waitMs: 300 },
    { name: 'admit', require: true, script: '(async () => { const hit=document.querySelector("#ward-hits button"); if(!hit) return "no-hit"; hit.click(); await new Promise(r=>setTimeout(r,600)); const free=[...document.querySelectorAll(".slot.free")]; if(!free.length) return "no-free-bed"; const admit=[...free[0].querySelectorAll("button")].find(x=>x.textContent==="Admit"); if(!admit) return "no-admit-button"; admit.click(); await new Promise(r=>setTimeout(r,3500)); return document.getElementById("ward-msg")?.textContent || "no-status"; })()', waitMs: 300 },
    { name: 'transfer', require: true, script: '(async () => { const taken=[...document.querySelectorAll(".slot.taken")]; if(!taken.length) return "no-occupied-bed"; const t=[...taken[0].querySelectorAll("button")].find(x=>x.textContent==="Transfer"); if(!t) return "no-transfer-button"; t.click(); await new Promise(r=>setTimeout(r,500)); const free=[...document.querySelectorAll(".slot.free")]; if(!free.length) return "no-target-bed"; const move=[...free[0].querySelectorAll("button")].find(x=>x.textContent==="Move here"); if(!move) return "no-move-button"; move.click(); await new Promise(r=>setTimeout(r,3500)); return document.getElementById("ward-msg")?.textContent || "no-status"; })()', waitMs: 300 },
    { name: 'discharge', require: true, script: '(async () => { const taken=[...document.querySelectorAll(".slot.taken")]; if(!taken.length) return "no-occupied-bed"; const d=[...taken[0].querySelectorAll("button")].find(x=>x.textContent==="Discharge"); if(!d) return "no-discharge-button"; d.click(); await new Promise(r=>setTimeout(r,3500)); return document.getElementById("ward-msg")?.textContent || "no-status"; })()', waitMs: 300 },
    { name: 'board-state', require: true, script: '(async () => { const list=await fetch("/api/wards").then(r=>r.json()).catch(()=>[]); const beds=list.flatMap(w=>w.beds||[]); const occupied=beds.filter(b=>b.admission_id).length; const adm=await fetch("/api/admissions").then(r=>r.json()).catch(()=>[]); const admList=Array.isArray(adm)?adm:(adm.admissions||[]); return "wards="+list.length+" beds="+beds.length+" occupied="+occupied+" free="+(beds.length-occupied)+" admissions="+admList.length; })()', waitMs: 300 },
  ],
'''
lines[start:end] = new.rstrip('\n').split('\n') + ['']
v.write_text('\n'.join(lines), encoding='utf-8')
print('wards scenario rewritten against the real ward board selectors')

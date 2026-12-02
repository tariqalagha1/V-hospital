import pathlib, re

# --- 1. B08 may not be marked verified while the original HM7 backlog is still open ----------------
g = pathlib.Path('scripts/acceptance-gate.mjs')
s = g.read_text(encoding='utf-8')
if 'original-requirements.json' not in s:
    anchor = "const open = reqs.filter((r) => r.status === 'open' || r.status === 'in_progress');"
    addition = '''// B08 is "remaining original functionality": it cannot be verified while the derived HM7 backlog is open
const originalPath = path.join(root, 'docs/original-requirements.json');
const originalQueue = existsSync(originalPath) ? readJson(originalPath) : null;
const originalOpen = (originalQueue?.requirements ?? []).filter((r) => r.status === 'open' || r.status === 'in_progress');

'''
    s = s.replace(anchor, addition + anchor, 1)
    s = s.replace("const failing = [];\nfor (const r of [...verified, ...waived]) {",
"""const failing = [];
for (const r of [...verified, ...waived]) {
  if (r.id === 'B08' && originalOpen.length) {
    failing.push({ id: 'B08', status: r.status,
      problems: [`${originalOpen.length} original HM7 requirements are still open in docs/original-requirements.json`] });
    continue;
  }""", 1)
    g.write_text(s, encoding='utf-8')
    print('gate: B08 now depends on the original backlog')

# --- 2. a graphical wards scenario: admit, transfer and discharge through the interface ------------
v = pathlib.Path('desktop/verify.cjs')
src = v.read_text(encoding='utf-8')
if "  wards: [" not in src:
    scen = r'''  // GUI-01 — admission, transfer and discharge driven through the wards workspace
  wards: [
    { name: 'sign-in', script: '(() => { const b=[...document.querySelectorAll(".dev-login")].find(x=>x.textContent.includes("Nurse")); if(!b) return "no-login"; b.click(); return "nurse"; })()', waitMs: 6000 },
    { name: 'open-wards', require: true, script: '(async () => { const b=document.querySelector(".dept[data-dept=wards]"); if(!b) return "no-rail"; for(let i=0;i<3;i++){ b.click(); await new Promise(r=>setTimeout(r,2500)); if(document.getElementById("ward-beds")||document.querySelector("#chart table")) return "wards"; } return "no-panel"; })()', waitMs: 300 },
    { name: 'admit', require: true, script: '(async () => { const btn=[...document.querySelectorAll("#chart button")].find(x=>/Admit/i.test(x.textContent)); if(!btn) return "no-admit-button"; btn.click(); await new Promise(r=>setTimeout(r,3500)); const msg=[...document.querySelectorAll("#chart p,.hint")].map(x=>x.textContent).find(t=>/admit|bed|occupied|refus/i.test(t)); return msg || "no-status"; })()', waitMs: 300 },
    { name: 'transfer', require: true, script: '(async () => { const btn=[...document.querySelectorAll("#chart button")].find(x=>/Transfer/i.test(x.textContent)); if(!btn) return "no-transfer-button"; btn.click(); await new Promise(r=>setTimeout(r,3000)); const msg=[...document.querySelectorAll("#chart p,.hint")].map(x=>x.textContent).find(t=>/transfer|bed|refus/i.test(t)); return msg || "no-status"; })()', waitMs: 300 },
    { name: 'discharge', require: true, script: '(async () => { const btn=[...document.querySelectorAll("#chart button")].find(x=>/Discharge/i.test(x.textContent)); if(!btn) return "no-discharge-button"; btn.click(); await new Promise(r=>setTimeout(r,3000)); const msg=[...document.querySelectorAll("#chart p,.hint")].map(x=>x.textContent).find(t=>/discharg|free|refus/i.test(t)); return msg || "no-status"; })()', waitMs: 300 },
    { name: 'database-state', require: true, script: '(async () => { const beds=await fetch("/api/beds").then(r=>r.json()).catch(()=>null); const adm=await fetch("/api/admissions").then(r=>r.json()).catch(()=>null); const bedList=Array.isArray(beds)?beds:(beds?.beds||[]); const admList=Array.isArray(adm)?adm:(adm?.admissions||[]); const free=bedList.filter(b=>!b.occupied&&!b.admission_id).length; return "beds="+bedList.length+" free="+free+" admissions="+admList.length; })()', waitMs: 300 },
  ],
'''
    src = src.replace("  // the full payables cycle driven through the graphical interface", scen + "  // the full payables cycle driven through the graphical interface", 1)
    v.write_text(src, encoding='utf-8')
    print('wards scenario added')

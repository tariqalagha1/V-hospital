import pathlib

# --- UI: a refund needs a reason, the service refuses without one --------------------------------
d = pathlib.Path('web/departments.js'); s = d.read_text(encoding='utf-8')
old = """        const asked = window.prompt('Refund amount in cents (max ' + last.amount_cents + ')', String(last.amount_cents));
        if (asked === null) return;
        ev.target.disabled = true;
        try {
          await postJSON('/api/payments/' + last.id + '/refund', { amountCents: Number(asked), method: 'cash' });"""
assert old in s, 'refund anchor missing'
new = """        const asked = window.prompt('Refund amount in cents (max ' + last.amount_cents + ')', String(last.amount_cents));
        if (asked === null) return;
        // the service refuses an unexplained reversal, and it is right to: money leaving needs a reason
        const reason = window.prompt('Reason for the refund');
        if (!reason) { payStatus.textContent = 'A refund needs a reason.'; return; }
        ev.target.disabled = true;
        try {
          await postJSON('/api/payments/' + last.id + '/refund', { amountCents: Number(asked), method: 'cash', reason });"""
d.write_text(s.replace(old, new, 1), encoding='utf-8')
print('refund now collects a reason')

# --- scenario: prompts in order, one click per action, idempotency on a fresh invoice ------------
v = pathlib.Path('desktop/verify.cjs'); lines = v.read_text(encoding='utf-8').split('\n')
start = next(i for i, l in enumerate(lines) if "name: 'refund-against-payment'" in l)
end = next(i for i, l in enumerate(lines) if "name: 'ledger-and-audit'" in l)

new_steps = r'''    { name: 'refund-against-payment', require: true, script: '(async () => { const b=document.querySelector(".dept[data-dept=billing]"); b.click(); await new Promise(r=>setTimeout(r,2500)); const rows=[...document.querySelectorAll("#bill-invoices tbody tr")]; const row=rows.find(r=>r.cells[0].textContent.trim()===String(window.__bill.id)); if(!row) return "invoice not in list"; let i=0; window.prompt=()=>["2000","patient declined the dressing"][i++]; const ref=[...row.querySelectorAll("button")].find(x=>x.textContent==="Refund"); if(!ref) return "no-refund-button"; ref.click(); await new Promise(r=>setTimeout(r,3500)); const st=document.getElementById("pay-msg").textContent||""; const det=await fetch("/api/invoices/"+window.__bill.id).then(r=>r.json()).catch(()=>({})); const refunds=(det.payments||[]).filter(p=>p.kind==="refund"||p.kind==="reversal"); const sum=refunds.reduce((s,p)=>s+p.amount_cents,0); return (sum===2000?("PASS refunded "+sum+" with reason"):("FAIL refunds="+sum+" "+st)); })()', waitMs: 300 },
    { name: 'credit-note', require: true, script: '(async () => { const b=document.querySelector(".dept[data-dept=billing]"); b.click(); await new Promise(r=>setTimeout(r,2500)); const rows=[...document.querySelectorAll("#bill-invoices tbody tr")]; const row=rows.find(r=>r.cells[0].textContent.trim()===String(window.__bill.id)); if(!row) return "invoice not in list"; let i=0; window.prompt=()=>["1000","goodwill gesture"][i++]; const cn=[...row.querySelectorAll("button")].find(x=>x.textContent==="Credit note"); if(!cn) return "no-credit-button"; cn.click(); await new Promise(r=>setTimeout(r,3500)); const st=document.getElementById("pay-msg").textContent||""; const det=await fetch("/api/invoices/"+window.__bill.id).then(r=>r.json()).catch(()=>({})); const notes=det.creditNotes||[]; const sum=notes.reduce((s,c)=>s+c.amount_cents,0); return (sum===1000 && notes[0] && /goodwill/.test(notes[0].reason||"") ? ("PASS credit note "+sum+" reason="+notes[0].reason) : ("FAIL creditnotes="+JSON.stringify(notes).slice(0,140)+" "+st)); })()', waitMs: 300 },
    { name: 'idempotency-and-conflict', require: true, script: '(async () => { const csrf=()=>decodeURIComponent((document.cookie.match(/(?:^|; )vh_csrf=([^;]*)/)||[])[1]||""); const h={"content-type":"application/json","x-csrf-token":csrf()}; const pj=await fetch("/api/patients?limit=1").then(r=>r.json()); const pid=(Array.isArray(pj)?pj[0]:(pj.patients||[])[0])?.id; const inv=await fetch("/api/invoices",{method:"POST",headers:h,body:JSON.stringify({patientId:pid,lines:[{kind:"service",description:"Idempotency probe",qty:1,unitCents:500}]})}).then(r=>r.json()).catch(()=>({})); const id=inv.id||inv.invoice?.id; if(!id) return "could not stage a probe invoice"; const key="gui05-"+id; const post=(amt)=>fetch("/api/invoices/"+id+"/payments",{method:"POST",headers:h,body:JSON.stringify({amountCents:amt,method:"cash",idempotencyKey:key})}); const a=await post(200); const aj=await a.json().catch(()=>({})); const b2=await post(200); const bj=await b2.json().catch(()=>({})); const c=await post(400); const cj=await c.json().catch(()=>({})); const replay=aj.id && bj.id && String(aj.id)===String(bj.id); const conflict=c.status===409 && cj.error==="idempotency_conflict"; const det=await fetch("/api/invoices/"+id).then(r=>r.json()).catch(()=>({})); const pays=(det.payments||[]).length; return (replay&&conflict&&pays===1)?("PASS replay id="+aj.id+" payments="+pays+" conflict="+c.status+" "+cj.error):("FAIL replay="+replay+" payments="+pays+" conflict="+c.status+"/"+cj.error); })()', waitMs: 300 },
'''
lines[start:end] = new_steps.rstrip('\n').split('\n')
v.write_text('\n'.join(lines), encoding='utf-8')
print('billing scenario corrected')

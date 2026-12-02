import pathlib, json, subprocess
from pathlib import Path

db = Path.home() / 'AppData/Local/VH Hospital Manager/data/vh.db'
script = r'''
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const inv = db.prepare('select id, total_cents, paid_cents, credited_cents, status from invoice where id = 31').get();
console.log('invoice', JSON.stringify(inv));
console.log('payments', JSON.stringify(db.prepare("select id, kind, amount_cents, method from payment where invoice_id = 31 order by id").all()));
console.log('adjustments', JSON.stringify(db.prepare("select id, payment_id, kind, amount_cents, reason from payment_adjustment where invoice_id = 31 order by id").all()));
console.log('credit_notes', JSON.stringify(db.prepare("select id, amount_cents, reason from credit_note where invoice_id = 31 order by id").all()));
console.log('audit', JSON.stringify(db.prepare("select action, entity, entity_id from audit_event where entity = 'invoice' and entity_id = 31 order by id").all()));
'''
Path('tmp-fin-check.cjs').write_text(script, encoding='utf-8')
out = subprocess.run(['node', 'tmp-fin-check.cjs', str(db)], capture_output=True, text=True)
print(out.stdout or out.stderr)

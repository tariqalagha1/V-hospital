import pathlib

p = pathlib.Path('web/departments.js')
s = p.read_text(encoding='utf-8')

old_start = "  const loadInvoices = async () => {\n    const all = await getJSON('/api/invoices').catch(() => []);"
assert old_start in s, 'billing loader anchor missing'

start = s.index(old_start)
end = s.index("  };", s.index("          } })])))", start)) + len("  };")

new = r'''  const loadInvoices = async () => {
    const all = await getJSON('/api/invoices').catch(() => []);
    const rows = (Array.isArray(all) ? all : all.invoices ?? []).filter((i) => i.status !== 'void');
    if (!rows.length) { invoiceWrap.replaceChildren(hint('No invoices yet.')); return; }

    const detail = async (id) => getJSON('/api/invoices/' + id).catch(() => null);

    const refund = (i) => el('button', { class: 'btn ghost sm', type: 'button', text: 'Refund',
      onclick: async (ev) => {
        // a refund gives money back against a payment that was actually taken; it is not a credit note
        const info = await detail(i.id);
        const payments = (info?.payments ?? []).filter((p) => p.kind !== 'refund' && p.kind !== 'reversal');
        const last = payments[payments.length - 1];
        if (!last) { payStatus.textContent = 'Nothing to refund on invoice ' + i.id; return; }
        const asked = window.prompt('Refund amount in cents (max ' + last.amount_cents + ')', String(last.amount_cents));
        if (asked === null) return;
        ev.target.disabled = true;
        try {
          await postJSON('/api/payments/' + last.id + '/refund', { amountCents: Number(asked), method: 'cash' });
          payStatus.textContent = 'Refunded ' + money(Number(asked)) + ' against payment ' + last.id;
          await loadInvoices();
        } catch (err) {
          payStatus.textContent = 'Refund refused: ' + (err.body?.error || err.message);
          ev.target.disabled = false;
        }
      } });

    const credit = (i) => el('button', { class: 'btn ghost sm', type: 'button', text: 'Credit note',
      onclick: async (ev) => {
        // a credit note reduces what is owed; no money moves
        const asked = window.prompt('Credit note amount in cents');
        if (asked === null || asked === '') return;
        const reason = window.prompt('Reason for the credit note');
        if (!reason) { payStatus.textContent = 'A credit note needs a reason.'; return; }
        ev.target.disabled = true;
        try {
          const out = await postJSON('/api/invoices/' + i.id + '/credit-notes', { amountCents: Number(asked), reason });
          payStatus.textContent = 'Credit note ' + (out.number ?? out.id ?? '') + ' for ' + money(Number(asked)) + ' — no money moved';
          await loadInvoices();
        } catch (err) {
          payStatus.textContent = 'Credit note refused: ' + (err.body?.error || err.message);
          ev.target.disabled = false;
        }
      } });

    invoiceWrap.replaceChildren(table(['Invoice', 'Patient', 'Total', 'Paid', 'Balance', 'Status', 'Actions'],
      rows.map((i) => {
        const balance = i.total_cents - (i.paid_cents ?? 0) - (i.credited_cents ?? 0);
        const pay = (i.status !== 'paid' && balance > 0)
          ? el('button', { class: 'btn primary sm', type: 'button', text: 'Take payment',
              onclick: async (ev) => {
                const asked = window.prompt('Amount in cents (blank = full balance)');
                const amountCents = asked === null || asked === '' ? balance : Number(asked);
                ev.target.disabled = true;
                try {
                  const out = await postJSON('/api/invoices/' + i.id + '/payments', {
                    amountCents, method: 'cash', idempotencyKey: 'ui-' + i.id + '-' + Date.now() + '-' + Math.random().toString(36).slice(2) });
                  payStatus.textContent = out.deposit
                    ? 'Paid ' + money(out.deposit.amount_cents) + ' — deposited to ' + out.deposit.account_id
                    : 'Paid ' + money(amountCents) + ' — ' + (out.unbanked_reason ?? 'not deposited');
                  await loadInvoices();
                } catch (err) {
                  payStatus.textContent = 'Refused: ' + (err.body?.error || err.message);
                  ev.target.disabled = false;
                }
              } })
          : el('span', { class: 'hint', text: 'settled' });
        return [String(i.id), i.patient_name ?? ('#' + i.patient_id), money(i.total_cents), money(i.paid_cents ?? 0),
          money(balance), i.status, el('span', { class: 'row' }, pay, refund(i), credit(i))];
      })));'''

s = s[:start] + new + s[end:]
p.write_text(s, encoding='utf-8')
print('billing: refund and credit-note controls added')

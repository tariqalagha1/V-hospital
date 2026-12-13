/**
 * Start the ledger on a running mission server, over HTTP, the same way an administrator would.
 * dev-login is CSRF-exempt; the returned cookie carries the csrf token the next call must echo.
 */
const base = 'http://127.0.0.1:4630';
const login = await fetch(`${base}/api/auth/dev-login`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'admin' }),
});
const body = await login.json();
const cookies = login.headers.getSetCookie?.() ?? [login.headers.get('set-cookie')].filter(Boolean);
const jar = cookies.map((c) => c.split(';')[0]).join('; ');
const csrf = decodeURIComponent((jar.match(/vh_csrf=([^;]*)/) ?? [])[1] ?? '');
const headers = { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie: jar };

const accounts = await (await fetch(`${base}/api/gl/accounts`, { headers })).json();
const usable = accounts.filter((a) => !a.synthetic).map((a) => `${a.code}:${a.name}:${a.type}:${a.normal_side}`);
console.log('login', login.status, 'accounts', usable.length, usable.slice(0, 8).join(' | '));

const debit = usable.find((s) => s.startsWith('1000')) ?? usable[0];
const credit = usable.find((s) => s.includes(':equity') || s.startsWith('3000') || s.startsWith('3900')) ?? usable.at(-1);
const codeOf = (s) => s.split(':')[0];
const start = await fetch(`${base}/api/gl/start`, {
  method: 'POST', headers,
  body: JSON.stringify({ cutoff: '2026-01-01', reason: 'Pressure test ledger activation',
    balances: [{ account: codeOf(debit), amountCents: 1000000, side: 'debit' },
               { account: codeOf(credit), amountCents: 1000000, side: 'credit' }] }),
});
console.log('start', start.status, (await start.text()).slice(0, 200));
const sync = await fetch(`${base}/api/gl/sync`, { method: 'POST', headers, body: '{}' });
console.log('sync', sync.status, (await sync.text()).slice(0, 200));

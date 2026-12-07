'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, newClient, snapshot, invoice, token } = require('./helpers');

let s, snap, alice;
before(async () => {
  s = await startServer();
  alice = newClient(s.base);
  await alice.login('alice');
  snap = snapshot();
  snap.invoices.push(invoice('d1', 'INV-D', { status: 'draft' }));
  assert.equal((await alice.put('/api/data', snap)).status, 200);
});
after(() => s.close());

test('anyone with the link can see that one invoice and the seller payment details, without signing in', async () => {
  const r = await newClient(s.base).get('/api/public/invoices/' + snap.invoices[0].publicToken);
  assert.equal(r.status, 200);
  assert.equal(r.json.invoice.number, 'INV-1');
  assert.equal(r.json.invoice.items.length, 2);
  assert.equal(r.json.invoice.customerSnapshot.name, 'Acme Ltd');
  assert.equal(r.json.settings.business, 'Alice Studio');
  assert.equal(r.json.settings.upi, 'alice@upi');
  assert.equal(r.json.settings.accNo, '123456');
});

test('the public view leaks nothing else', async () => {
  const r = await newClient(s.base).get('/api/public/invoices/' + snap.invoices[0].publicToken);
  const raw = r.text;
  assert.ok(!raw.includes('priya@acme.test'), 'customer email');
  assert.ok(!raw.includes('99999'), 'customer phone');
  assert.ok(!raw.includes('32AAAAA0000A1Z5'), 'customer gstin');
  assert.ok(!raw.includes('INV-2'), 'other invoices');
  assert.ok(!raw.includes('google_sub') && !raw.includes('sub-alice'), 'account ids');
  assert.equal(r.json.invoice.id, snap.invoices[0].publicToken);
});

test('guessable ids, unknown tokens and drafts are all 404', async () => {
  const c = newClient(s.base);
  assert.equal((await c.get('/api/public/invoices/i1')).status, 404);
  assert.equal((await c.get('/api/public/invoices/INV-1')).status, 404);
  assert.equal((await c.get('/api/public/invoices/' + token())).status, 404);
  assert.equal((await c.get('/api/public/invoices/' + snap.invoices[2].publicToken)).status, 404);
});

test('"I have paid" flags the invoice once, is logged, and ignores paid invoices', async () => {
  const c = newClient(s.base);
  const url = '/api/public/invoices/' + snap.invoices[0].publicToken + '/report-paid';
  assert.equal((await c.post(url)).status, 200);
  assert.equal((await c.post(url)).status, 200);
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action = 'invoice.reported_paid'").get().n, 1);
  assert.equal((await c.get('/api/public/invoices/' + snap.invoices[0].publicToken)).json.invoice.payReported, true);
  assert.equal((await alice.get('/api/data')).json.data.invoices.find(x => x.id === 'i1').payReported, true);
  assert.equal((await c.post('/api/public/invoices/' + snap.invoices[1].publicToken + '/report-paid')).status, 200);
  assert.equal(s.db.prepare("SELECT pay_reported FROM invoices WHERE client_id = 'i2'").get().pay_reported, 0);
});

test('public endpoints are rate limited', async () => {
  const c = newClient(s.base);
  let last;
  for (let i = 0; i < 70; i++) last = await c.get('/api/public/invoices/' + token());
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get('retry-after')) >= 1);
});

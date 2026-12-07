'use strict';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, newClient, snapshot, invoice, token } = require('./helpers');

let s;
before(async () => { s = await startServer(); });
after(() => s.close());
// Every test starts from an empty database (user deletion cascades to everything they own).
beforeEach(() => { s.db.exec('DELETE FROM users; DELETE FROM audit_log;'); });

async function user(name) { const c = newClient(s.base); const u = await c.login(name); return { c, u }; }

test('a saved account comes back exactly as it was sent (round trip through the relational tables)', async () => {
  const { c } = await user('alice');
  const sent = snapshot();
  sent.invoices[0].recurring = { every: 'Monthly', next: '2026-11-01' };
  sent.invoices.push(invoice('i3', 'INV-3', { customerId: 'tmp9', customerSnapshot: { name: 'One-off Buyer', contact: '', email: '', phone: '', addr: '', gstin: '' } }));
  sent.customers.push({ id: 'tmp9', name: 'One-off Buyer', transient: true });
  const put = await c.put('/api/data', sent);
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.invoices, 3);
  assert.equal(put.json.customers, 1); // the transient customer is not stored

  const got = (await c.get('/api/data')).json.data;
  assert.equal(got.settings.business, 'Alice Studio');
  assert.equal(got.settings.next, 3);
  assert.deepEqual(got.settings.extras, [{ label: 'Terms', value: 'Pay in 14 days' }]);
  assert.deepEqual(got.settings.filed, { '2026-09:GSTR-1': true });
  assert.deepEqual(got.customers.map(x => x.id), ['c1']);
  assert.equal(got.invoices.length, 3);
  const i1 = got.invoices.find(x => x.id === 'i1');
  assert.equal(i1.number, 'INV-1');
  assert.equal(i1.customerId, 'c1');
  assert.equal(i1.publicToken, sent.invoices[0].publicToken);
  assert.deepEqual(i1.recurring, { every: 'Monthly', next: '2026-11-01' });
  assert.deepEqual(i1.items, [{ name: 'Design', desc: 'Logo', qty: 2, rate: 1000 }, { name: 'Print', desc: '', qty: 3, rate: 500 }]); // strings from inputs became numbers
  assert.equal(i1.customerSnapshot.name, 'Acme Ltd');
  const i3 = got.invoices.find(x => x.id === 'i3');
  assert.equal(i3.customerId, 'tmp-i3');
  assert.equal(i3.customerSnapshot.name, 'One-off Buyer');
  assert.deepEqual(got.expenses, [{ id: 'e1', date: '2026-10-02', cat: 'Software', name: 'Tools', amount: 500, gst: 90 }]);
});

test('data is stored in real relational rows with working foreign keys', async () => {
  const { c, u } = await user('alice');
  await c.put('/api/data', snapshot());
  const db = s.db;
  assert.equal(db.prepare('SELECT COUNT(*) n FROM invoices WHERE user_id = ?').get(u.id).n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM invoice_items it JOIN invoices i ON i.id = it.invoice_id WHERE i.user_id = ?').get(u.id).n, 4);
  const t = db.prepare("SELECT subtotal, tax_amount, total FROM invoice_totals t JOIN invoices i ON i.id = t.invoice_id WHERE i.number = 'INV-1'").get();
  assert.equal(t.subtotal, 3500);
  assert.equal(t.tax_amount, 630);
  assert.equal(t.total, 4130);
  assert.throws(() => db.prepare("INSERT INTO invoices (user_id, client_id, public_token, number, issued, due, status) VALUES (9999, 'x', 'tttttttttttttttttttttt', 'N', '2026-01-01', '2026-01-02', 'sent')").run(), /FOREIGN KEY/);
  assert.throws(() => db.prepare("UPDATE invoices SET status = 'weird' WHERE user_id = ?").run(u.id), /CHECK/);
});

test('accounts are isolated from each other', async () => {
  const a = await user('alice'), b = await user('bob');
  await a.c.put('/api/data', snapshot());
  const bobData = (await b.c.get('/api/data')).json.data;
  assert.deepEqual(bobData.invoices, []);
  assert.deepEqual(bobData.customers, []);
  // Bob can reuse the same ids and numbers without clashing, because they are only unique per account.
  const own = snapshot();
  own.invoices = [invoice('i1', 'INV-1')];
  assert.equal((await b.c.put('/api/data', own)).status, 200);
  assert.equal((await a.c.get('/api/data')).json.data.invoices.length, 2);
});

test('removing things from the document deletes their rows', async () => {
  const { c, u } = await user('alice');
  await c.put('/api/data', snapshot());
  const smaller = snapshot();
  smaller.invoices = [smaller.invoices[0]];
  smaller.expenses = [];
  smaller.customers = [];
  smaller.settings.extras = [];
  smaller.settings.filed = {};
  await c.put('/api/data', smaller);
  const got = (await c.get('/api/data')).json.data;
  assert.equal(got.invoices.length, 1);
  assert.deepEqual(got.customers, []);
  assert.deepEqual(got.expenses, []);
  assert.equal(got.invoices[0].customerId, 'tmp-i1'); // customer deleted -> invoice keeps its snapshot
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM invoice_items it JOIN invoices i ON i.id = it.invoice_id WHERE i.user_id = ?').get(u.id).n, 2);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM gst_filings WHERE user_id = ?').get(u.id).n, 0);
});

test('two invoices can swap numbers in one save', async () => {
  const { c } = await user('alice');
  const snap = snapshot();
  await c.put('/api/data', snap);
  snap.invoices[0].number = 'INV-2';
  snap.invoices[1].number = 'INV-1';
  assert.equal((await c.put('/api/data', snap)).status, 200);
  const got = (await c.get('/api/data')).json.data;
  assert.equal(got.invoices.find(x => x.id === 'i1').number, 'INV-2');
  assert.equal(got.invoices.find(x => x.id === 'i2').number, 'INV-1');
});

test('unchanged invoices are not rewritten on later saves', async () => {
  const { c, u } = await user('alice');
  const snap = snapshot();
  await c.put('/api/data', snap);
  const before = s.db.prepare('SELECT id, updated_at, content_hash FROM invoices WHERE user_id = ? ORDER BY id').all(u.id);
  await new Promise(r => setTimeout(r, 15));
  snap.invoices[1].items[0].qty = 5;
  await c.put('/api/data', snap);
  const after = s.db.prepare('SELECT id, updated_at, content_hash FROM invoices WHERE user_id = ? ORDER BY id').all(u.id);
  const idOf = cid => s.db.prepare('SELECT id FROM invoices WHERE user_id = ? AND client_id = ?').get(u.id, cid).id;
  const rowOf = (rows, cid) => rows.find(r => r.id === idOf(cid));
  assert.equal(rowOf(after, 'i1').updated_at, rowOf(before, 'i1').updated_at);
  assert.notEqual(rowOf(after, 'i2').updated_at, rowOf(before, 'i2').updated_at);
});

test('invalid documents are rejected with a clear message and change nothing', async () => {
  const { c } = await user('alice');
  const good = snapshot();
  await c.put('/api/data', good);
  const cases = [
    [x => { x.invoices[1].number = x.invoices[0].number; }, /used twice/],
    [x => { delete x.invoices[0].publicToken; }, /payment link token/],
    [x => { x.invoices[0].publicToken = 'short'; }, /payment link token/],
    [x => { x.invoices[0].issued = '01/10/2026'; }, /valid date/],
    [x => { x.invoices[0].status = 'overdue'; }, /unknown status/],
    [x => { x.invoices[0].tax = 250; }, /between 0 and 100/],
    [x => { x.invoices[0].items[0].qty = 1e15; }, /out of range/],
    [x => { x.invoices[0].recurring = { every: 'Hourly', next: '2026-11-01' }; }, /repeat schedule/],
    [x => { x.settings.logo = 'javascript:alert(1)'; }, /Logo must be an image/],
    [x => { x.invoices.push(Object.assign({}, x.invoices[0])); }, /Duplicate invoice id/],
    [x => { x.settings = null; }, /settings is missing/]
  ];
  for (const [mutate, message] of cases) {
    const bad = JSON.parse(JSON.stringify(good));
    mutate(bad);
    const r = await c.put('/api/data', bad);
    assert.equal(r.status, 400, String(message));
    assert.match(r.json.error, message);
  }
  assert.equal((await c.get('/api/data')).json.data.invoices.length, 2);
});

test('a payment-link token that belongs to someone else is refused and the whole save rolls back', async () => {
  const a = await user('alice'), b = await user('bob');
  const mine = snapshot();
  await a.c.put('/api/data', mine);
  const theft = snapshot();
  theft.settings.business = 'Bob tries something';
  theft.invoices = [invoice('b1', 'B-1'), invoice('b2', 'B-2', { publicToken: mine.invoices[0].publicToken })];
  const r = await b.c.put('/api/data', theft);
  assert.equal(r.status, 409);
  const bobData = (await b.c.get('/api/data')).json.data;
  assert.deepEqual(bobData.invoices, []);
  assert.notEqual(bobData.settings.business, 'Bob tries something');
});

test('a customer-reported payment is not lost when the owner saves from a stale tab', async () => {
  const { c } = await user('alice');
  const snap = snapshot();
  await c.put('/api/data', snap);
  const pub = newClient(s.base);
  assert.equal((await pub.post('/api/public/invoices/' + snap.invoices[0].publicToken + '/report-paid')).status, 200);
  snap.invoices[0].items[0].qty = 9; // owner edits the invoice without knowing about the report
  await c.put('/api/data', snap);
  assert.equal((await c.get('/api/data')).json.data.invoices.find(x => x.id === 'i1').payReported, true);
});

test('deleting a user removes everything they own', async () => {
  const { c, u } = await user('carol');
  await c.put('/api/data', snapshot());
  s.db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  for (const t of ['businesses', 'customers', 'invoices', 'expenses', 'sessions', 'gst_filings', 'business_notes']) {
    assert.equal(s.db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE user_id = ?`).get(u.id).n, 0, t);
  }
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM invoice_items WHERE invoice_id NOT IN (SELECT id FROM invoices)').get().n, 0);
});

'use strict';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, newClient, snapshot, invoice } = require('./helpers');

let s;
before(async () => { s = await startServer(); });
after(() => s.close());
beforeEach(() => { s.db.exec('DELETE FROM users; DELETE FROM audit_log;'); });

async function setup() {
  const root = newClient(s.base), alice = newClient(s.base), bob = newClient(s.base);
  const rootUser = await root.login('root');
  const aliceUser = await alice.login('alice');
  const bobUser = await bob.login('bob');
  // Alice: INV-1 sent (3500 + 18% = 4130), INV-2 paid (4130). Bob: one sent invoice, no tax.
  await alice.put('/api/data', snapshot());
  const bs = snapshot();
  bs.invoices = [invoice('b1', 'B-1', { tax: 0, items: [{ name: 'Work', desc: '', qty: 1, rate: 1000 }] })];
  bs.customers = [];
  await bob.put('/api/data', bs);
  return { root, alice, bob, rootUser, aliceUser, bobUser };
}

test('only admins can use admin routes', async () => {
  const { alice } = await setup();
  const anon = newClient(s.base);
  for (const p of ['/api/admin/stats', '/api/admin/users', '/api/admin/users/1', '/api/admin/activity']) {
    assert.equal((await anon.get(p)).status, 401, p);
    assert.equal((await alice.get(p)).status, 403, p);
  }
  assert.equal((await alice.patch('/api/admin/users/1', { role: 'admin' })).status, 403);
});

test('stats are computed in SQL across every account', async () => {
  const { root } = await setup();
  const { stats } = (await root.get('/api/admin/stats')).json;
  assert.equal(stats.totalUsers, 3);
  assert.equal(stats.active30d, 3);
  assert.equal(stats.new7d, 3);
  assert.equal(stats.totalInvoices, 3);
  assert.equal(stats.totalCollected, 4130);
  assert.equal(stats.totalOutstanding, 4130 + 1000);
});

test('the user list shows per-account totals', async () => {
  const { root } = await setup();
  const { users } = (await root.get('/api/admin/users')).json;
  const by = e => users.find(u => u.email === e);
  assert.equal(by('alice@example.com').invoiceCount, 2);
  assert.equal(by('alice@example.com').customerCount, 1);
  assert.equal(by('alice@example.com').collected, 4130);
  assert.equal(by('alice@example.com').outstanding, 4130);
  assert.equal(by('alice@example.com').business, 'Alice Studio');
  assert.equal(by('bob@example.com').outstanding, 1000);
  assert.equal(by('root@example.com').role, 'admin');
  assert.ok(by('bob@example.com').lastLoginAt);
});

test('user detail lists their invoices', async () => {
  const { root, aliceUser } = await setup();
  const r = (await root.get('/api/admin/users/' + aliceUser.id)).json;
  assert.equal(r.user.email, 'alice@example.com');
  assert.equal(r.user.activeSessions, 1);
  assert.deepEqual(r.invoices.map(i => i.number).sort(), ['INV-1', 'INV-2']);
  assert.equal(r.invoices.find(i => i.number === 'INV-1').total, 4130);
  assert.equal((await root.get('/api/admin/users/99999')).status, 404);
});

test('suspending a user ends their sessions and blocks sign-in; reactivating restores it', async () => {
  const { root, alice, aliceUser } = await setup();
  const r = await root.patch('/api/admin/users/' + aliceUser.id, { status: 'suspended' });
  assert.equal(r.status, 200);
  assert.equal((await alice.get('/api/me')).status, 401);
  const again = await newClient(s.base).post('/api/auth/google', { credential: 'alice' });
  assert.equal(again.status, 403);
  assert.match(again.json.error, /suspended/);
  await root.patch('/api/admin/users/' + aliceUser.id, { status: 'active' });
  assert.equal((await newClient(s.base).post('/api/auth/google', { credential: 'alice' })).status, 200);
});

test('a suspended user with a still-valid cookie is refused', async () => {
  const { root, alice, aliceUser } = await setup();
  s.db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(aliceUser.id);
  assert.equal((await alice.get('/api/data')).status, 403);
  void root;
});

test('admins can promote and demote others, with guardrails', async () => {
  const { root, bobUser, rootUser } = await setup();
  assert.equal((await root.patch('/api/admin/users/' + bobUser.id, { role: 'admin' })).status, 200);
  const bob2 = newClient(s.base);
  await bob2.login('bob');
  assert.equal((await bob2.get('/api/admin/stats')).status, 200);
  // can't edit yourself
  assert.equal((await root.patch('/api/admin/users/' + rootUser.id, { role: 'user' })).status, 400);
  // ADMIN_EMAILS accounts are permanent: bob2 (now an admin) cannot demote root
  const attempt = await bob2.patch('/api/admin/users/' + rootUser.id, { role: 'user' });
  assert.equal(attempt.status, 400);
  assert.match(attempt.json.error, /ADMIN_EMAILS/);
  assert.equal((await root.patch('/api/admin/users/' + bobUser.id, { role: 'user' })).status, 200);
  assert.equal((await bob2.get('/api/admin/stats')).status, 403);
  assert.equal((await root.patch('/api/admin/users/' + bobUser.id, { role: 'owner' })).status, 400);
});

test('sign-ins, sign-ups and admin actions land in the activity log', async () => {
  const { root, bobUser } = await setup();
  await root.patch('/api/admin/users/' + bobUser.id, { status: 'suspended' });
  const { activity } = (await root.get('/api/admin/activity?limit=100')).json;
  const actions = activity.map(a => a.action);
  assert.ok(actions.includes('user.signup'));
  assert.ok(actions.includes('login'));
  const change = activity.find(a => a.action === 'admin.status');
  assert.equal(change.actor, 'root@example.com');
  assert.match(change.detail, /bob@example.com: active -> suspended/);
});

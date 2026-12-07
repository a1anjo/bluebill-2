'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, newClient } = require('./helpers');

let s;
before(async () => { s = await startServer(); });
after(() => s.close());

test('config exposes only the public Google client id', async () => {
  const r = await newClient(s.base).get('/api/config');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { googleClientId: 'test-client-id' });
});

test('no session means 401 on protected routes', async () => {
  const c = newClient(s.base);
  for (const p of ['/api/me', '/api/data', '/api/admin/stats', '/api/admin/users']) assert.equal((await c.get(p)).status, 401, p);
  assert.equal((await c.put('/api/data', {})).status, 401);
});

test('login creates an HttpOnly session cookie and a user with an empty business profile', async () => {
  const c = newClient(s.base);
  const res = await c.post('/api/auth/google', { credential: 'alice' });
  assert.equal(res.status, 200);
  assert.equal(res.json.user.email, 'alice@example.com');
  assert.equal(res.json.user.role, 'user');
  const set = res.headers.get('set-cookie');
  assert.match(set, /^bb_session=/);
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Lax/);
  assert.equal((await c.get('/api/me')).json.user.email, 'alice@example.com');
  const data = (await c.get('/api/data')).json.data;
  assert.equal(data.settings.email, 'alice@example.com');
  assert.deepEqual(data.invoices, []);
});

test('only a hash of the session token is stored', async () => {
  const c = newClient(s.base);
  await c.login('alice');
  const raw = c.cookie.split('=')[1];
  const rows = s.db.prepare('SELECT token_hash FROM sessions').all();
  assert.ok(rows.length >= 1);
  assert.ok(rows.every(r => r.token_hash !== raw && r.token_hash.length === 64));
});

test('a bad Google credential is rejected and sets no cookie', async () => {
  const c = newClient(s.base);
  const res = await c.post('/api/auth/google', { credential: 'mallory' });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.equal((await c.post('/api/auth/google', {})).status, 400);
});

test('logging in twice reuses the same user row', async () => {
  const a = newClient(s.base), b = newClient(s.base);
  await a.login('bob'); await b.login('bob');
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM users WHERE email = 'bob@example.com'").get().n, 1);
});

test('ADMIN_EMAILS accounts are admins, everyone else is not', async () => {
  assert.equal((await newClient(s.base).login('root')).role, 'admin');
  assert.equal((await newClient(s.base).login('carol')).role, 'user');
});

test('logout kills the session server-side', async () => {
  const c = newClient(s.base);
  await c.login('alice');
  const stolen = c.cookie;
  assert.equal((await c.post('/api/auth/logout')).status, 200);
  assert.equal((await c.get('/api/me')).status, 401);
  const replay = newClient(s.base);
  assert.equal((await replay.get('/api/me', { Cookie: stolen })).status, 401);
});

test('expired sessions are rejected', async () => {
  const c = newClient(s.base);
  await c.login('alice');
  s.db.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'").run();
  assert.equal((await c.get('/api/me')).status, 401);
});

test('cross-origin writes are blocked, same-origin ones pass', async () => {
  const c = newClient(s.base);
  await c.login('alice');
  assert.equal((await c.post('/api/auth/logout', {}, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await c.get('/api/me')).status, 200);
  assert.equal((await c.post('/api/auth/logout', {}, { Origin: s.base })).status, 200);
});

test('bodies must be JSON and are size limited', async () => {
  const c = newClient(s.base);
  await c.login('alice');
  const r = await fetch(s.base + '/api/data', { method: 'PUT', headers: { Cookie: c.cookie, 'Content-Type': 'text/plain' }, body: 'x=1' });
  assert.equal(r.status, 415);
  const big = await fetch(s.base + '/api/data', { method: 'PUT', headers: { Cookie: c.cookie, 'Content-Type': 'application/json' }, body: '"' + 'a'.repeat(3 * 1024 * 1024) + '"' });
  assert.equal(big.status, 413);
  const junk = await fetch(s.base + '/api/data', { method: 'PUT', headers: { Cookie: c.cookie, 'Content-Type': 'application/json' }, body: '{nope' });
  assert.equal(junk.status, 400);
});

test('unknown routes and wrong methods', async () => {
  const c = newClient(s.base);
  assert.equal((await c.get('/api/nope')).status, 404);
  assert.equal((await c.request('DELETE', '/api/me')).status, 405);
});

test('the app page and support.js are served; source files are not', async () => {
  const c = newClient(s.base);
  const page = await c.get('/');
  assert.equal(page.status, 200);
  assert.match(page.text, /<x-dc>/);
  assert.equal((await c.get('/support.js')).status, 200);
  for (const p of ['/server/db.js', '/.env', '/package.json', '/data/bluebill.db', '/../server/db.js']) assert.equal((await c.get(p)).status, 404, p);
});

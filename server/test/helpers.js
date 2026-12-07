'use strict';
const http = require('node:http');
const { loadConfig } = require('../config');
const { openDb } = require('../db');
const { createApp } = require('../app');
const { HttpError } = require('../http');

const PROFILES = {
  alice: { sub: 'sub-alice', email: 'alice@example.com', name: 'Alice', picture: '' },
  bob: { sub: 'sub-bob', email: 'bob@example.com', name: 'Bob', picture: '' },
  root: { sub: 'sub-root', email: 'root@example.com', name: 'Root Admin', picture: '' },
  carol: { sub: 'sub-carol', email: 'carol@example.com', name: 'Carol', picture: '' }
};

// A fake Google: the "credential" is just the profile name. Anything else is rejected like a bad token.
async function fakeGoogle(credential) {
  if (!PROFILES[credential]) throw new HttpError(401, 'Google sign-in could not be verified. Please try again.');
  return PROFILES[credential];
}

async function startServer(overrides) {
  const config = Object.assign(loadConfig({}), { googleClientId: 'test-client-id', adminEmails: ['root@example.com'] }, overrides || {});
  const db = openDb(':memory:');
  const server = http.createServer(createApp({ db, config, verifyGoogle: fakeGoogle }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  return { db, config, base, close: () => new Promise(resolve => server.close(() => { db.close(); resolve(); })) };
}

// A tiny browser: keeps cookies between calls.
function newClient(base) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async request(method, path, body, headers) {
      const res = await fetch(base + path, {
        method,
        headers: Object.assign({}, body !== undefined ? { 'Content-Type': 'application/json' } : {}, cookie ? { Cookie: cookie } : {}, headers || {}),
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
      const set = res.headers.get('set-cookie');
      if (set) { const pair = set.split(';')[0]; cookie = pair.endsWith('=') ? '' : pair; }
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (_) { /* not json */ }
      return { status: res.status, json, headers: res.headers, text };
    },
    get: function (p, h) { return this.request('GET', p, undefined, h); },
    post: function (p, b, h) { return this.request('POST', p, b === undefined ? {} : b, h); },
    put: function (p, b, h) { return this.request('PUT', p, b, h); },
    patch: function (p, b, h) { return this.request('PATCH', p, b, h); },
    async login(name) {
      const r = await this.post('/api/auth/google', { credential: name });
      if (r.status !== 200) throw new Error('login failed for ' + name + ': ' + r.status + ' ' + r.text);
      return r.json.user;
    }
  };
}

let counter = 0;
const token = () => 'tok' + String(++counter).padStart(2, '0') + 'abcdefghijklmnopqrstuvwxyz0123456789'.slice(0, 30);

function invoice(id, number, extra) {
  return Object.assign({
    id, number, publicToken: token(), customerId: 'c1', issued: '2026-10-01', due: '2026-10-15', tax: 18, status: 'sent', paidOn: null,
    style: 'standard', payReported: false, recurring: null,
    items: [{ name: 'Design', desc: 'Logo', qty: 2, rate: 1000 }, { name: 'Print', desc: '', qty: '3', rate: '500' }],
    customerSnapshot: { name: 'Acme Ltd', contact: 'Priya', email: 'priya@acme.test', phone: '99999', addr: 'Kochi', gstin: '32AAAAA0000A1Z5' }
  }, extra || {});
}

function snapshot(extra) {
  return Object.assign({
    settings: {
      business: 'Alice Studio', addr: 'Kochi', email: 'alice@example.com', phone: '1', footer: 'Thanks', upi: 'alice@upi',
      accName: 'Alice', accNo: '123456', ifsc: 'SBIN0000001', gstin: '', tax: 18, prefix: 'INV', next: 3,
      extras: [{ label: 'Terms', value: 'Pay in 14 days' }], filed: { '2026-09:GSTR-1': true }, template: 'standard', mark: 'alice', logo: ''
    },
    customers: [{ id: 'c1', name: 'Acme Ltd', contact: 'Priya', email: 'priya@acme.test', phone: '99999', addr: 'Kochi', gstin: '' }],
    invoices: [invoice('i1', 'INV-1'), invoice('i2', 'INV-2', { status: 'paid', paidOn: '2026-10-05' })],
    expenses: [{ id: 'e1', date: '2026-10-02', cat: 'Software', name: 'Tools', amount: 500, gst: 90 }]
  }, extra || {});
}

module.exports = { startServer, newClient, snapshot, invoice, token, PROFILES };

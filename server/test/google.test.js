'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createGoogleVerifier } = require('../google');

const CLIENT = 'my-client-id.apps.googleusercontent.com';
const NOW = 1_800_000_000_000;

function keyPair(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: Object.assign(publicKey.export({ format: 'jwk' }), { kid, alg: 'RS256', use: 'sig' }) };
}
const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');

function sign(key, claims, header) {
  const h = b64(Object.assign({ alg: 'RS256', kid: key.kid, typ: 'JWT' }, header || {}));
  const p = b64(Object.assign({
    iss: 'https://accounts.google.com', aud: CLIENT, sub: '1234', email: 'Jo@Example.com', email_verified: true, name: 'Jo',
    picture: 'https://lh3.googleusercontent.com/a/x', iat: NOW / 1000 - 10, exp: NOW / 1000 + 3000
  }, claims || {}));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(h + '.' + p), key.privateKey).toString('base64url');
  return h + '.' + p + '.' + sig;
}

function verifier(keys, calls) {
  const fetchImpl = async () => {
    if (calls) calls.n++;
    return { ok: true, headers: new Headers({ 'cache-control': 'public, max-age=3600' }), json: async () => ({ keys: keys.map(k => k.jwk) }) };
  };
  return createGoogleVerifier({ clientId: CLIENT, fetchImpl, now: () => NOW });
}

test('accepts a genuine token and normalises the profile', async () => {
  const k = keyPair('k1');
  const profile = await verifier([k])(sign(k));
  assert.deepEqual(profile, { sub: '1234', email: 'jo@example.com', name: 'Jo', picture: 'https://lh3.googleusercontent.com/a/x' });
});

test('rejects everything that is not exactly right', async () => {
  const k = keyPair('k1'), other = keyPair('k1');
  const v = verifier([k]);
  const good = sign(k);
  const [h, p, sig] = good.split('.');
  const tamperedClaims = Object.assign(JSON.parse(Buffer.from(p, 'base64url')), { email: 'admin@example.com' });
  const cases = {
    'wrong audience': sign(k, { aud: 'someone-elses-client' }),
    'wrong issuer': sign(k, { iss: 'https://evil.example' }),
    'expired': sign(k, { exp: NOW / 1000 - 1 }),
    'issued in the future': sign(k, { iat: NOW / 1000 + 3600 }),
    'unverified email': sign(k, { email_verified: false }),
    'no email': sign(k, { email: undefined }),
    'no subject': sign(k, { sub: undefined }),
    'signed by a different key': sign(other),
    'tampered payload': h + '.' + b64(tamperedClaims) + '.' + sig,
    'alg none': b64({ alg: 'none', kid: 'k1' }) + '.' + p + '.',
    'HS256 downgrade': sign(k, {}, { alg: 'HS256' }),
    'unknown kid': sign(keyPair('zzz')),
    'garbage': 'not-a-jwt',
    'two parts': h + '.' + p,
    'empty': '',
    'not a string': 12345
  };
  for (const [name, token] of Object.entries(cases)) {
    await assert.rejects(() => v(token), { status: 401 }, name);
  }
});

test('accepts string "true" for email_verified like Google sometimes sends', async () => {
  const k = keyPair('k1');
  assert.equal((await verifier([k])(sign(k, { email_verified: 'true' }))).email, 'jo@example.com');
});

test('refetches the key set once when Google rotates keys, and caches otherwise', async () => {
  const oldKey = keyPair('old'), newKey = keyPair('new');
  let published = [oldKey];
  const calls = { n: 0 };
  const v = createGoogleVerifier({
    clientId: CLIENT, now: () => NOW,
    fetchImpl: async () => { calls.n++; return { ok: true, headers: new Headers(), json: async () => ({ keys: published.map(k => k.jwk) }) }; }
  });
  await v(sign(oldKey)); await v(sign(oldKey));
  assert.equal(calls.n, 1);
  published = [newKey];
  await v(sign(newKey));
  assert.equal(calls.n, 2);
});

test('an unconfigured server refuses instead of trusting anything', async () => {
  const k = keyPair('k1');
  const v = createGoogleVerifier({ clientId: '', fetchImpl: async () => { throw new Error('should not fetch'); } });
  await assert.rejects(() => v(sign(k)), { status: 503 });
});

test('a Google outage is a 502, not a pass', async () => {
  const k = keyPair('k1');
  const v = createGoogleVerifier({ clientId: CLIENT, now: () => NOW, fetchImpl: async () => ({ ok: false, headers: new Headers(), json: async () => ({}) }) });
  await assert.rejects(() => v(sign(k)), { status: 502 });
});

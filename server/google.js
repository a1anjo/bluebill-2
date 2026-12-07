'use strict';
const crypto = require('node:crypto');
const { HttpError } = require('./http');

const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const MAX_TOKEN_LENGTH = 4096;

const decodePart = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
const invalid = () => new HttpError(401, 'Google sign-in could not be verified. Please try again.');

// Verifies a Google "Sign in with Google" ID token: RS256 signature against Google's published keys,
// then issuer, audience (must be OUR client id), expiry and verified email. Nothing the browser
// says about who it is is trusted until this passes.
function createGoogleVerifier({ clientId, fetchImpl = fetch, now = () => Date.now() }) {
  let cache = { keys: [], expires: 0 };

  async function loadKeys(force) {
    if (!force && cache.keys.length && cache.expires > now()) return cache.keys;
    const res = await fetchImpl(CERTS_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new HttpError(502, 'Could not reach Google to verify your sign-in. Please try again.');
    const body = await res.json();
    const maxAge = /max-age=(\d+)/.exec(res.headers.get('cache-control') || '');
    cache = { keys: Array.isArray(body.keys) ? body.keys : [], expires: now() + (maxAge ? Number(maxAge[1]) * 1000 : 3600000) };
    return cache.keys;
  }

  return async function verify(idToken) {
    if (!clientId) throw new HttpError(503, 'Google sign-in is not configured on this server.');
    if (typeof idToken !== 'string' || idToken.length > MAX_TOKEN_LENGTH) throw invalid();
    const parts = idToken.split('.');
    if (parts.length !== 3) throw invalid();

    let header, claims;
    try { header = decodePart(parts[0]); claims = decodePart(parts[1]); } catch (_) { throw invalid(); }
    if (header.alg !== 'RS256' || !header.kid) throw invalid();

    let jwk = (await loadKeys(false)).find(k => k.kid === header.kid);
    if (!jwk) jwk = (await loadKeys(true)).find(k => k.kid === header.kid); // keys rotate; refetch once
    if (!jwk) throw invalid();

    let signatureOk = false;
    try {
      signatureOk = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]),
        crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
    } catch (_) { /* falls through */ }
    if (!signatureOk) throw invalid();

    const nowSeconds = Math.floor(now() / 1000);
    if (!ISSUERS.has(claims.iss)) throw invalid();
    if (claims.aud !== clientId) throw invalid();
    if (typeof claims.exp !== 'number' || claims.exp <= nowSeconds) throw invalid();
    if (typeof claims.iat === 'number' && claims.iat > nowSeconds + 300) throw invalid();
    if (!claims.sub || typeof claims.email !== 'string' || !claims.email) throw invalid();
    if (claims.email_verified !== true && claims.email_verified !== 'true') throw invalid();

    return {
      sub: String(claims.sub),
      email: claims.email.toLowerCase(),
      name: typeof claims.name === 'string' ? claims.name.slice(0, 200) : '',
      picture: typeof claims.picture === 'string' && /^https:\/\//.test(claims.picture) ? claims.picture.slice(0, 500) : ''
    };
  };
}

module.exports = { createGoogleVerifier };

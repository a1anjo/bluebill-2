'use strict';
const fs = require('node:fs');

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || null;
  }
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN'
};

function sendJson(res, status, body, headers) {
  const payload = JSON.stringify(body);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store'
  }, SECURITY_HEADERS, headers || {}));
  res.end(payload);
}

function sendFile(res, file, type, cacheControl) {
  fs.readFile(file, (err, buf) => {
    if (err) return sendJson(res, 404, { error: 'Not found' });
    res.writeHead(200, Object.assign({
      'Content-Type': type,
      'Content-Length': buf.length,
      'Cache-Control': cacheControl
    }, SECURITY_HEADERS));
    res.end(buf);
  });
}

function createRouter() {
  const routes = [];
  const escape = seg => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    add(method, pattern, handler) {
      const keys = [];
      const source = pattern.split('/').map(seg => {
        if (seg.startsWith(':')) { keys.push(seg.slice(1)); return '([^/]+)'; }
        return escape(seg);
      }).join('/');
      routes.push({ method, re: new RegExp('^' + source + '/?$'), keys, handler });
    },
    match(method, pathname) {
      let pathMatched = false;
      for (const r of routes) {
        const m = r.re.exec(pathname);
        if (!m) continue;
        pathMatched = true;
        if (r.method !== method) continue;
        const params = {};
        try { r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); }); }
        catch (_) { throw new HttpError(400, 'Bad URL'); }
        return { handler: r.handler, params, pathMatched };
      }
      return { handler: null, params: {}, pathMatched };
    }
  };
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] || 0) > limit) return reject(new HttpError(413, 'Request too large'));
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { tooBig = true; return; } // keep draining so the 413 can be delivered
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (tooBig) return reject(new HttpError(413, 'Request too large'));
      if (!size) return resolve(undefined);
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return reject(new HttpError(415, 'Content-Type must be application/json'));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (_) { reject(new HttpError(400, 'Invalid JSON')); }
    });
  });
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i < 0) return;
    const key = part.slice(0, i).trim();
    if (!key) return;
    try { out[key] = decodeURIComponent(part.slice(i + 1).trim()); } catch (_) { /* ignore malformed cookie */ }
  });
  return out;
}

function serializeCookie(name, value, { maxAgeSeconds, secure }) {
  const parts = [name + '=' + encodeURIComponent(value), 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=' + maxAgeSeconds];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function createLimiter({ windowMs, max }) {
  const hits = new Map();
  return function hit(key, now = Date.now()) {
    let entry = hits.get(key);
    if (!entry || entry.reset <= now) { entry = { count: 0, reset: now + windowMs }; hits.set(key, entry); }
    entry.count += 1;
    if (hits.size > 10000) for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
    return { allowed: entry.count <= max, retryAfter: Math.max(1, Math.ceil((entry.reset - now) / 1000)) };
  };
}

module.exports = { HttpError, sendJson, sendFile, createRouter, readJson, parseCookies, serializeCookie, createLimiter };

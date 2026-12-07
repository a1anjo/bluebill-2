'use strict';
const { HttpError, sendJson, sendFile, createRouter, readJson, parseCookies, serializeCookie, createLimiter } = require('./http');
const { COOKIE, publicUser, audit, upsertGoogleUser, createSession, getSessionUser, destroySession } = require('./auth');
const { readSnapshot, writeSnapshot } = require('./snapshot');
const admin = require('./admin');
const publicApi = require('./public');

const BODY_LIMIT = 2 * 1024 * 1024; // the biggest legitimate body is a full account snapshot

// createApp wires routes to a database and a Google verifier. Both are injected so tests can run the
// whole API against an in-memory database and a fake Google.
function createApp({ db, config, verifyGoogle, log = () => {} }) {
  const router = createRouter();
  const authLimiter = createLimiter({ windowMs: 15 * 60 * 1000, max: 30 });
  const publicLimiter = createLimiter({ windowMs: 60 * 1000, max: 60 });
  const writeLimiter = createLimiter({ windowMs: 60 * 1000, max: 120 });

  const clientIp = req => {
    if (config.trustProxy) {
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (fwd) return fwd;
    }
    return req.socket.remoteAddress || '';
  };

  function limit(limiter, ctx) {
    const r = limiter(ctx.ip);
    if (!r.allowed) throw new HttpError(429, 'Too many requests. Please slow down.', { retryAfter: r.retryAfter });
  }

  function requireUser(ctx, adminOnly) {
    const user = getSessionUser(db, ctx.cookies[COOKIE]);
    if (!user) throw new HttpError(401, 'Please sign in.');
    if (user.status !== 'active') throw new HttpError(403, 'This account has been suspended.');
    if (adminOnly && user.role !== 'admin') throw new HttpError(403, 'Admin access required.');
    return user;
  }

  const sessionCookie = (token, days) => serializeCookie(COOKIE, token, { maxAgeSeconds: Math.round(days * 86400), secure: config.production });

  // ---- pages ----------------------------------------------------------------------------------
  const page = (res) => sendFile(res, config.frontendFile, 'text/html; charset=utf-8', 'no-cache');
  router.add('GET', '/', ctx => page(ctx.res));
  router.add('GET', '/app', ctx => page(ctx.res));
  router.add('GET', '/support.js', ctx => sendFile(ctx.res, config.supportFile, 'text/javascript; charset=utf-8', 'no-cache'));
  router.add('GET', '/healthz', ctx => sendJson(ctx.res, 200, { ok: true }));

  // ---- API ------------------------------------------------------------------------------------
  router.add('GET', '/api/config', ctx => sendJson(ctx.res, 200, { googleClientId: config.googleClientId || null }));

  router.add('POST', '/api/auth/google', async ctx => {
    limit(authLimiter, ctx);
    if (!ctx.body || typeof ctx.body.credential !== 'string') throw new HttpError(400, 'Missing Google credential.');
    const profile = await verifyGoogle(ctx.body.credential);
    const user = upsertGoogleUser(db, profile, config.adminEmails, ctx.ip);
    if (user.status !== 'active') {
      audit(db, { userId: user.id, actorEmail: user.email, action: 'login.blocked', detail: 'suspended', ip: ctx.ip });
      throw new HttpError(403, 'This account has been suspended. Contact the administrator.');
    }
    const token = createSession(db, user.id, ctx.req.headers['user-agent'], config.sessionDays);
    audit(db, { userId: user.id, actorEmail: user.email, action: 'login', ip: ctx.ip });
    sendJson(ctx.res, 200, { user: publicUser(user) }, { 'Set-Cookie': sessionCookie(token, config.sessionDays) });
  });

  router.add('POST', '/api/auth/logout', ctx => {
    destroySession(db, ctx.cookies[COOKIE]);
    sendJson(ctx.res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  });

  router.add('GET', '/api/me', ctx => sendJson(ctx.res, 200, { user: publicUser(requireUser(ctx)) }));

  router.add('GET', '/api/data', ctx => {
    const user = requireUser(ctx);
    sendJson(ctx.res, 200, { data: readSnapshot(db, user.id) });
  });

  router.add('PUT', '/api/data', ctx => {
    const user = requireUser(ctx);
    limit(writeLimiter, ctx);
    const counts = writeSnapshot(db, user.id, ctx.body);
    sendJson(ctx.res, 200, Object.assign({ ok: true, savedAt: new Date().toISOString() }, counts));
  });

  router.add('GET', '/api/public/invoices/:token', ctx => {
    limit(publicLimiter, ctx);
    sendJson(ctx.res, 200, publicApi.getPublicInvoice(db, ctx.params.token), { 'Cache-Control': 'no-store' });
  });

  router.add('POST', '/api/public/invoices/:token/report-paid', ctx => {
    limit(publicLimiter, ctx);
    sendJson(ctx.res, 200, publicApi.reportPaid(db, ctx.params.token, ctx.ip));
  });

  router.add('GET', '/api/admin/stats', ctx => {
    requireUser(ctx, true);
    sendJson(ctx.res, 200, { stats: admin.stats(db) });
  });
  router.add('GET', '/api/admin/users', ctx => {
    requireUser(ctx, true);
    sendJson(ctx.res, 200, { users: admin.listUsers(db) });
  });
  router.add('GET', '/api/admin/users/:id', ctx => {
    requireUser(ctx, true);
    sendJson(ctx.res, 200, admin.userDetail(db, Number(ctx.params.id)));
  });
  router.add('PATCH', '/api/admin/users/:id', ctx => {
    const actor = requireUser(ctx, true);
    sendJson(ctx.res, 200, admin.updateUser(db, config, actor, Number(ctx.params.id), ctx.body, ctx.ip));
  });
  router.add('GET', '/api/admin/activity', ctx => {
    requireUser(ctx, true);
    sendJson(ctx.res, 200, { activity: admin.activity(db, ctx.query.get('limit')) });
  });

  // ---- request pipeline -----------------------------------------------------------------------
  function checkOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return; // not a browser cross-site request
    let host;
    try { host = new URL(origin).host; } catch (_) { throw new HttpError(403, 'Bad origin.'); }
    const allowed = [req.headers.host];
    if (config.appOrigin) { try { allowed.push(new URL(config.appOrigin).host); } catch (_) { /* ignore bad APP_ORIGIN */ } }
    if (!allowed.includes(host)) throw new HttpError(403, 'Cross-origin request blocked.');
  }

  return async function handler(req, res) {
    const started = Date.now();
    try {
      let url;
      try { url = new URL(req.url, 'http://localhost'); } catch (_) { throw new HttpError(400, 'Bad URL'); }
      const route = router.match(req.method === 'HEAD' ? 'GET' : req.method, url.pathname);
      if (!route.handler) throw new HttpError(route.pathMatched ? 405 : 404, route.pathMatched ? 'Method not allowed' : 'Not found');

      const unsafe = req.method !== 'GET' && req.method !== 'HEAD';
      if (unsafe) checkOrigin(req);
      const body = unsafe ? await readJson(req, BODY_LIMIT) : undefined;
      const ctx = { req, res, params: route.params, query: url.searchParams, body, cookies: parseCookies(req.headers.cookie), ip: clientIp(req) };
      await route.handler(ctx);
    } catch (err) {
      if (err instanceof HttpError) {
        const headers = err.extra && err.extra.retryAfter ? { 'Retry-After': String(err.extra.retryAfter) } : undefined;
        if (!res.headersSent) sendJson(res, err.status, { error: err.message }, headers);
      } else {
        log('error', req.method, req.url, err && err.stack || err);
        if (!res.headersSent) sendJson(res, 500, { error: 'Something went wrong on our side. Please try again.' });
      }
    } finally {
      log('access', req.method, req.url, res.statusCode, (Date.now() - started) + 'ms');
    }
  };
}

module.exports = { createApp };

'use strict';
const crypto = require('node:crypto');
const { HttpError } = require('./http');
const { nowIso, tx } = require('./db');

const COOKIE = 'bb_session';

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function publicUser(u) {
  return { id: u.id, email: u.email, name: u.name, picture: u.picture, role: u.role };
}

function audit(db, { userId = null, actorEmail = '', action, detail = '', ip = '' }) {
  db.prepare('INSERT INTO audit_log (user_id, actor_email, action, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(userId, actorEmail, action, String(detail).slice(0, 500), ip, nowIso());
}

// Finds or creates the user for a verified Google identity. People listed in ADMIN_EMAILS are
// always admins; nobody else can become one except through the admin dashboard.
function upsertGoogleUser(db, profile, adminEmails, ip) {
  return tx(db, () => {
    const now = nowIso();
    const isRootAdmin = adminEmails.includes(profile.email);
    let user = db.prepare('SELECT * FROM users WHERE google_sub = ?').get(profile.sub);
    if (!user) {
      const clash = db.prepare('SELECT id FROM users WHERE email = ?').get(profile.email);
      if (clash) throw new HttpError(409, 'That email is already registered to a different Google account.');
      const { lastInsertRowid } = db.prepare(
        'INSERT INTO users (google_sub, email, name, picture, role, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(profile.sub, profile.email, profile.name, profile.picture, isRootAdmin ? 'admin' : 'user', now, now);
      db.prepare('INSERT INTO businesses (user_id, name, email, updated_at) VALUES (?, ?, ?, ?)')
        .run(lastInsertRowid, '', profile.email, now);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(lastInsertRowid);
      audit(db, { userId: user.id, actorEmail: user.email, action: 'user.signup', ip });
    } else {
      const role = isRootAdmin ? 'admin' : user.role;
      db.prepare('UPDATE users SET email = ?, name = ?, picture = ?, role = ?, last_login_at = ? WHERE id = ?')
        .run(profile.email, profile.name || user.name, profile.picture || user.picture, role, now, user.id);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    }
    return user;
  });
}

function createSession(db, userId, userAgent, days) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(new Date(now).toISOString());
  db.prepare('INSERT INTO sessions (user_id, token_hash, user_agent, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run(userId, sha256(token), String(userAgent || '').slice(0, 300), new Date(now).toISOString(), new Date(now + days * 86400000).toISOString());
  return token;
}

function getSessionUser(db, token) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;
  return db.prepare(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  ).get(sha256(token), nowIso()) || null;
}

function destroySession(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

module.exports = { COOKIE, publicUser, audit, upsertGoogleUser, createSession, getSessionUser, destroySession };

'use strict';
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function list(value) {
  return String(value || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  return {
    root: ROOT,
    production,
    port: env.PORT === undefined || env.PORT === '' ? 3000 : Number(env.PORT),
    host: env.HOST || (production ? '0.0.0.0' : '127.0.0.1'),
    dbPath: env.DATABASE_PATH ? path.resolve(ROOT, env.DATABASE_PATH) : path.join(ROOT, 'data', 'bluebill.db'),
    googleClientId: (env.GOOGLE_CLIENT_ID || '').trim(),
    adminEmails: list(env.ADMIN_EMAILS),
    trustProxy: env.TRUST_PROXY === '1' || env.TRUST_PROXY === 'true',
    appOrigin: (env.APP_ORIGIN || '').trim(),
    sessionDays: 30,
    frontendFile: path.join(ROOT, 'Bluebill v2.dc.html'),
    supportFile: path.join(ROOT, 'support.js')
  };
}

module.exports = { loadConfig };

'use strict';
const http = require('node:http');
const path = require('node:path');

try { process.loadEnvFile(path.join(__dirname, '..', '.env')); }
catch (err) { if (err.code !== 'ENOENT') throw err; }

const { loadConfig } = require('./config');
const { openDb } = require('./db');
const { createGoogleVerifier } = require('./google');
const { createApp } = require('./app');

const config = loadConfig();
const db = openDb(config.dbPath);
const verifyGoogle = createGoogleVerifier({ clientId: config.googleClientId });

const log = (kind, ...args) => {
  if (kind === 'error') console.error(new Date().toISOString(), ...args);
  else if (!config.production || process.env.LOG_REQUESTS) console.log(new Date().toISOString(), ...args);
};

const server = http.createServer(createApp({ db, config, verifyGoogle, log }));
server.listen(config.port, config.host, () => {
  console.log(`Bluebill running at http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
  console.log('Database: ' + config.dbPath);
  if (!config.googleClientId) console.warn('! GOOGLE_CLIENT_ID is not set: Google sign-in is disabled until you add it to .env (see SETUP.md).');
  if (!config.adminEmails.length) console.warn('! ADMIN_EMAILS is not set: nobody can open the admin dashboard.');
});

function shutdown() {
  server.close(() => { db.close(); process.exit(0); });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

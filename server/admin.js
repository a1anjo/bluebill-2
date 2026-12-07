'use strict';
const { HttpError } = require('./http');
const { audit } = require('./auth');
const { tx } = require('./db');

const days = n => new Date(Date.now() - n * 86400000).toISOString();

function stats(db) {
  const r = db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM users)                                  AS total_users,
       (SELECT COUNT(*) FROM users WHERE last_login_at >= ?)         AS active_30d,
       (SELECT COUNT(*) FROM users WHERE created_at >= ?)            AS new_7d,
       (SELECT COUNT(*) FROM users WHERE status = 'suspended')       AS suspended,
       (SELECT COUNT(*) FROM invoices)                               AS total_invoices,
       COALESCE((SELECT SUM(total) FROM invoice_totals WHERE status = 'paid'), 0) AS collected,
       COALESCE((SELECT SUM(total) FROM invoice_totals WHERE status = 'sent'), 0) AS outstanding`
  ).get(days(30), days(7));
  return {
    totalUsers: r.total_users, active30d: r.active_30d, new7d: r.new_7d, suspended: r.suspended,
    totalInvoices: r.total_invoices, totalCollected: r.collected, totalOutstanding: r.outstanding
  };
}

function listUsers(db) {
  return db.prepare(
    `SELECT u.id, u.email, u.name, u.picture, u.role, u.status, u.created_at, u.last_login_at,
            b.name AS business,
            (SELECT COUNT(*) FROM invoices  WHERE user_id = u.id) AS invoice_count,
            (SELECT COUNT(*) FROM customers WHERE user_id = u.id) AS customer_count,
            COALESCE((SELECT SUM(total) FROM invoice_totals WHERE user_id = u.id AND status = 'paid'), 0) AS collected,
            COALESCE((SELECT SUM(total) FROM invoice_totals WHERE user_id = u.id AND status = 'sent'), 0) AS outstanding
     FROM users u LEFT JOIN businesses b ON b.user_id = u.id
     ORDER BY u.created_at DESC
     LIMIT 1000`
  ).all().map(u => ({
    id: u.id, email: u.email, name: u.name, picture: u.picture, role: u.role, status: u.status,
    business: u.business || '', createdAt: u.created_at, lastLoginAt: u.last_login_at,
    invoiceCount: u.invoice_count, customerCount: u.customer_count, collected: u.collected, outstanding: u.outstanding
  }));
}

function userDetail(db, id) {
  const user = db.prepare('SELECT id, email, name, role, status, created_at, last_login_at FROM users WHERE id = ?').get(id);
  if (!user) throw new HttpError(404, 'User not found');
  const invoices = db.prepare(
    `SELECT i.number, i.cust_name, i.issued, i.due, i.status, t.total
     FROM invoices i JOIN invoice_totals t ON t.invoice_id = i.id
     WHERE i.user_id = ? ORDER BY i.issued DESC, i.id DESC LIMIT 100`
  ).all(id).map(i => ({ number: i.number, customer: i.cust_name, issued: i.issued, due: i.due, status: i.status, total: i.total }));
  const sessions = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?').get(id, new Date().toISOString()).n;
  return { user: { id: user.id, email: user.email, name: user.name, role: user.role, status: user.status, createdAt: user.created_at, lastLoginAt: user.last_login_at, activeSessions: sessions }, invoices };
}

function activity(db, limit) {
  const n = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  return db.prepare('SELECT id, user_id, actor_email, action, detail, created_at FROM audit_log ORDER BY id DESC LIMIT ?').all(n)
    .map(a => ({ id: a.id, userId: a.user_id, actor: a.actor_email, action: a.action, detail: a.detail, createdAt: a.created_at }));
}

// Role and status changes. An admin cannot edit their own account (so the last admin can never lock
// themselves out), and ADMIN_EMAILS accounts are permanent admins.
function updateUser(db, config, actor, targetId, body, ip) {
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Nothing to update');
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
  if (!target) throw new HttpError(404, 'User not found');
  if (target.id === actor.id) throw new HttpError(400, "You can't change your own role or status.");
  const role = body.role === undefined ? target.role : body.role;
  const status = body.status === undefined ? target.status : body.status;
  if (!['user', 'admin'].includes(role) || !['active', 'suspended'].includes(status)) throw new HttpError(400, 'Invalid role or status');
  if (config.adminEmails.includes(target.email) && (role !== 'admin' || status !== 'active')) {
    throw new HttpError(400, 'This account is listed in ADMIN_EMAILS. Remove it from the server configuration first.');
  }
  tx(db, () => {
    db.prepare('UPDATE users SET role = ?, status = ? WHERE id = ?').run(role, status, target.id);
    if (status === 'suspended') db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    if (role !== target.role) audit(db, { userId: actor.id, actorEmail: actor.email, action: 'admin.role', detail: `${target.email}: ${target.role} -> ${role}`, ip });
    if (status !== target.status) audit(db, { userId: actor.id, actorEmail: actor.email, action: 'admin.status', detail: `${target.email}: ${target.status} -> ${status}`, ip });
  });
  return { id: target.id, role, status };
}

module.exports = { stats, listUsers, userDetail, activity, updateUser };

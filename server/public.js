'use strict';
const { HttpError } = require('./http');
const { audit } = require('./auth');

const TOKEN = /^[A-Za-z0-9_-]{22,64}$/;

function find(db, token) {
  if (!TOKEN.test(token)) throw new HttpError(404, 'Invoice not found');
  const inv = db.prepare('SELECT * FROM invoices WHERE public_token = ?').get(token);
  // Drafts are private until the owner sends them.
  if (!inv || inv.status === 'draft') throw new HttpError(404, 'Invoice not found');
  return inv;
}

// What a customer opening a payment link may see: that one invoice and the seller's payment details,
// nothing else about either side.
function getPublicInvoice(db, token) {
  const inv = find(db, token);
  const b = db.prepare('SELECT * FROM businesses WHERE user_id = ?').get(inv.user_id);
  const items = db.prepare('SELECT name, description, qty, rate FROM invoice_items WHERE invoice_id = ? ORDER BY position').all(inv.id)
    .map(it => ({ name: it.name, desc: it.description, qty: it.qty, rate: it.rate }));
  const notes = db.prepare('SELECT label, value FROM business_notes WHERE user_id = ? ORDER BY position').all(inv.user_id)
    .map(n => ({ label: n.label, value: n.value }));
  return {
    invoice: {
      id: inv.public_token, publicToken: inv.public_token, number: inv.number, issued: inv.issued, due: inv.due,
      tax: inv.tax_rate, status: inv.status, paidOn: inv.paid_on, payReported: !!inv.pay_reported, items,
      customerId: null, customerSnapshot: { name: inv.cust_name, contact: inv.cust_contact, email: '', phone: '', addr: '', gstin: '' }
    },
    settings: {
      business: b.name, mark: b.mark, upi: b.upi, accName: b.account_name, accNo: b.account_number, ifsc: b.ifsc,
      phone: b.phone, email: b.email, footer: b.footer, extras: notes
    }
  };
}

function reportPaid(db, token, ip) {
  const inv = find(db, token);
  if (inv.status === 'sent' && !inv.pay_reported) {
    db.prepare('UPDATE invoices SET pay_reported = 1 WHERE id = ?').run(inv.id);
    audit(db, { userId: inv.user_id, action: 'invoice.reported_paid', detail: 'Invoice ' + inv.number, ip });
  }
  return { ok: true };
}

module.exports = { getPublicInvoice, reportPaid };

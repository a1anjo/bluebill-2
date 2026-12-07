'use strict';
// The browser works with one JSON document per account: { settings, customers, invoices, expenses }.
// This module is the only place that translates it to and from the relational tables.
//   readSnapshot  - assembles the document from the tables
//   writeSnapshot - validates the document, then reconciles the tables to match it in ONE transaction
//                   (rows that changed are upserted, rows that disappeared are deleted)
const crypto = require('node:crypto');
const { HttpError } = require('./http');
const { tx, nowIso } = require('./db');

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN = /^[A-Za-z0-9_-]{22,64}$/;
const FILED_KEY = /^(\d{4}-\d{2}):(GSTR-1|GSTR-3B)$/;
const STATUSES = ['draft', 'sent', 'paid'];
const RECUR = ['Weekly', 'Monthly', 'Quarterly', 'Yearly'];
const LIMITS = { customers: 5000, invoices: 20000, items: 500, expenses: 50000, notes: 50, logoChars: 400000 };

const bad = message => new HttpError(400, message);
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function text(value, max, field) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' && typeof value !== 'number') throw bad(field + ' must be text.');
  const s = String(value);
  if (s.length > max) throw bad(field + ' is too long.');
  return s;
}

// The browser keeps numbers typed into inputs as strings ("3", "", "abc"); treat anything non-numeric as 0.
function amount(value, field) {
  if (value === undefined || value === null || value === '') return 0;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  if (Math.abs(n) > 1e12) throw bad(field + ' is out of range.');
  return n;
}

function percent(value, field, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw bad(field + ' must be between 0 and 100.');
  return n;
}

function date(value, field) {
  if (typeof value !== 'string' || !DATE.test(value) || Number.isNaN(Date.parse(value + 'T00:00:00Z'))) throw bad(field + ' must be a valid date.');
  return value;
}

function clientId(value, field) {
  if ((typeof value !== 'string' && typeof value !== 'number') || String(value).length < 1 || String(value).length > 64) throw bad(field + ' is missing an id.');
  return String(value);
}

function list(value, max, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw bad(field + ' must be a list.');
  if (value.length > max) throw bad('Too many ' + field + '.');
  return value;
}

function normalizeSettings(s) {
  if (!isObject(s)) throw bad('settings is missing.');
  const logo = text(s.logo, LIMITS.logoChars, 'Logo');
  if (logo && !/^data:image\/(png|jpe?g|gif|webp|svg\+xml);/i.test(logo)) throw bad('Logo must be an image.');
  const next = Math.floor(Number(s.next));
  const filed = [];
  if (isObject(s.filed)) {
    for (const key of Object.keys(s.filed)) {
      const m = FILED_KEY.exec(key);
      if (m && s.filed[key]) filed.push({ period: m[1], type: m[2] });
    }
  }
  return {
    name: text(s.business, 200, 'Business name'),
    address: text(s.addr, 1000, 'Address'),
    email: text(s.email, 200, 'Email'),
    phone: text(s.phone, 50, 'Phone'),
    footer: text(s.footer, 1000, 'Footer'),
    upi: text(s.upi, 100, 'UPI id'),
    accountName: text(s.accName, 200, 'Account name'),
    accountNumber: text(s.accNo, 50, 'Account number'),
    ifsc: text(s.ifsc, 20, 'IFSC'),
    gstin: text(s.gstin, 20, 'GSTIN'),
    logo,
    mark: text(s.mark, 60, 'Brand mark'),
    template: text(s.template, 30, 'Template'),
    defaultTax: percent(s.tax, 'Default tax', 18),
    prefix: text(s.prefix, 30, 'Invoice prefix') || 'INV',
    next: Number.isFinite(next) && next >= 1 ? next : 1,
    notes: list(s.extras, LIMITS.notes, 'notes').map(n => ({
      label: text(isObject(n) ? n.label : '', 200, 'Note label'),
      value: text(isObject(n) ? n.value : '', 5000, 'Note text')
    })),
    filed
  };
}

function normalizeCustomers(raw) {
  const seen = new Set();
  const out = [];
  list(raw, LIMITS.customers, 'customers').forEach(c => {
    if (!isObject(c)) throw bad('A customer is malformed.');
    if (c.transient) return; // one-off customers live only on their invoice snapshot
    const id = clientId(c.id, 'A customer');
    if (seen.has(id)) throw bad('Duplicate customer id.');
    seen.add(id);
    out.push({
      id,
      name: text(c.name, 200, 'Customer name'), contact: text(c.contact, 200, 'Customer contact'),
      email: text(c.email, 200, 'Customer email'), phone: text(c.phone, 50, 'Customer phone'),
      address: text(c.addr, 1000, 'Customer address'), gstin: text(c.gstin, 20, 'Customer GSTIN')
    });
  });
  return out;
}

function normalizeInvoices(raw, customerIds) {
  const ids = new Set();
  const numbers = new Set();
  const tokens = new Set();
  return list(raw, LIMITS.invoices, 'invoices').map(i => {
    if (!isObject(i)) throw bad('An invoice is malformed.');
    const id = clientId(i.id, 'An invoice');
    if (ids.has(id)) throw bad('Duplicate invoice id.');
    ids.add(id);
    const number = text(i.number, 60, 'Invoice number').trim();
    if (!number) throw bad('Every invoice needs a number.');
    if (numbers.has(number)) throw bad('Invoice number ' + number + ' is used twice.');
    numbers.add(number);
    if (typeof i.publicToken !== 'string' || !TOKEN.test(i.publicToken)) throw bad('Invoice ' + number + ' is missing its payment link token.');
    if (tokens.has(i.publicToken)) throw bad('Duplicate payment link token.');
    tokens.add(i.publicToken);
    if (!STATUSES.includes(i.status)) throw bad('Invoice ' + number + ' has an unknown status.');
    const snap = isObject(i.customerSnapshot) ? i.customerSnapshot : {};
    let recurring = null;
    if (i.recurring) {
      if (!isObject(i.recurring) || !RECUR.includes(i.recurring.every)) throw bad('Invoice ' + number + ' has an invalid repeat schedule.');
      recurring = { every: i.recurring.every, next: date(i.recurring.next, 'Next repeat date') };
    }
    const items = list(i.items, LIMITS.items, 'line items').map((it, n) => {
      if (!isObject(it)) throw bad('A line item is malformed.');
      return {
        name: text(it.name, 300, 'Item name'), description: text(it.desc, 1000, 'Item description'),
        qty: amount(it.qty, 'Quantity'), rate: amount(it.rate, 'Rate')
      };
    });
    const customerClientId = typeof i.customerId === 'string' && customerIds.has(i.customerId) ? i.customerId : null;
    return {
      id, number, token: i.publicToken, customerClientId,
      issued: date(i.issued, 'Invoice ' + number + ' issue date'), due: date(i.due, 'Invoice ' + number + ' due date'),
      tax: percent(i.tax, 'Invoice tax', 0), status: i.status,
      paidOn: i.paidOn ? date(i.paidOn, 'Paid-on date') : null,
      style: text(i.style, 30, 'Invoice style'), payReported: i.payReported ? 1 : 0, recurring,
      snapshot: {
        name: text(snap.name, 200, 'Customer name'), contact: text(snap.contact, 200, 'Customer contact'),
        email: text(snap.email, 200, 'Customer email'), phone: text(snap.phone, 50, 'Customer phone'),
        address: text(snap.addr, 1000, 'Customer address'), gstin: text(snap.gstin, 20, 'Customer GSTIN')
      },
      items
    };
  });
}

function normalizeExpenses(raw) {
  const seen = new Set();
  return list(raw, LIMITS.expenses, 'expenses').map(e => {
    if (!isObject(e)) throw bad('An expense is malformed.');
    const id = clientId(e.id, 'An expense');
    if (seen.has(id)) throw bad('Duplicate expense id.');
    seen.add(id);
    return {
      id, date: date(e.date, 'Expense date'), category: text(e.cat, 50, 'Expense category'),
      name: text(e.name, 300, 'Expense name'), amount: amount(e.amount, 'Expense amount'), gst: amount(e.gst, 'Expense GST')
    };
  });
}

function normalize(input) {
  if (!isObject(input)) throw bad('Request body must be a JSON object.');
  const settings = normalizeSettings(input.settings);
  const customers = normalizeCustomers(input.customers);
  const invoices = normalizeInvoices(input.invoices, new Set(customers.map(c => c.id)));
  return { settings, customers, invoices, expenses: normalizeExpenses(input.expenses) };
}

const hashOf = value => crypto.createHash('sha1').update(JSON.stringify(value)).digest('hex');

// ---------------------------------------------------------------------------------------------

function writeSnapshot(db, userId, input) {
  const snap = normalize(input);
  const now = nowIso();

  return tx(db, () => {
    const s = snap.settings;
    db.prepare(
      `INSERT INTO businesses (user_id, name, address, email, phone, footer, upi, account_name, account_number, ifsc, gstin,
                               logo, mark, template, default_tax, invoice_prefix, next_number, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, address = excluded.address, email = excluded.email,
         phone = excluded.phone, footer = excluded.footer, upi = excluded.upi, account_name = excluded.account_name,
         account_number = excluded.account_number, ifsc = excluded.ifsc, gstin = excluded.gstin, logo = excluded.logo,
         mark = excluded.mark, template = excluded.template, default_tax = excluded.default_tax,
         invoice_prefix = excluded.invoice_prefix, next_number = excluded.next_number, updated_at = excluded.updated_at`
    ).run(userId, s.name, s.address, s.email, s.phone, s.footer, s.upi, s.accountName, s.accountNumber, s.ifsc, s.gstin,
      s.logo, s.mark, s.template, s.defaultTax, s.prefix, s.next, now);

    db.prepare('DELETE FROM business_notes WHERE user_id = ?').run(userId);
    const addNote = db.prepare('INSERT INTO business_notes (user_id, position, label, value) VALUES (?, ?, ?, ?)');
    s.notes.forEach((n, i) => addNote.run(userId, i, n.label, n.value));

    db.prepare('DELETE FROM gst_filings WHERE user_id = ?').run(userId);
    const addFiling = db.prepare('INSERT OR IGNORE INTO gst_filings (user_id, period, return_type) VALUES (?, ?, ?)');
    s.filed.forEach(f => addFiling.run(userId, f.period, f.type));

    // customers
    const customerRows = new Map(db.prepare('SELECT id, client_id FROM customers WHERE user_id = ?').all(userId).map(r => [r.client_id, r.id]));
    const keepCustomers = new Set(snap.customers.map(c => c.id));
    for (const [cid, rowId] of customerRows) {
      if (!keepCustomers.has(cid)) { db.prepare('DELETE FROM customers WHERE id = ?').run(rowId); customerRows.delete(cid); }
    }
    const upsertCustomer = db.prepare(
      `INSERT INTO customers (user_id, client_id, name, contact, email, phone, address, gstin, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, client_id) DO UPDATE SET name = excluded.name, contact = excluded.contact, email = excluded.email,
         phone = excluded.phone, address = excluded.address, gstin = excluded.gstin
       RETURNING id`);
    snap.customers.forEach(c => {
      customerRows.set(c.id, upsertCustomer.get(userId, c.id, c.name, c.contact, c.email, c.phone, c.address, c.gstin, now).id);
    });

    // invoices
    const existing = new Map(db.prepare('SELECT id, client_id, number, content_hash FROM invoices WHERE user_id = ?').all(userId).map(r => [r.client_id, r]));
    const keepInvoices = new Set(snap.invoices.map(i => i.id));
    for (const [cid, row] of existing) {
      if (!keepInvoices.has(cid)) { db.prepare('DELETE FROM invoices WHERE id = ?').run(row.id); existing.delete(cid); }
    }
    // Park renumbered invoices on a temporary number first so two invoices can swap numbers in one save.
    snap.invoices.forEach(inv => {
      const row = existing.get(inv.id);
      if (row && row.number !== inv.number) db.prepare('UPDATE invoices SET number = ? WHERE id = ?').run('~' + row.id, row.id);
    });

    const upsertInvoice = db.prepare(
      `INSERT INTO invoices (user_id, client_id, public_token, customer_id, number, issued, due, tax_rate, status, paid_on, style,
                             pay_reported, recur_every, recur_next, cust_name, cust_contact, cust_email, cust_phone, cust_address,
                             cust_gstin, content_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, client_id) DO UPDATE SET customer_id = excluded.customer_id, number = excluded.number,
         issued = excluded.issued, due = excluded.due, tax_rate = excluded.tax_rate, status = excluded.status,
         paid_on = excluded.paid_on, style = excluded.style,
         pay_reported = MAX(invoices.pay_reported, excluded.pay_reported),
         recur_every = excluded.recur_every, recur_next = excluded.recur_next, cust_name = excluded.cust_name,
         cust_contact = excluded.cust_contact, cust_email = excluded.cust_email, cust_phone = excluded.cust_phone,
         cust_address = excluded.cust_address, cust_gstin = excluded.cust_gstin, content_hash = excluded.content_hash,
         updated_at = excluded.updated_at
       RETURNING id`);
    const clearItems = db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?');
    const addItem = db.prepare('INSERT INTO invoice_items (invoice_id, position, name, description, qty, rate) VALUES (?, ?, ?, ?, ?, ?)');

    snap.invoices.forEach(inv => {
      const customerRowId = inv.customerClientId ? customerRows.get(inv.customerClientId) || null : null;
      const hash = hashOf([inv, customerRowId]);
      const row = existing.get(inv.id);
      if (row && row.content_hash === hash) {
        if (row.number !== inv.number) db.prepare('UPDATE invoices SET number = ? WHERE id = ?').run(inv.number, row.id);
        return;
      }
      let invoiceId;
      try {
        invoiceId = upsertInvoice.get(userId, inv.id, inv.token, customerRowId, inv.number, inv.issued, inv.due, inv.tax,
          inv.status, inv.paidOn, inv.style, inv.payReported, inv.recurring ? inv.recurring.every : null,
          inv.recurring ? inv.recurring.next : null, inv.snapshot.name, inv.snapshot.contact, inv.snapshot.email,
          inv.snapshot.phone, inv.snapshot.address, inv.snapshot.gstin, hash, now, now).id;
      } catch (err) {
        if (/UNIQUE constraint failed: invoices\.public_token/.test(String(err.message))) throw new HttpError(409, 'Invoice ' + inv.number + ' has a payment link that is already in use. Duplicate the invoice to get a new one.');
        if (/UNIQUE constraint failed: invoices\.user_id, invoices\.number/.test(String(err.message))) throw new HttpError(409, 'Invoice number ' + inv.number + ' is already used.');
        throw err;
      }
      clearItems.run(invoiceId);
      inv.items.forEach((it, n) => addItem.run(invoiceId, n, it.name, it.description, it.qty, it.rate));
    });

    // expenses
    const expenseRows = new Map(db.prepare('SELECT id, client_id FROM expenses WHERE user_id = ?').all(userId).map(r => [r.client_id, r.id]));
    const keepExpenses = new Set(snap.expenses.map(e => e.id));
    for (const [cid, rowId] of expenseRows) if (!keepExpenses.has(cid)) db.prepare('DELETE FROM expenses WHERE id = ?').run(rowId);
    const upsertExpense = db.prepare(
      `INSERT INTO expenses (user_id, client_id, date, category, name, amount, gst) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, client_id) DO UPDATE SET date = excluded.date, category = excluded.category, name = excluded.name,
         amount = excluded.amount, gst = excluded.gst`);
    snap.expenses.forEach(e => upsertExpense.run(userId, e.id, e.date, e.category, e.name, e.amount, e.gst));

    return { invoices: snap.invoices.length, customers: snap.customers.length, expenses: snap.expenses.length };
  });
}

function readSnapshot(db, userId) {
  const b = db.prepare('SELECT * FROM businesses WHERE user_id = ?').get(userId);
  if (!b) throw new HttpError(404, 'Account has no business profile.');
  const extras = db.prepare('SELECT label, value FROM business_notes WHERE user_id = ? ORDER BY position').all(userId)
    .map(n => ({ label: n.label, value: n.value }));
  const filed = {};
  db.prepare('SELECT period, return_type FROM gst_filings WHERE user_id = ?').all(userId)
    .forEach(f => { filed[f.period + ':' + f.return_type] = true; });

  const customerRows = db.prepare('SELECT * FROM customers WHERE user_id = ? ORDER BY id').all(userId);
  const clientIdOf = new Map(customerRows.map(c => [c.id, c.client_id]));

  const itemsByInvoice = new Map();
  db.prepare(
    `SELECT it.* FROM invoice_items it JOIN invoices i ON i.id = it.invoice_id
     WHERE i.user_id = ? ORDER BY it.invoice_id, it.position`
  ).all(userId).forEach(it => {
    if (!itemsByInvoice.has(it.invoice_id)) itemsByInvoice.set(it.invoice_id, []);
    itemsByInvoice.get(it.invoice_id).push({ name: it.name, desc: it.description, qty: it.qty, rate: it.rate });
  });

  const invoices = db.prepare('SELECT * FROM invoices WHERE user_id = ? ORDER BY id DESC').all(userId).map(i => ({
    id: i.client_id,
    publicToken: i.public_token,
    number: i.number,
    customerId: i.customer_id ? clientIdOf.get(i.customer_id) : 'tmp-' + i.client_id,
    issued: i.issued, due: i.due, tax: i.tax_rate, status: i.status, paidOn: i.paid_on,
    style: i.style || undefined,
    payReported: !!i.pay_reported,
    recurring: i.recur_every ? { every: i.recur_every, next: i.recur_next } : null,
    items: itemsByInvoice.get(i.id) || [],
    customerSnapshot: { name: i.cust_name, contact: i.cust_contact, email: i.cust_email, phone: i.cust_phone, addr: i.cust_address, gstin: i.cust_gstin }
  }));

  return {
    settings: {
      business: b.name, addr: b.address, email: b.email, phone: b.phone, footer: b.footer, upi: b.upi,
      accName: b.account_name, accNo: b.account_number, ifsc: b.ifsc, gstin: b.gstin, logo: b.logo, mark: b.mark,
      template: b.template, tax: b.default_tax, prefix: b.invoice_prefix, next: b.next_number, extras, filed
    },
    customers: customerRows.map(c => ({
      id: c.client_id, name: c.name, contact: c.contact, email: c.email, phone: c.phone, addr: c.address, gstin: c.gstin
    })),
    invoices,
    expenses: db.prepare('SELECT * FROM expenses WHERE user_id = ? ORDER BY date DESC, id DESC').all(userId).map(e => ({
      id: e.client_id, date: e.date, cat: e.category, name: e.name, amount: e.amount, gst: e.gst
    }))
  };
}

module.exports = { readSnapshot, writeSnapshot, normalize };

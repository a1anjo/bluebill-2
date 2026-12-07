-- Bluebill relational schema (SQLite). Written in portable SQL: moving to PostgreSQL later means
-- swapping INTEGER PRIMARY KEY AUTOINCREMENT for BIGINT GENERATED ... AS IDENTITY, REAL for NUMERIC(14,2),
-- and TEXT timestamps for TIMESTAMPTZ. Every table that holds customer data hangs off users(id)
-- with ON DELETE CASCADE, so deleting a user removes everything they own.

CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  google_sub    TEXT NOT NULL UNIQUE,                       -- Google's stable account id
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name          TEXT NOT NULL DEFAULT '',
  picture       TEXT NOT NULL DEFAULT '',
  role          TEXT NOT NULL DEFAULT 'user'   CHECK (role IN ('user', 'admin')),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_login_at TEXT
);

-- Server-side sessions. Only a SHA-256 of the cookie token is stored, so a leaked database
-- cannot be used to impersonate anyone.
CREATE TABLE sessions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

-- One business profile per user (the seller's details printed on every invoice).
CREATE TABLE businesses (
  user_id        INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name           TEXT NOT NULL DEFAULT '',
  address        TEXT NOT NULL DEFAULT '',
  email          TEXT NOT NULL DEFAULT '',
  phone          TEXT NOT NULL DEFAULT '',
  footer         TEXT NOT NULL DEFAULT '',
  upi            TEXT NOT NULL DEFAULT '',
  account_name   TEXT NOT NULL DEFAULT '',
  account_number TEXT NOT NULL DEFAULT '',
  ifsc           TEXT NOT NULL DEFAULT '',
  gstin          TEXT NOT NULL DEFAULT '',
  logo           TEXT NOT NULL DEFAULT '',                   -- small data: URL
  mark           TEXT NOT NULL DEFAULT '',
  template       TEXT NOT NULL DEFAULT '',
  default_tax    REAL NOT NULL DEFAULT 18 CHECK (default_tax >= 0 AND default_tax <= 100),
  invoice_prefix TEXT NOT NULL DEFAULT 'INV',
  next_number    INTEGER NOT NULL DEFAULT 1 CHECK (next_number >= 1),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Extra blocks printed on invoices, e.g. "Terms & Conditions".
CREATE TABLE business_notes (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id  INTEGER NOT NULL REFERENCES businesses(user_id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  label    TEXT NOT NULL DEFAULT '',
  value    TEXT NOT NULL DEFAULT '',
  UNIQUE (user_id, position)
);

CREATE TABLE gst_filings (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period      TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  return_type TEXT NOT NULL CHECK (return_type IN ('GSTR-1', 'GSTR-3B')),
  PRIMARY KEY (user_id, period, return_type)
);

-- client_id is the id the browser generated; it is only unique per user.
CREATE TABLE customers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id  TEXT NOT NULL,
  name       TEXT NOT NULL DEFAULT '',
  contact    TEXT NOT NULL DEFAULT '',
  email      TEXT NOT NULL DEFAULT '',
  phone      TEXT NOT NULL DEFAULT '',
  address    TEXT NOT NULL DEFAULT '',
  gstin      TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (user_id, client_id)
);
CREATE INDEX idx_customers_user ON customers(user_id);

-- An invoice keeps a snapshot of the customer's details (cust_*) so that editing or deleting a
-- customer never rewrites history. customer_id is NULL for one-off customers that were never saved.
CREATE TABLE invoices (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id    TEXT NOT NULL,
  public_token TEXT NOT NULL UNIQUE,                         -- unguessable id used in the public payment link
  customer_id  INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  number       TEXT NOT NULL,
  issued       TEXT NOT NULL CHECK (issued GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  due          TEXT NOT NULL CHECK (due    GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  tax_rate     REAL NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  status       TEXT NOT NULL CHECK (status IN ('draft', 'sent', 'paid')),
  paid_on      TEXT CHECK (paid_on IS NULL OR paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  style        TEXT NOT NULL DEFAULT '',
  pay_reported INTEGER NOT NULL DEFAULT 0 CHECK (pay_reported IN (0, 1)),
  recur_every  TEXT CHECK (recur_every IS NULL OR recur_every IN ('Weekly', 'Monthly', 'Quarterly', 'Yearly')),
  recur_next   TEXT,
  cust_name    TEXT NOT NULL DEFAULT '',
  cust_contact TEXT NOT NULL DEFAULT '',
  cust_email   TEXT NOT NULL DEFAULT '',
  cust_phone   TEXT NOT NULL DEFAULT '',
  cust_address TEXT NOT NULL DEFAULT '',
  cust_gstin   TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',                     -- lets a save skip rows that did not change
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (user_id, client_id),
  UNIQUE (user_id, number),
  CHECK ((recur_every IS NULL) = (recur_next IS NULL))
);
CREATE INDEX idx_invoices_user_status ON invoices(user_id, status);
CREATE INDEX idx_invoices_user_issued ON invoices(user_id, issued);
CREATE INDEX idx_invoices_customer ON invoices(customer_id);

CREATE TABLE invoice_items (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id  INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  qty         REAL NOT NULL DEFAULT 0,
  rate        REAL NOT NULL DEFAULT 0,
  UNIQUE (invoice_id, position)
);

CREATE TABLE expenses (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  date      TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  category  TEXT NOT NULL DEFAULT '',
  name      TEXT NOT NULL DEFAULT '',
  amount    REAL NOT NULL DEFAULT 0,
  gst       REAL NOT NULL DEFAULT 0,
  UNIQUE (user_id, client_id)
);
CREATE INDEX idx_expenses_user_date ON expenses(user_id, date);

-- What happened and who did it: sign-ins, admin actions, customers reporting a payment.
CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_email TEXT NOT NULL DEFAULT '',
  action      TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  ip          TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_audit_created ON audit_log(created_at);

-- Per-invoice money, computed once in SQL so the admin dashboard and the app agree.
CREATE VIEW invoice_totals AS
SELECT i.id AS invoice_id,
       i.user_id,
       i.status,
       COALESCE(SUM(it.qty * it.rate), 0)                              AS subtotal,
       COALESCE(SUM(it.qty * it.rate), 0) * i.tax_rate / 100.0         AS tax_amount,
       COALESCE(SUM(it.qty * it.rate), 0) * (1 + i.tax_rate / 100.0)   AS total
FROM invoices i
LEFT JOIN invoice_items it ON it.invoice_id = i.id
GROUP BY i.id;

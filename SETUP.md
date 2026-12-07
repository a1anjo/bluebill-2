# Bluebill: setup

Bluebill is a JavaScript app end to end:

| Part | What it is |
|---|---|
| Frontend | `Bluebill v2.dc.html` + `support.js`, served by the Node server |
| Backend | Node.js (`server/`), no npm dependencies |
| Database | SQLite, a relational schema in `server/migrations/001_init.sql` |
| Sign-in | "Sign in with Google", verified on the server |

## 1. Install Node

You need **Node 22.13 or newer** (24 LTS recommended): <https://nodejs.org>. Check with `node --version`.
There is nothing else to install; `npm install` is not needed.

## 2. Create a Google sign-in client (about 5 minutes)

1. Open [Google Cloud Console, Credentials](https://console.cloud.google.com/apis/credentials) and create a project (free).
2. **OAuth consent screen**: choose *External*, app name "Bluebill", add your email. While the app is in *Testing*, only the
   Google accounts you list under **Test users** can sign in. Click **Publish app** when you want anyone to be able to sign in.
3. **Create credentials → OAuth client ID → Web application.**
4. Under **Authorized JavaScript origins** add every address the app is opened from:
   - `http://localhost` and `http://localhost:3000` (both, Google needs both for local testing)
   - your real address once deployed, e.g. `https://bluebill.yourdomain.com`
5. No redirect URI is needed. Copy the **Client ID** (ends in `.apps.googleusercontent.com`).

## 3. Configure and run

```bash
cp .env.example .env
# edit .env: set GOOGLE_CLIENT_ID and ADMIN_EMAILS
npm start
```

Open <http://localhost:3000>. The database is created on first start at `data/bluebill.db`.

- **Everyone else**: click *Sign in*, continue with Google. Each person gets their own private account and starts empty.
- **Admin login**: open `http://localhost:3000/#/admin`. Sign in with a Google account listed in `ADMIN_EMAILS`. The *Admin* tab then
  shows every account with joined/last-seen dates, invoice counts, collected and outstanding totals, plus recent activity
  (sign-ins, sign-ups, role changes, customers saying they paid). Admins can promote other people to admin, or suspend and
  reactivate accounts. Suspending signs the person out immediately.
- Accounts in `ADMIN_EMAILS` are permanent admins and cannot be demoted from the dashboard; admins cannot edit their own account.

Run the tests (they use an in-memory database and a fake Google, so they need no setup): `npm test`

## 4. Deploy (so everyone can use it)

Any host that runs Node and has a **persistent disk** works (a small VPS, Render, Railway, Fly.io with a volume).

- Set the same variables as `.env` in the host's dashboard, plus `NODE_ENV=production` (turns on Secure cookies, needs HTTPS),
  `DATABASE_PATH` pointing at the persistent disk, and `TRUST_PROXY=1` if the host puts a proxy in front of the app.
- Start command: `npm start`. Health check: `GET /healthz`.
- Add the live address to **Authorized JavaScript origins** in Google Cloud Console.
- **Back up the database file** (`DATABASE_PATH`, and the `-wal` / `-shm` files next to it, or use
  `sqlite3 bluebill.db ".backup backup.db"`). That file is all of your customers' data.

## How it works

- Sign-in: the browser gets a Google ID token; the server checks Google's signature, that it was issued for *your* client ID,
  that it has not expired and that the email is verified, then creates a session. The session is an `HttpOnly`,
  `SameSite=Lax` cookie; only a SHA-256 hash of it is stored. Google passwords never touch Bluebill.
- Data: each account's business profile, customers, invoices (with line items), expenses and GST filings are normal tables with
  foreign keys. Deleting a user deletes everything they own. The admin totals are computed in SQL from the `invoice_totals` view.
- Payment links (`/#/pay/<token>`) use a random 128-bit token, work without signing in, and expose only that one invoice and the
  seller's payment details. Drafts are never public.
- The server rejects cross-site writes (Origin check), limits request size and rate-limits sign-in and the public endpoints.

## Things to know

- **Saves send the whole account and the last save wins.** Fine for one person on one or two devices; two people editing the same
  account at the same moment will overwrite each other. The app reloads on tab focus to reduce this.
- **Admins can see every account's invoices.** Say so in your privacy policy and terms.
- **Payments are UPI links.** Bluebill does not see or confirm money arriving; "I have paid" is the customer's word, and the
  seller still marks the invoice paid.
- **SQLite runs on one server.** It handles a great many small accounts. To scale beyond one machine, move to PostgreSQL: the schema
  is written in portable SQL and all queries live in `server/*.js`.
- **Node's built-in SQLite is marked experimental** (a one-line warning is hidden by `npm start`). It is stable in practice; if you
  prefer the `better-sqlite3` package, only `server/db.js` and the `.run/.get/.all` calls need to change.

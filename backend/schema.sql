-- FarmLink database schema (Cloudflare D1 / SQLite)
-- Safe to run more than once on an empty or existing database of THIS version.

CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,
  email           TEXT NOT NULL UNIQUE,          -- always stored lower-case
  name            TEXT NOT NULL,
  phone           TEXT,
  password_hash   TEXT,                          -- NULL for Google-only accounts
  google_sub      TEXT UNIQUE,                   -- Google's permanent id for the account
  picture         TEXT,
  role            TEXT NOT NULL DEFAULT 'user',  -- 'user' or 'admin'. Only ever changed with SQL, never through the API.
  email_verified  INTEGER NOT NULL DEFAULT 0,
  totp_secret     TEXT,                          -- encrypted; see src/totp.js
  totp_enabled    INTEGER NOT NULL DEFAULT 0,
  totp_last_step  INTEGER NOT NULL DEFAULT 0,    -- stops a one-time code from being used twice
  terms_accepted_at INTEGER,                     -- when they agreed to the Terms, EULA and Privacy Policy
  terms_version   TEXT,                          -- which version of those documents they agreed to
  created_at      INTEGER NOT NULL               -- unix seconds
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,                   -- SHA-256 of the cookie value; the raw token is never stored
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS shops (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,   -- one shop per farmer
  name        TEXT NOT NULL,
  district    TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sells       TEXT NOT NULL DEFAULT '[]',        -- JSON array of what the farmer typed
  image_url   TEXT,
  hidden      INTEGER NOT NULL DEFAULT 0,        -- set by an admin to take a shop off the public site
  farm_verified INTEGER NOT NULL DEFAULT 0,      -- "Verified farm" badge: only an admin can switch it on, after checking the farm
  delivery_mode TEXT NOT NULL DEFAULT 'pickup',  -- 'pickup', 'delivery' or 'both'
  delivery_fee  REAL NOT NULL DEFAULT 0,         -- one flat fee per delivery
  delivery_areas TEXT NOT NULL DEFAULT '',       -- where the farmer delivers, in their own words
  payout_ecocash TEXT,                           -- PRIVATE: the EcoCash number FarmLink pays the farmer's earnings to
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shops_public ON shops(hidden, created_at);

CREATE TABLE IF NOT EXISTS listings (
  id          TEXT PRIMARY KEY,
  shop_id     TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  category    TEXT NOT NULL DEFAULT 'produce',
  price       TEXT NOT NULL,                     -- what the farmer sees: "5.5" or "Price on request"
  price_num   REAL,                              -- the same price as a number (NULL for "Price on request"), for sorting and filtering
  unit        TEXT NOT NULL,
  qty         TEXT NOT NULL DEFAULT '',
  stock       INTEGER CHECK (stock IS NULL OR stock >= 0),   -- how many are left, when the farmer typed a number (NULL = not counted)
  harvest_date TEXT,                             -- YYYY-MM-DD
  organic     INTEGER NOT NULL DEFAULT 0,
  bulk        INTEGER NOT NULL DEFAULT 0,        -- the farmer welcomes bulk orders
  description TEXT NOT NULL DEFAULT '',
  image_url   TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_listings_shop ON listings(shop_id);
CREATE INDEX IF NOT EXISTS idx_listings_category ON listings(category, created_at);
CREATE INDEX IF NOT EXISTS idx_listings_created ON listings(created_at);
CREATE INDEX IF NOT EXISTS idx_listings_price ON listings(price_num);

-- Photos. The image itself is kept either in R2 (if you switch it on, see the README) or, by default,
-- here in D1 as base64 text. Either way the rest of the site only ever holds the /api/images/<id> address.
CREATE TABLE IF NOT EXISTS images (
  id           TEXT PRIMARY KEY,
  owner_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL,
  storage      TEXT NOT NULL DEFAULT 'd1',       -- 'd1' or 'r2'
  data         TEXT,                             -- base64, only when storage = 'd1'
  bytes        INTEGER NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_images_owner ON images(owner_id);

-- A Google account that has been verified but hasn't finished the sign-up steps yet.
CREATE TABLE IF NOT EXISTS pending_google (
  token_hash TEXT PRIMARY KEY,
  sub        TEXT NOT NULL,
  email      TEXT NOT NULL,
  name       TEXT,
  picture    TEXT,
  expires_at INTEGER NOT NULL
);

-- One-time recovery codes for when someone loses their authenticator app. Only a keyed hash is stored.
CREATE TABLE IF NOT EXISTS recovery_codes (
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  PRIMARY KEY (user_id, code_hash)
);

-- Between "password was right" and "one-time code was right" a log-in waits here for up to 5 minutes.
CREATE TABLE IF NOT EXISTS login_challenges (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attempts   INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_challenges_expires ON login_challenges(expires_at);

-- Single-use links sent by email: kind is 'verify' (confirm an email address) or 'reset' (choose a new password).
CREATE TABLE IF NOT EXISTS email_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_tokens_user ON email_tokens(user_id, kind);

CREATE TABLE IF NOT EXISTS rate_limits (
  key          TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);

CREATE TABLE IF NOT EXISTS inquiries (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  phone      TEXT NOT NULL,
  message    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inquiries_created ON inquiries(created_at);

-- Everything an admin does is written here.
CREATE TABLE IF NOT EXISTS admin_log (
  id         TEXT PRIMARY KEY,
  admin_id   TEXT NOT NULL,
  action     TEXT NOT NULL,
  target     TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_log_created ON admin_log(created_at);

-- Complaints about a shop or product: copyright notices (see the DMCA / copyright policy page) and other reports.
CREATE TABLE IF NOT EXISTS reports (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,                      -- 'copyright' or 'other'
  name       TEXT NOT NULL,
  email      TEXT NOT NULL,
  url        TEXT NOT NULL,                      -- the page being reported
  details    TEXT NOT NULL,
  work       TEXT,                               -- copyright: what original work is claimed
  signature  TEXT,                               -- copyright: the typed signature
  statements INTEGER NOT NULL DEFAULT 0,         -- 1 = they ticked the good-faith and accuracy statements
  status     TEXT NOT NULL DEFAULT 'open',       -- 'open', 'actioned' or 'dismissed'
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at);

-- ---------- orders ----------
-- A checkout can contain products from several farms. It becomes ONE order (what the buyer sees, with one code)
-- made of one PART per farm (what each farmer sees and manages). Names and prices are copied into the order so
-- later edits or deletions of a product never change history.
CREATE TABLE IF NOT EXISTS orders (
  id              TEXT PRIMARY KEY,
  code            TEXT NOT NULL UNIQUE,          -- given to the buyer, e.g. FL-7K3Q9X
  buyer_name      TEXT NOT NULL,
  buyer_phone     TEXT NOT NULL,                 -- PRIVATE
  buyer_phone_key TEXT NOT NULL,                 -- last 9 digits, so 0771234567 and +263 77 123 4567 match
  buyer_email     TEXT,                          -- PRIVATE, optional
  delivery_method TEXT NOT NULL,                 -- 'pickup' or 'delivery'
  delivery_address TEXT,                         -- PRIVATE
  note            TEXT,
  payment_method  TEXT NOT NULL,                 -- 'cash' or 'ecocash' (paid directly; the farmer confirms it)
  total           REAL NOT NULL,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at);
CREATE INDEX IF NOT EXISTS idx_orders_lookup ON orders(code, buyer_phone_key);

CREATE TABLE IF NOT EXISTS order_parts (
  id             TEXT PRIMARY KEY,
  order_id       TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  shop_id        TEXT REFERENCES shops(id) ON DELETE SET NULL,   -- kept (as NULL) if the farm later deletes its account
  shop_name      TEXT NOT NULL,
  subtotal       REAL NOT NULL,
  delivery_fee   REAL NOT NULL DEFAULT 0,
  platform_fee   REAL NOT NULL DEFAULT 0,        -- FarmLink's share of the subtotal (PLATFORM_FEE_PERCENT)
  status         TEXT NOT NULL DEFAULT 'new',    -- new -> confirmed -> ready -> completed, or cancelled
  payment_status TEXT NOT NULL DEFAULT 'unpaid',  -- the farmer marks it 'paid' once the money has arrived
  payout_status  TEXT NOT NULL DEFAULT 'pending', -- 'paid_out' once FarmLink has sent the farmer their share
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_parts_shop ON order_parts(shop_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_parts_order ON order_parts(order_id);
CREATE INDEX IF NOT EXISTS idx_parts_payout ON order_parts(payout_status, payment_status, status);
CREATE INDEX IF NOT EXISTS idx_parts_created ON order_parts(created_at);

CREATE TABLE IF NOT EXISTS order_items (
  id         TEXT PRIMARY KEY,
  part_id    TEXT NOT NULL REFERENCES order_parts(id) ON DELETE CASCADE,
  listing_id TEXT,                               -- the product may be deleted later; the copy below stays
  name       TEXT NOT NULL,
  unit       TEXT NOT NULL,
  price      REAL NOT NULL,
  quantity   INTEGER NOT NULL,
  line_total REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_part ON order_items(part_id);

-- Reviews come only from real, completed orders: one per farm per order. There is no other way to write one.
CREATE TABLE IF NOT EXISTS reviews (
  id               TEXT PRIMARY KEY,
  shop_id          TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  part_id          TEXT NOT NULL UNIQUE REFERENCES order_parts(id) ON DELETE CASCADE,
  rating           INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment          TEXT NOT NULL DEFAULT '',
  buyer_first_name TEXT NOT NULL,
  hidden           INTEGER NOT NULL DEFAULT 0,   -- an admin can hide an abusive review
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reviews_shop ON reviews(shop_id, hidden, created_at);

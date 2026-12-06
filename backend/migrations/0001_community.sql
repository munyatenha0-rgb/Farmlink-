-- 0001: the FarmLink community (posts, follows, likes, reports).
-- This migration only ADDS tables. It never changes or removes anything in backend/schema.sql, so it is safe to run on a
-- live database and safe to run twice. People are never identified here: likes, follows and reports are keyed by a hash of a
-- random cookie on the visitor's own device (see backend/device.js), not by name, phone or account.

CREATE TABLE IF NOT EXISTS posts (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL DEFAULT 'farm' CHECK (kind IN ('farm', 'request')),   -- 'farm' = a farm's own post; 'request' = a buyer looking for produce
  shop_id       TEXT REFERENCES shops(id) ON DELETE CASCADE,                        -- always set for farm posts, NULL for buyer requests
  author_device TEXT,                                                               -- buyer requests only: hash of the device that sent it, so that device can withdraw it
  body          TEXT NOT NULL,
  image_url     TEXT,                                                               -- /api/images/<id>, same photo store as shops and products
  listing_id    TEXT REFERENCES listings(id) ON DELETE SET NULL,                    -- the product attached to the post (post stays if the product is deleted)
  category      TEXT,                                                               -- for the category filter
  district      TEXT,                                                               -- buyer requests only (farm posts use the farm's own district)
  contact_name  TEXT,                                                               -- buyer requests only
  contact_phone TEXT,                                                               -- buyer requests only. Shown (as a WhatsApp link) only after an admin approves the request
  status        TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'pending', 'review', 'hidden', 'removed')),
                                                                                    -- pending = buyer request waiting for approval; review = hidden automatically after reports; hidden/removed = by an admin
  like_count    INTEGER NOT NULL DEFAULT 0,
  report_count  INTEGER NOT NULL DEFAULT 0,                                         -- people (devices) who reported it
  expires_at    INTEGER,                                                            -- buyer requests stop showing after this (unix seconds)
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  reviewed_at   INTEGER                                                             -- when an admin last decided about it; only reports made after this count towards hiding it again
);
CREATE INDEX IF NOT EXISTS idx_posts_feed ON posts(status, created_at);
CREATE INDEX IF NOT EXISTS idx_posts_shop ON posts(shop_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_posts_device ON posts(author_device);

CREATE TABLE IF NOT EXISTS follows (
  device_hash TEXT NOT NULL,
  shop_id     TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (device_hash, shop_id)                                                -- one follow per device per farm: duplicates are impossible
);
CREATE INDEX IF NOT EXISTS idx_follows_shop ON follows(shop_id);

CREATE TABLE IF NOT EXISTS post_likes (
  post_id     TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  device_hash TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (post_id, device_hash)                                                -- one like per device per post: duplicates are impossible
);
CREATE INDEX IF NOT EXISTS idx_likes_device ON post_likes(device_hash, created_at);

CREATE TABLE IF NOT EXISTS post_reports (
  id          TEXT PRIMARY KEY,
  post_id     TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  device_hash TEXT NOT NULL,
  ip_hash     TEXT NOT NULL,
  reason      TEXT NOT NULL,
  details     TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  UNIQUE (post_id, device_hash)                                                     -- one report per device per post
);
CREATE INDEX IF NOT EXISTS idx_post_reports_post ON post_reports(post_id, created_at);

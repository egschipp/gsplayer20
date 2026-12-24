CREATE TABLE IF NOT EXISTS spotify_upstream_pauses (
  reason TEXT PRIMARY KEY,
  earliest_at INTEGER,
  requires_review INTEGER NOT NULL CHECK (requires_review IN (0, 1)),
  observed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS spotify_request_starts (
  id INTEGER PRIMARY KEY,
  requested_at INTEGER NOT NULL,
  source TEXT NOT NULL,
  catalog_items INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS spotify_request_starts_at_idx
  ON spotify_request_starts(requested_at);

INSERT OR IGNORE INTO spotify_upstream_pauses (reason, earliest_at, requires_review, observed_at)
SELECT coalesce(reason, 'SPOTIFY_SHARED_BACKOFF'), blocked_until, 0, updated_at
FROM spotify_rate_state WHERE blocked_until > 0;

CREATE TABLE IF NOT EXISTS spotify_mutation_intents (
  user_key TEXT NOT NULL,
  intent_key TEXT NOT NULL,
  target TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed', 'stopped')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_key, intent_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS spotify_mutation_pending_target
  ON spotify_mutation_intents(target) WHERE state = 'pending';

CREATE TABLE IF NOT EXISTS spotify_pause_reviews (
  id INTEGER PRIMARY KEY,
  reason TEXT NOT NULL,
  reviewer TEXT NOT NULL,
  note TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS spotify_mutation_reviews (
  id INTEGER PRIMARY KEY,
  reviewer TEXT NOT NULL,
  intent_key TEXT NOT NULL,
  outcome TEXT NOT NULL,
  note TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL
);

ALTER TABLE jobs ADD COLUMN operation_id TEXT;
CREATE INDEX IF NOT EXISTS spotify_jobs_operation_idx ON jobs(operation_id) WHERE operation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS spotify_dispatch_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

ALTER TABLE jobs ADD COLUMN sync_key TEXT;

UPDATE jobs
SET sync_key = CASE
  WHEN type = 'SYNC_PLAYLIST_ITEMS' AND json_valid(payload) THEN
    type || ':' || COALESCE(json_extract(payload, '$.playlistId'), '') ||
    ':' || COALESCE(json_extract(payload, '$.snapshotId'), '')
  ELSE type
END
WHERE status IN ('queued', 'running');

WITH duplicates AS (
  SELECT id, row_number() OVER (
    PARTITION BY user_id, sync_key
    ORDER BY status = 'running' DESC,
      COALESCE(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.offset') END, 0) DESC,
      COALESCE(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.cursor') END, '') DESC,
      created_at, id
  ) AS rank
  FROM jobs
  WHERE status IN ('queued', 'running')
)
UPDATE jobs
SET status = 'superseded', updated_at = unixepoch() * 1000, lease_owner = NULL, lease_expires_at = NULL
WHERE id IN (SELECT id FROM duplicates WHERE rank > 1);

CREATE UNIQUE INDEX jobs_active_sync_key_idx
  ON jobs(user_id, sync_key)
  WHERE status IN ('queued', 'running') AND sync_key IS NOT NULL;

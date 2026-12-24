import { createHash } from "node:crypto";
import type Database from "better-sqlite3";

export function beginSpotifyMutation(db: Database.Database, input: {
  userKey: string;
  intentKey: string;
  url: URL;
  method: string;
  body?: string;
}) {
  const { userKey, intentKey, url, method, body } = input;
  const target = /^\/v1\/playlists\/([^/]+)/.exec(url.pathname)?.[0]
    ?? (url.pathname.startsWith("/v1/me/player") ? `player:${userKey}` : `account:${userKey}`);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([method, url.pathname, url.search, body]))
    .digest("hex");

  const state = db.transaction(() => {
    const existing = db.prepare(
      "SELECT fingerprint, state FROM spotify_mutation_intents WHERE user_key = ? AND intent_key = ?"
    ).get(userKey, intentKey) as { fingerprint: string; state: string } | undefined;
    if (existing) return existing.fingerprint === fingerprint ? existing.state : "conflict";
    const inserted = db.prepare(`
      INSERT INTO spotify_mutation_intents (user_key, intent_key, target, fingerprint, state, updated_at)
      VALUES (?, ?, ?, ?, 'pending', ?)
      ON CONFLICT DO NOTHING
    `).run(userKey, intentKey, target, fingerprint, Date.now());
    return inserted.changes === 1 ? "new" : "pending";
  }).immediate();

  return {
    state,
    finish(nextState: "confirmed" | "stopped" | "rejected") {
      if (state !== "new") return;
      if (nextState === "rejected") {
        db.prepare("DELETE FROM spotify_mutation_intents WHERE user_key = ? AND intent_key = ? AND state = 'pending'")
          .run(userKey, intentKey);
        return;
      }
      db.prepare(`
        UPDATE spotify_mutation_intents SET state = ?, updated_at = ?
        WHERE user_key = ? AND intent_key = ? AND state = 'pending'
      `).run(nextState, Date.now(), userKey, intentKey);
    },
  };
}

export function isConfirmedSpotifyMutation(url: URL, status: number, body: string) {
  if (status === 204 || status === 205) return true;
  if (!body) return false;
  try {
    const data = JSON.parse(body);
    if (/^\/v1\/playlists\/[^/]+\/items$/.test(url.pathname)) {
      return typeof data?.snapshot_id === "string" && Boolean(data.snapshot_id);
    }
    if (url.pathname === "/v1/me/playlists") return typeof data?.id === "string" && Boolean(data.id);
    return data !== null && typeof data === "object";
  } catch {
    return false;
  }
}

const REVIEW_DELAY_MS = 60_000;

export function getPendingSpotifyMutations(db: Database.Database, userKey: string) {
  return db.prepare(`
    SELECT intent_key AS intentKey, updated_at AS startedAt, CASE
      WHEN target LIKE 'player:%' THEN 'Afspeelbediening'
      WHEN target LIKE '/v1/playlists/%' THEN 'Afspeellijst'
      ELSE 'Spotify-account' END AS feature
    FROM spotify_mutation_intents WHERE user_key = ? AND state = 'pending'
      AND updated_at <= ? ORDER BY updated_at LIMIT 50
  `).all(userKey, Date.now() - REVIEW_DELAY_MS);
}

export function reviewSpotifyMutation(db: Database.Database, input: {
  userKey: string;
  intentKey: string;
  note: string;
  outcome: "confirmed" | "stopped";
}) {
  const { userKey, intentKey, note, outcome } = input;
  const now = Date.now();
  return db.transaction(() => {
    const result = db.prepare(`
      UPDATE spotify_mutation_intents SET state = ?, updated_at = ?
      WHERE user_key = ? AND intent_key = ? AND state = 'pending' AND updated_at <= ?
    `).run(outcome, now, userKey, intentKey, now - REVIEW_DELAY_MS);
    if (result.changes !== 1) return false;
    db.prepare(`
      INSERT INTO spotify_mutation_reviews (reviewer, intent_key, outcome, note, reviewed_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(userKey, intentKey, outcome, note, now);
    return true;
  }).immediate();
}

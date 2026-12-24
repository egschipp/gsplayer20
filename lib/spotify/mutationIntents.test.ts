import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import Database from "better-sqlite3";
import { beginSpotifyMutation, isConfirmedSpotifyMutation, reviewSpotifyMutation } from "./mutationIntents";

test("a lost playlist write blocks the same step and other writes to that playlist until reviewed", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE spotify_rate_state (reason TEXT, blocked_until INTEGER, updated_at INTEGER); CREATE TABLE jobs (id TEXT)");
    db.exec(readFileSync("db/migrations/0006_spotify_traffic.sql", "utf8"));
    const input = {
      userKey: "user", intentKey: "append", method: "POST",
      url: new URL("https://api.spotify.com/v1/playlists/test/items"), body: "{}",
    };
    assert.equal(beginSpotifyMutation(db, input).state, "new");
    assert.equal(beginSpotifyMutation(db, input).state, "pending");
    assert.equal(beginSpotifyMutation(db, { ...input, body: "different payload" }).state, "conflict");
    assert.equal(beginSpotifyMutation(db, { ...input, userKey: "other", intentKey: "another" }).state, "pending");
    const review = { userKey: "user", intentKey: "append", note: "Playlist gecontroleerd", outcome: "confirmed" } as const;
    assert.equal(reviewSpotifyMutation(db, review), false);
    db.exec("UPDATE spotify_mutation_intents SET updated_at=0");
    assert.equal(reviewSpotifyMutation(db, review), true);
    assert.equal(beginSpotifyMutation(db, input).state, "confirmed");
    const next = beginSpotifyMutation(db, { ...input, intentKey: "new-command" });
    assert.equal(next.state, "new");
    next.finish("rejected");
    assert.equal(beginSpotifyMutation(db, { ...input, intentKey: "new-command" }).state, "new");
  } finally {
    db.close();
  }
});

test("playlist writes require a snapshot and player no-content responses confirm success", () => {
  const playlist = new URL("https://api.spotify.com/v1/playlists/test/items");
  assert.equal(isConfirmedSpotifyMutation(playlist, 201, "{}"), false);
  assert.equal(isConfirmedSpotifyMutation(playlist, 201, '{"snapshot_id":"present"}'), true);
  assert.equal(isConfirmedSpotifyMutation(new URL("https://api.spotify.com/v1/me/player/pause"), 204, ""), true);
});

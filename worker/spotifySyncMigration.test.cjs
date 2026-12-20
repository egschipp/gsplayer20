const assert = require("node:assert/strict");
const test = require("node:test");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");

test("coalesces legacy jobs, keeps progress and rejects new active duplicates", () => {
  const db = new Database(":memory:");
  try {
    db.exec(readFileSync(path.join(__dirname, "../db/migrations/0001_init.sql"), "utf8"));
    db.prepare("INSERT INTO users (id, spotify_user_id) VALUES ('u', 'id')").run();
    const add =
      db.prepare(`INSERT INTO jobs (id, user_id, type, status, payload, run_after)
      VALUES (?, 'u', ?, 'queued', ?, 0)`);
    add.run("older", "SYNC_ARTISTS", '{"cursor":""}');
    add.run("progress", "SYNC_ARTISTS", '{"cursor":"z"}');
    add.run(
      "playlist-a",
      "SYNC_PLAYLIST_ITEMS",
      '{"playlistId":"p","snapshotId":"a","offset":0}'
    );
    add.run(
      "playlist-b",
      "SYNC_PLAYLIST_ITEMS",
      '{"playlistId":"p","snapshotId":"b","offset":10}'
    );
    db.exec(
      readFileSync(
        path.join(__dirname, "../db/migrations/0005_spotify_dispatch_and_sync.sql"),
        "utf8"
      )
    );
    assert.deepEqual(db.prepare("SELECT id, status FROM jobs ORDER BY id").all(), [
      { id: "older", status: "superseded" },
      { id: "playlist-a", status: "queued" },
      { id: "playlist-b", status: "queued" },
      { id: "progress", status: "queued" },
    ]);
    assert.throws(
      () => {
        db.prepare(
          `INSERT INTO jobs (id, user_id, type, sync_key, status, run_after)
        VALUES ('duplicate', 'u', 'SYNC_ARTISTS', 'SYNC_ARTISTS', 'queued', 0)`
        ).run();
      },
      { code: "SQLITE_CONSTRAINT_UNIQUE" }
    );
  } finally {
    db.close();
  }
});

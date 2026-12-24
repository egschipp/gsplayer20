const assert = require("node:assert/strict");
const test = require("node:test");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const Database = require("better-sqlite3");
const {
  createSpotifyRequestBudget,
  getSpotifyRequestCost,
  parseRetryAfterMs,
  readSpotify429,
} = require("./spotifyRateLimit.cjs");

function openBudgets(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gsplayer-budget-"));
  const file = path.join(directory, "test.sqlite");
  const web = new Database(file);
  web.exec(`
    CREATE TABLE jobs (id TEXT PRIMARY KEY);
    CREATE TABLE spotify_request_events (id INTEGER PRIMARY KEY, requested_at INTEGER NOT NULL, source TEXT NOT NULL);
    CREATE TABLE spotify_rate_state (id INTEGER PRIMARY KEY, blocked_until INTEGER NOT NULL, reason TEXT, updated_at INTEGER NOT NULL);
    CREATE TABLE spotify_dispatch_lease (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL);
  `);
  web.exec(fs.readFileSync(path.join(__dirname, "../db/migrations/0006_spotify_traffic.sql"), "utf8"));
  const worker = new Database(file);
  t.after(() => {
    worker.close();
    web.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return [createSpotifyRequestBudget(web), createSpotifyRequestBudget(worker), web];
}

test("keeps a valid long Retry-After and distinguishes Personal quota errors", () => {
  assert.deepEqual(readSpotify429('{"error":{"reason":"QUOTA_EXCEEDED"}}', "86400"), {
    reason: "QUOTA_EXCEEDED",
    retryAfterMs: 86_400_000,
  });
  assert.deepEqual(readSpotify429('{"error":{"status":429,"message":"Too many requests"}}', "2"), {
    reason: "RATE_LIMIT",
    retryAfterMs: 2000,
  });
  assert.equal(readSpotify429("invalid JSON", "invalid header").reason, "SPOTIFY_UNKNOWN_429");
  assert.equal(
    readSpotify429('{"error":{"reason":"QUOTA_EXCEEDED"}}', null).retryAfterMs,
    null
  );
  assert.equal(
    parseRetryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT", Date.UTC(2015, 9, 21, 7, 27)),
    60_000
  );
});

test("persists quota blocks across connections and keeps the reason during a late 429", (t) => {
  const [web, worker] = openBudgets(t);
  web.block({ reason: "QUOTA_EXCEEDED", retryAfterMs: 86_400_000, now: 1000 });
  worker.block({ reason: "RATE_LIMIT", retryAfterMs: 2000, now: 1500 });
  assert.deepEqual(worker.reserve("background", 2000), {
    allowed: false,
    reason: "QUOTA_EXCEEDED",
    retryAfterMs: 86_399_000,
  });
  assert.equal(web.reserve("foreground", 86_401_000).allowed, true);
});

function reserveAndRelease(budget, source, now, cost) {
  const slot = budget.reserve(source, now, cost);
  assert.equal(slot.allowed, true, JSON.stringify(slot));
  slot.release();
}

test("serializes web and worker dispatch and records a 429 before admitting more requests", (t) => {
  const [web, worker] = openBudgets(t);
  const slot = worker.reserve("background", 10_000);
  assert.equal(slot.allowed, true);
  assert.equal(web.reserve("foreground", 12_000).reason, "SPOTIFY_SHARED_PACING");
  worker.block({ reason: "RATE_LIMIT", retryAfterMs: 2000, now: 12_000 });
  slot.release();
  assert.equal(web.reserve("foreground", 13_999).reason, "RATE_LIMIT");
  reserveAndRelease(web, "foreground", 14_000);
});

test("enforces startup pacing and keeps capacity for foreground requests", (t) => {
  const [web, worker] = openBudgets(t);
  reserveAndRelease(worker, "background", 1000);
  assert.deepEqual(web.reserve("foreground", 1100), {
    allowed: false,
    reason: "SPOTIFY_SHARED_PACING",
    retryAfterMs: 900,
  });
  assert.equal(worker.reserve("background", 2000).reason, "SPOTIFY_BACKGROUND_PACING");
  reserveAndRelease(worker, "background", 16_000);
  assert.equal(worker.reserve("background", 31_000 - 1).reason, "SPOTIFY_SHARED_BUDGET");
  reserveAndRelease(web, "foreground", 17_000);
  reserveAndRelease(worker, "background", 31_000);
});

test("retains hourly and daily usage across two processes and counts catalog IDs individually", (t) => {
  const [web, worker, db] = openBudgets(t);
  const cost = getSpotifyRequestCost(
    "https://api.spotify.com/v1/tracks?ids=one,two,three"
  );
  assert.equal(cost, 3);
  assert.equal(
    getSpotifyRequestCost("https://api.spotify.com/v1/me/tracks?ids=one,two"),
    1
  );
  assert.equal(
    getSpotifyRequestCost("https://api.spotify.com/v1/tracks?ids=one,two", "POST"),
    1
  );
  reserveAndRelease(web, "foreground", 1000, cost);
  assert.equal(worker.getStatus(1000).windows[0].used, 3);
  assert.equal(worker.getStatus(1000).windows[0].httpRequests, 1);
  assert.equal(web.reserve("foreground", 2000, 13).reason, "SPOTIFY_REQUEST_TOO_LARGE");

  const insert = db.prepare(
    "INSERT INTO spotify_request_events (source, requested_at) VALUES (?,?)"
  );
  const now = 100_000_000;
  for (let i = 0; i < 20; i += 1) insert.run("background", now - 60_000);
  for (let i = 0; i < 1180; i += 1) insert.run("foreground", now - 4_000_000);
  const status = web.getStatus(now);
  assert.deepEqual(
    status.windows.map(({ used, backgroundUsed }) => [used, backgroundUsed]),
    [
      [0, 0],
      [20, 20],
      [1200, 20],
    ]
  );
  assert.equal(worker.getNextBackgroundSlot(now).reason, "SPOTIFY_SHARED_BUDGET");
  assert.equal(web.reserve("foreground", now).reason, "SPOTIFY_SHARED_BUDGET");
  assert.equal(web.reserve("foreground", now).retryAfterMs, 82_400_000);
});

test("keeps four short-window requests available for commands after polling is paused", (t) => {
  const [web] = openBudgets(t);
  for (let second = 1; second <= 8; second += 1) {
    reserveAndRelease(web, "foreground", second * 1000);
  }
  assert.equal(web.reserve("default", 9000).reason, "SPOTIFY_READ_BUDGET");
  const status = web.getStatus(9000);
  assert.equal(status.readWait.reason, "SPOTIFY_READ_BUDGET");
  assert.equal(status.foregroundWait, null);
  for (let second = 9; second <= 12; second += 1) {
    reserveAndRelease(web, "command", second * 1000);
  }
  assert.equal(web.reserve("command", 13_000).reason, "SPOTIFY_SHARED_BUDGET");
});


test("unknown and headerless quota stops survive restart and require review", (t) => {
  const [web, worker] = openBudgets(t);
  web.block({ reason: "SPOTIFY_UNKNOWN_429", retryAfterMs: 2000, now: 1000 });
  worker.block({ reason: "QUOTA_EXCEEDED", retryAfterMs: null, now: 1500 });
  assert.equal(web.reserve("command", 20_000).retryAfterMs, null);
  const review = { reviewer: "admin", note: "Incident checked", reason: "SPOTIFY_UNKNOWN_429" };
  assert.equal(worker.review({ ...review, now: 2999 }), false);
  assert.equal(worker.review({ ...review, now: 3000 }), true);
  assert.equal(web.reserve("command", 20_000).reason, "QUOTA_EXCEEDED");
  assert.equal(web.review({ ...review, reason: "QUOTA_EXCEEDED", now: 20_000 }), true);
  reserveAndRelease(worker, "command", 20_000);
});

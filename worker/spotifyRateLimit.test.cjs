const assert = require("node:assert/strict");
const test = require("node:test");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const Database = require("better-sqlite3");
const {
  createSpotifyRequestBudget,
  parseRetryAfterMs,
  readSpotify429,
} = require("./spotifyRateLimit.cjs");

function openBudgets(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gsplayer-budget-"));
  const file = path.join(directory, "test.sqlite");
  const web = new Database(file);
  web.exec(`
    CREATE TABLE spotify_request_events (id INTEGER PRIMARY KEY, requested_at INTEGER NOT NULL, source TEXT NOT NULL);
    CREATE TABLE spotify_rate_state (id INTEGER PRIMARY KEY, blocked_until INTEGER NOT NULL, reason TEXT, updated_at INTEGER NOT NULL);
  `);
  const worker = new Database(file);
  t.after(() => {
    worker.close();
    web.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return [createSpotifyRequestBudget(web), createSpotifyRequestBudget(worker)];
}

test("keeps a valid long Retry-After and distinguishes Personal quota errors", () => {
  assert.deepEqual(readSpotify429('{"error":{"reason":"QUOTA_EXCEEDED"}}', "86400"), {
    reason: "QUOTA_EXCEEDED",
    retryAfterMs: 86_400_000,
  });
  assert.deepEqual(readSpotify429('{"error":{"message":"Too many requests"}}', "2"), {
    reason: "RATE_LIMIT",
    retryAfterMs: 2000,
  });
  assert.equal(readSpotify429("invalid JSON", "invalid header").retryAfterMs, 5000);
  assert.equal(
    readSpotify429('{"error":{"reason":"QUOTA_EXCEEDED"}}', null).retryAfterMs,
    900_000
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

test("spaces both processes and leaves room for interactive calls", (t) => {
  const previous = process.env.SPOTIFY_APP_REQUESTS_PER_30S;
  process.env.SPOTIFY_APP_REQUESTS_PER_30S = "4";
  t.after(() => {
    if (previous === undefined) delete process.env.SPOTIFY_APP_REQUESTS_PER_30S;
    else process.env.SPOTIFY_APP_REQUESTS_PER_30S = previous;
  });
  const [web, worker] = openBudgets(t);
  assert.equal(worker.reserve("background", 1000).allowed, true);
  assert.deepEqual(web.reserve("foreground", 1100), {
    allowed: false,
    reason: "SPOTIFY_SHARED_PACING",
    retryAfterMs: 150,
  });
  assert.equal(worker.reserve("background", 1250).allowed, true);
  assert.equal(worker.reserve("background", 1500).reason, "SPOTIFY_SHARED_BUDGET");
  assert.equal(web.reserve("foreground", 1500).allowed, true);
  assert.equal(web.reserve("foreground", 1750).allowed, true);
  assert.equal(web.reserve("foreground", 2000).reason, "SPOTIFY_SHARED_BUDGET");
  assert.equal(worker.reserve("background", 31_500).allowed, true);
});

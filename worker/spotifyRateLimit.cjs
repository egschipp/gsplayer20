const { randomUUID } = require("node:crypto");

const SECOND = 1000;
const HOUR = 60 * 60 * SECOND;
const DAY = 24 * HOUR;
const DISPATCH_LEASE_MS = 60 * SECOND;
const QUOTA_EXCEEDED = "QUOTA_EXCEEDED";
const WINDOWS = [
  { seconds: 30, total: 12, reads: 8, background: 2 },
  { seconds: 3600, total: 240, reads: 200, background: 20 },
  { seconds: 86400, total: 1200, reads: 1000, background: 80 },
];
const CATALOG_COLLECTIONS = new Set([
  "albums",
  "artists",
  "audiobooks",
  "episodes",
  "shows",
  "tracks",
]);

function getSpotifyRequestCost(url, method = "GET") {
  if (method !== "GET") return 1;
  const { pathname, searchParams } = new URL(url);
  const collection = /^\/v1\/([^/]+)$/.exec(pathname)?.[1];
  if (!CATALOG_COLLECTIONS.has(collection)) return 1;
  return Math.max(
    1,
    searchParams
      .getAll("ids")
      .flatMap((ids) => ids.split(","))
      .filter((id) => id.trim()).length
  );
}

function parseRetryAfterMs(header, now = Date.now()) {
  const value = header?.trim();
  if (!value) return null;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isSafeInteger(Math.ceil(delay)) && delay >= 0
    ? Math.max(1000, Math.ceil(delay))
    : null;
}

function classifySpotify429(body) {
  try {
    const payload = JSON.parse(body);
    if (
      String(payload?.error?.reason ?? payload?.reason ?? "").toUpperCase() ===
      QUOTA_EXCEEDED
    ) {
      return QUOTA_EXCEEDED;
    }
  } catch {
    // Spotify can return a non-JSON rate-limit response.
  }
  return "RATE_LIMIT";
}

function readSpotify429(body, retryAfter) {
  const reason = classifySpotify429(body);
  const fallbackMs = reason === QUOTA_EXCEEDED ? 24 * 60 * 60_000 : 5_000;
  return { reason, retryAfterMs: parseRetryAfterMs(retryAfter) ?? fallbackMs };
}

function createSpotifyRequestBudget(db) {
  const localShortLimit = Number(
    process.env.SPOTIFY_APP_REQUESTS_PER_30S || WINDOWS[0].total
  );
  const windows = WINDOWS.map((window, index) => {
    const total =
      index === 0 && Number.isFinite(localShortLimit)
        ? Math.max(1, Math.min(window.total, Math.floor(localShortLimit)))
        : window.total;
    const reads = Math.min(window.reads, Math.max(1, total - 1));
    return { ...window, total, reads, background: Math.min(reads, window.background) };
  });
  const readState = db.prepare(
    "SELECT blocked_until, reason FROM spotify_rate_state WHERE id=1"
  );
  const readDispatch = db.prepare(
    "SELECT expires_at FROM spotify_dispatch_lease WHERE id=1"
  );
  const setDispatch = db.prepare(
    "INSERT OR REPLACE INTO spotify_dispatch_lease (id, owner, expires_at) VALUES (1, ?, ?)"
  );
  const clearDispatch = db.prepare("DELETE FROM spotify_dispatch_lease WHERE owner=?");
  const expireEvents = db.prepare(
    "DELETE FROM spotify_request_events WHERE requested_at <= ?"
  );
  const readEvents = [false, true].map((background) => {
    const from = `FROM spotify_request_events WHERE requested_at > ?${background ? " AND source='background'" : ""}`;
    return {
      count: db.prepare(`SELECT count(*) AS used ${from}`),
      newest: db.prepare(
        `SELECT requested_at ${from} ORDER BY requested_at DESC LIMIT 1 OFFSET ?`
      ),
    };
  });
  const insertEvent = db.prepare(
    "INSERT INTO spotify_request_events (requested_at, source) VALUES (?, ?)"
  );
  const writeBlock = db.prepare(
    `INSERT INTO spotify_rate_state (id, blocked_until, reason, updated_at)
     VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       blocked_until=max(spotify_rate_state.blocked_until, excluded.blocked_until),
       reason=CASE
         WHEN spotify_rate_state.blocked_until > excluded.updated_at
              AND spotify_rate_state.reason = 'QUOTA_EXCEEDED' THEN spotify_rate_state.reason
         ELSE excluded.reason
       END,
       updated_at=excluded.updated_at`
  );

  function getBlock(now = Date.now()) {
    const state = readState.get();
    if (!state || state.blocked_until <= now) return null;
    return {
      allowed: false,
      retryAfterMs: state.blocked_until - now,
      reason: state.reason || "SPOTIFY_SHARED_BACKOFF",
    };
  }

  function unavailable(source, now, cost) {
    const block = getBlock(now);
    if (block) return block;
    let retryAfterMs = 0;
    let readRetryAfterMs = 0;
    for (const window of windows) {
      const windowMs = window.seconds * SECOND;
      const start = now - windowMs;
      const restrictions =
        source === "background" ? [window.total, window.background] : [window.total];
      for (const [index, limit] of restrictions.entries()) {
        if (cost > limit)
          return { allowed: false, reason: "SPOTIFY_REQUEST_TOO_LARGE", retryAfterMs: 0 };
        const releaseAt = readEvents[index].newest.get(start, limit - cost)?.requested_at;
        if (releaseAt !== undefined)
          retryAfterMs = Math.max(retryAfterMs, releaseAt + windowMs - now);
      }
      if (source !== "command") {
        if (cost > window.reads)
          return { allowed: false, reason: "SPOTIFY_REQUEST_TOO_LARGE", retryAfterMs: 0 };
        const releaseAt = readEvents[0].newest.get(
          start,
          window.reads - cost
        )?.requested_at;
        if (releaseAt !== undefined)
          readRetryAfterMs = Math.max(readRetryAfterMs, releaseAt + windowMs - now);
      }
    }
    if (retryAfterMs >= readRetryAfterMs && retryAfterMs > 0)
      return { allowed: false, reason: "SPOTIFY_SHARED_BUDGET", retryAfterMs };
    if (readRetryAfterMs > 0)
      return {
        allowed: false,
        reason: "SPOTIFY_READ_BUDGET",
        retryAfterMs: readRetryAfterMs,
      };
    return null;
  }

  const reserve = db.transaction((source, timestamp, cost = 1) => {
    const now = timestamp ?? Date.now();
    const blocked = unavailable(source, now, cost);
    if (blocked) return blocked;
    const dispatch = readDispatch.get();
    const latest = readEvents[0].newest.get(now - SECOND, 0)?.requested_at;
    if (dispatch?.expires_at > now || latest !== undefined) {
      const pacingMs = latest === undefined ? 0 : latest + SECOND - now;
      return {
        allowed: false,
        retryAfterMs: Math.max(pacingMs, dispatch?.expires_at > now ? 100 : 0),
        reason: "SPOTIFY_SHARED_PACING",
      };
    }
    const lastBackground =
      source === "background"
        ? readEvents[1].newest.get(now - 15 * SECOND, 0)?.requested_at
        : undefined;
    if (lastBackground !== undefined) {
      return {
        allowed: false,
        retryAfterMs: lastBackground + 15 * SECOND - now,
        reason: "SPOTIFY_BACKGROUND_PACING",
      };
    }
    expireEvents.run(now - DAY);
    const owner = randomUUID();
    setDispatch.run(owner, now + DISPATCH_LEASE_MS);
    for (let unit = 0; unit < cost; unit += 1) insertEvent.run(now, source);
    return { allowed: true, release: () => clearDispatch.run(owner) };
  }).immediate;

  return {
    reserve,
    async waitForSlot(source, cost = 1) {
      const deadline = Date.now() + 2 * SECOND;
      let slot = reserve(source, undefined, cost);
      while (
        !slot.allowed &&
        slot.reason === "SPOTIFY_SHARED_PACING" &&
        Date.now() + slot.retryAfterMs <= deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, slot.retryAfterMs));
        slot = reserve(source, undefined, cost);
      }
      return slot;
    },
    getBlock,
    getNextBackgroundSlot: (now = Date.now()) => unavailable("background", now, 1),
    getStatus: db.transaction((now = Date.now()) => {
      return {
        block: getBlock(now),
        foregroundWait: unavailable("command", now, 1),
        readWait: unavailable("foreground", now, 1),
        backgroundWait: unavailable("background", now, 1),
        windows: windows.map(({ seconds, total, background }) => {
          const start = now - seconds * SECOND;
          return {
            seconds,
            total,
            background,
            used: readEvents[0].count.get(start).used,
            backgroundUsed: readEvents[1].count.get(start).used,
          };
        }),
      };
    }),
    block({ retryAfterMs, reason, now = Date.now() }) {
      writeBlock.run(now + retryAfterMs, reason, now);
    },
  };
}

module.exports = {
  classifySpotify429,
  createSpotifyRequestBudget,
  getSpotifyRequestCost,
  parseRetryAfterMs,
  readSpotify429,
};

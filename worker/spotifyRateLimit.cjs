const { randomUUID } = require("node:crypto");

const SECOND = 1000;
const HOUR = 60 * 60 * SECOND;
const DAY = 24 * HOUR;
const DISPATCH_LEASE_MS = 60 * SECOND;
const QUOTA_EXCEEDED = "QUOTA_EXCEEDED";
const UNKNOWN_429 = "SPOTIFY_UNKNOWN_429";
const REVIEW_HOLD = Number.MAX_SAFE_INTEGER;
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

function getSpotifyCatalogItems(url, method = "GET") {
  if (method !== "GET") return 0;
  const { pathname, searchParams } = new URL(url);
  const collection = /^\/v1\/([^/]+)$/.exec(pathname)?.[1];
  if (!CATALOG_COLLECTIONS.has(collection)) return 0;
  return searchParams
      .getAll("ids")
      .flatMap((ids) => ids.split(","))
      .filter((id) => id.trim()).length;
}

function getSpotifyRequestCost(url, method) {
  return Math.max(1, getSpotifyCatalogItems(url, method));
}

function parseRetryAfterMs(header, now = Date.now()) {
  const value = header?.trim();
  if (!value) return null;
  const delay = /^\d+$/.test(value)
    ? Number(value) * 1000
    : /[a-z]{3}.*\d+:\d+:\d+/i.test(value) ? Date.parse(value) - now : NaN;
  return Number.isSafeInteger(now + Math.ceil(delay)) && delay >= 0
    ? Math.max(1000, Math.ceil(delay))
    : null;
}

function classifySpotify429(body) {
  try {
    const payload = JSON.parse(body);
    if (payload?.error?.reason === QUOTA_EXCEEDED) return QUOTA_EXCEEDED;
    if (payload?.error?.status === 429 &&
        !Object.hasOwn(payload.error, "reason") &&
        !Object.hasOwn(payload, "reason")) return "RATE_LIMIT";
  } catch {
    // An unreadable response is an unclassified rejection.
  }
  return UNKNOWN_429;
}

function readSpotify429(body, retryAfter, attempt = 1, now = Date.now()) {
  const reason = classifySpotify429(body);
  const knownDelay = parseRetryAfterMs(retryAfter, now);
  const retryAfterMs = knownDelay ?? (reason === "RATE_LIMIT"
    ? SECOND * 2 ** Math.min(2, Math.max(0, attempt - 1))
    : null);
  return { reason, retryAfterMs };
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
  const readPauses = db.prepare(`
    SELECT reason, earliest_at, requires_review FROM spotify_upstream_pauses
    WHERE requires_review = 1 OR earliest_at > ?
    ORDER BY requires_review DESC, CASE WHEN reason = 'QUOTA_EXCEEDED' THEN 0 ELSE 1 END, earliest_at DESC
  `);
  const writePause = db.prepare(`
    INSERT INTO spotify_upstream_pauses (reason, earliest_at, requires_review, observed_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(reason) DO UPDATE SET
      earliest_at = CASE WHEN excluded.earliest_at IS NULL THEN earliest_at
        WHEN earliest_at IS NULL THEN excluded.earliest_at
        ELSE max(earliest_at, excluded.earliest_at) END,
      requires_review = max(requires_review, excluded.requires_review),
      observed_at = excluded.observed_at
  `);
  const reviewPause = db.prepare(`
    UPDATE spotify_upstream_pauses SET requires_review = 0, earliest_at = ?
    WHERE reason = ? AND requires_review = 1 AND (earliest_at IS NULL OR earliest_at <= ?)
  `);
  const insertReview = db.prepare(`
    INSERT INTO spotify_pause_reviews(reason, reviewer, note, reviewed_at) VALUES (?, ?, ?, ?)
  `);
  const clearLegacyPause = db.prepare("DELETE FROM spotify_rate_state WHERE id = 1");
  const insertStart = db.prepare(
    "INSERT INTO spotify_request_starts (requested_at, source, catalog_items) VALUES (?, ?, ?)"
  );
  const expireStarts = db.prepare("DELETE FROM spotify_request_starts WHERE requested_at <= ?");
  const usage = db.prepare(`
    SELECT count(*) AS httpRequests, coalesce(sum(catalog_items), 0) AS catalogItems
    FROM spotify_request_starts WHERE requested_at > ?
  `);
  const lastRateLimit = db.prepare("SELECT observed_at FROM spotify_upstream_pauses WHERE reason = 'RATE_LIMIT'");
  function gapMs(now) {
    const last = lastRateLimit.get()?.observed_at;
    return last !== undefined && now - last < 10 * 60 * SECOND ? 2 * SECOND : SECOND;
  }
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
    const pauses = readPauses.all(now);
    if (pauses.length === 0) return null;
    const review = pauses.some((pause) => pause.requires_review);
    return {
      allowed: false,
      retryAfterMs: review ? null : Math.max(...pauses.map((pause) => pause.earliest_at)) - now,
      reason: pauses[0].reason,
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

  const reserve = db.transaction((source, timestamp, cost = 1, catalogItems = 0) => {
    const now = timestamp ?? Date.now();
    const blocked = unavailable(source, now, cost);
    if (blocked) return blocked;
    const dispatch = readDispatch.get();
    const gap = gapMs(now);
    const latest = readEvents[0].newest.get(now - gap, 0)?.requested_at;
    if (dispatch?.expires_at > now || latest !== undefined) {
      const pacingMs = latest === undefined ? 0 : latest + gap - now;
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
    expireStarts.run(now - DAY);
    insertStart.run(now, source, catalogItems);
    const owner = randomUUID();
    setDispatch.run(owner, now + DISPATCH_LEASE_MS);
    for (let unit = 0; unit < cost; unit += 1) insertEvent.run(now, source);
    return { allowed: true, release: () => clearDispatch.run(owner) };
  }).immediate;

  return {
    reserve,
    async waitForSlot(source, cost = 1, catalogItems = 0, waitMs = 2 * SECOND) {
      const deadline = performance.now() + waitMs;
      let slot = reserve(source, undefined, cost, catalogItems);
      while (
        !slot.allowed &&
        slot.reason === "SPOTIFY_SHARED_PACING" &&
        performance.now() + slot.retryAfterMs <= deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, slot.retryAfterMs));
        slot = reserve(source, undefined, cost, catalogItems);
      }
      return slot;
    },
    getBlock,
    getNextBackgroundSlot: (now = Date.now()) => unavailable("background", now, 1),
    getStatus: db.transaction((now = Date.now()) => {
      const block = getBlock(now);
      const foregroundWait = unavailable("command", now, 1);
      const readWait = unavailable("foreground", now, 1);
      const backgroundWait = unavailable("background", now, 1);
      const capabilities = [
        ["playback", foregroundWait],
        ["liveReading", readWait],
        ["mutations", foregroundWait],
        ["background", backgroundWait],
      ].map(([kind, wait]) => ({
        kind,
        state: !wait ? "available" : wait.retryAfterMs === null ? "review_required" : "paused",
        reason: wait?.reason ?? null,
        earliestRetryAt: wait?.retryAfterMs == null ? null : now + wait.retryAfterMs,
      }));
      return {
        version: 2,
        capabilities,
        health: "ok",
        minStartGapMs: gapMs(now),
        upstreamPauses: readPauses.all(now).map((pause) => ({
          reason: pause.reason,
          earliestRetryAt: pause.earliest_at,
          requiresReview: Boolean(pause.requires_review),
        })),
        block,
        foregroundWait,
        readWait,
        backgroundWait,
        windows: windows.map(({ seconds, total, background }) => {
          const start = now - seconds * SECOND;
          return {
            seconds,
            ...usage.get(start),
            total,
            background,
            used: readEvents[0].count.get(start).used,
            backgroundUsed: readEvents[1].count.get(start).used,
          };
        }),
      };
    }),
    review: db.transaction(({ reason, reviewer, note, now = Date.now() }) => {
      if (reviewPause.run(now, reason, now).changes !== 1) return false;
      insertReview.run(reason, reviewer, note, now);
      const active = getBlock(now);
      clearLegacyPause.run();
      if (active) writeBlock.run(active.retryAfterMs === null ? REVIEW_HOLD : now + active.retryAfterMs, active.reason, now);
      return true;
    }).immediate,
    block: db.transaction(({ retryAfterMs, reason, now = Date.now() }) => {
      const review = reason === UNKNOWN_429 || retryAfterMs === null;
      const earliest = retryAfterMs === null ? null : now + retryAfterMs;
      writePause.run(reason, earliest, Number(review), now);
      // Keep rollback to the previous rule set safe.
      writeBlock.run(review ? REVIEW_HOLD : earliest, reason, now);
    }).immediate,
  };
}

module.exports = {
  classifySpotify429,
  createSpotifyRequestBudget,
  getSpotifyCatalogItems,
  getSpotifyRequestCost,
  parseRetryAfterMs,
  readSpotify429,
};

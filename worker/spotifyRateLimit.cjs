const WINDOW_MS = 30_000;
const MIN_REQUEST_GAP_MS = 250;
const QUOTA_EXCEEDED = "QUOTA_EXCEEDED";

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
  const fallbackMs = reason === QUOTA_EXCEEDED ? 15 * 60_000 : 5_000;
  return { reason, retryAfterMs: parseRetryAfterMs(retryAfter) ?? fallbackMs };
}

function createSpotifyRequestBudget(db) {
  const rawLimit = Number(process.env.SPOTIFY_APP_REQUESTS_PER_30S || "90");
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.floor(rawLimit)) : 90;
  const backgroundLimit = Math.max(1, Math.floor(limit * 0.65));
  const readState = db.prepare(
    "SELECT blocked_until, reason FROM spotify_rate_state WHERE id=1"
  );
  const expireEvents = db.prepare(
    "DELETE FROM spotify_request_events WHERE requested_at <= ?"
  );
  const countEvents = db.prepare(
    "SELECT count(*) AS count, min(requested_at) AS oldest, max(requested_at) AS latest FROM spotify_request_events"
  );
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

  const reserve = db.transaction((source, timestamp) => {
    const now = timestamp ?? Date.now();
    const block = getBlock(now);
    if (block) return block;
    expireEvents.run(now - WINDOW_MS);
    const { count, oldest, latest } = countEvents.get();
    if (count >= (source === "background" ? backgroundLimit : limit)) {
      return {
        allowed: false,
        retryAfterMs: Math.max(1_000, oldest + WINDOW_MS - now),
        reason: "SPOTIFY_SHARED_BUDGET",
      };
    }
    if (latest !== null && now - latest < MIN_REQUEST_GAP_MS) {
      return {
        allowed: false,
        retryAfterMs: latest + MIN_REQUEST_GAP_MS - now,
        reason: "SPOTIFY_SHARED_PACING",
      };
    }
    insertEvent.run(now, source);
    return { allowed: true };
  }).immediate;

  return {
    reserve,
    async waitForSlot(source) {
      const deadline = Date.now() + 1_000;
      let slot = reserve(source);
      while (
        !slot.allowed &&
        slot.reason === "SPOTIFY_SHARED_PACING" &&
        Date.now() + slot.retryAfterMs <= deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, slot.retryAfterMs));
        slot = reserve(source);
      }
      return slot;
    },
    getBlock,
    block({ retryAfterMs, reason, now = Date.now() }) {
      writeBlock.run(now + retryAfterMs, reason, now);
    },
  };
}

module.exports = {
  classifySpotify429,
  createSpotifyRequestBudget,
  parseRetryAfterMs,
  readSpotify429,
};

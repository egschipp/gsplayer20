import assert from "node:assert/strict";
import test from "node:test";
import { SpotifyFetchError } from "./errors";
import { mapSpotifyRouteError, spotifyLimitResponse } from "./routeError";

test("maps known Spotify response statuses to stable route errors", () => {
  assert.deepEqual(mapSpotifyRouteError(new SpotifyFetchError(401, "auth")), {
    code: "UNAUTHENTICATED",
    status: 401,
  });
  assert.deepEqual(mapSpotifyRouteError(new SpotifyFetchError(403, "scope")), {
    code: "FORBIDDEN",
    status: 403,
  });
  assert.deepEqual(
    mapSpotifyRouteError(new SpotifyFetchError(404, "missing"), {
      notFoundCode: "PLAYLIST_NOT_FOUND",
    }),
    { code: "PLAYLIST_NOT_FOUND", status: 404 }
  );
  assert.deepEqual(mapSpotifyRouteError(new SpotifyFetchError(429, "limited")), {
    code: "SPOTIFY_RATE_LIMIT",
    status: 429,
  });
  assert.deepEqual(mapSpotifyRouteError(new SpotifyFetchError(503, "down")), {
    code: "SPOTIFY_UPSTREAM",
    status: 502,
  });
});

test("maps missing sessions and unknown failures safely", () => {
  assert.deepEqual(mapSpotifyRouteError(new Error("UserNotAuthenticated")), {
    code: "UNAUTHENTICATED",
    status: 401,
  });
  assert.deepEqual(mapSpotifyRouteError(new Error("secret internal failure")), {
    code: "SPOTIFY_UPSTREAM",
    status: 502,
  });
});

test("passes Spotify quota reason and full retry timing to the browser", async () => {
  const response = spotifyLimitResponse(
    new SpotifyFetchError(429, "limited", {
      code: "QUOTA_EXCEEDED",
      retryAfterMs: 86_399_500,
    })
  );
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "86400");
  assert.equal(response.headers.get("X-Spotify-Error"), "QUOTA_EXCEEDED");
  assert.equal((await response.json()).error, "QUOTA_EXCEEDED");
});

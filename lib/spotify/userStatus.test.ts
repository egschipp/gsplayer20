import assert from "node:assert/strict";
import test from "node:test";
import { buildUserSpotifyStatus } from "./userStatus";

const profile = { id: "spotify-user", display_name: "Example", images: [] };

test("reports the existing connection and full quota wait without a live profile", () => {
  const result = buildUserSpotifyStatus({
    profile,
    refreshExpiresAt: null,
    missingScopes: [],
    block: { reason: "QUOTA_EXCEEDED", retryAfterMs: 86_399_501 },
  });
  assert.equal(result.status, "OK");
  assert.deepEqual(result.profile, profile);
  assert.deepEqual(result.spotifyAvailability, {
    reason: "QUOTA_EXCEEDED",
    retryAfter: 86_400,
  });
});

test("keeps a pending reauthorization warning during Spotify backoff", () => {
  const result = buildUserSpotifyStatus({
    profile,
    now: 1_000,
    refreshExpiresAt: 60_000,
    missingScopes: ["user-read-private"],
    block: { reason: "RATE_LIMIT", retryAfterMs: 2000 },
  });
  assert.equal(result.status, "OK_REAUTH_SOON");
  assert.deepEqual(result.missingScopes, ["user-read-private"]);
  assert.equal(result.spotifyAvailability?.retryAfter, 2);
});

import assert from "node:assert/strict";
import test from "node:test";
import { createPlayerApiHandlers, type PlayerApiFactoryDeps } from "./playerApiFactory";

function createFixture(responseStatus: number, headers?: HeadersInit, body?: string) {
  const calls: Array<{ url: string; method: string | undefined }> = [];
  const errors: Array<string | null> = [];
  let verifications = 0;
  const noop = () => undefined;
  const asyncNoop = async () => undefined;
  const unexpected = () => { throw new Error("The selected device should be used directly"); };
  const deps: PlayerApiFactoryDeps = {
    accessTokenRef: { current: "test-token" },
    activeDeviceIdRef: { current: "known-device" },
    deviceIdRef: { current: null },
    sdkDeviceIdRef: { current: null },
    playerRef: { current: null },
    playIntentReplayRef: { current: false },
    pendingTrackIdRef: { current: null },
    trackChangeLockUntilRef: { current: 0 },
    lastConfirmedActiveDeviceRef: { current: null },
    playbackRestrictionUntilRef: { current: 0 },
    shuffleOnRef: { current: true },
    queueModeRef: { current: null },
    queueUrisRef: { current: null },
    queueIndexRef: { current: 0 },
    queueOrderRef: { current: null },
    queuePosRef: { current: 0 },
    shouldOwnPlaybackSync: true,
    playbackAllowed: true,
    localWebplayerName: "Test",
    playbackRestrictionCooldownMs: 1_000,
    setError: (message) => { errors.push(message); },
    setPlaybackTouched: noop,
    setActiveDevice: unexpected,
    setDeviceReady: unexpected,
    setActiveDeviceRestricted: unexpected,
    enqueuePlaybackCommand: (command) => command(),
    beginOperationEpoch: () => 1,
    waitForKnownDeviceId: unexpected,
    waitForPlayableDevice: unexpected,
    queueDeferredPlayIntent: unexpected,
    getIndexFromTrackId: () => 0,
    applyProgressPosition: noop,
    spotifyApiFetch: async (url, init) => {
      calls.push({ url, method: init?.method });
      return new Response(body, { status: responseStatus, headers });
    },
    withDeviceId: (url, deviceId) => `${url}?device_id=${deviceId}`,
    refreshDevices: unexpected,
    readJsonSafely: async (response) => response?.json().catch(() => null) ?? null,
    resolveTrackIdFromUri: (uri) => uri?.split(":").at(-1) ?? null,
    shouldApplyIngest: () => true,
    readSyncServerSeq: () => 1,
    readSyncServerTime: () => 1,
    getMonotonicNow: () => 1,
    buildShuffleOrder: () => [0, 1],
    schedulePlaybackVerify: () => { verifications += 1; },
    handleTogglePlay: asyncNoop,
    handlePausePlayback: asyncNoop,
    handleResumePlayback: asyncNoop,
    handleSeek: asyncNoop,
    handleDeviceChange: asyncNoop,
    handleNext: asyncNoop,
    handlePrevious: asyncNoop,
  };
  return { player: createPlayerApiHandlers(deps), calls, errors, verifications: () => verifications };
}

test("queue and playlist track selection each send one command to the selected device", async () => {
  const { player, calls, verifications } = createFixture(204);
  await player.playQueue(["spotify:track:first", "spotify:track:second"], "spotify:track:second", 1);
  await player.playContext("spotify:playlist:test", 0, "spotify:track:first");
  const play = { url: "https://api.spotify.com/v1/me/player/play?device_id=known-device", method: "PUT" };
  assert.deepEqual(calls, [play, play]);
  assert.equal(verifications(), 2);
});

test("a local 429 gives the full wait and does not send another command", async () => {
  const { player, calls, errors, verifications } = createFixture(429, {
    "Retry-After": "42",
    "X-GSPlayer-Limit": "SPOTIFY_SHARED_BUDGET",
  });
  await assert.rejects(() => player.playContext("spotify:playlist:test", 0), /429_RATE_LIMITED/);
  assert.equal(calls.length, 1);
  assert.equal(verifications(), 0);
  assert.match(errors.at(-1) ?? "", /42 seconden/);
});

test("a 5xx does not replay an unconfirmed track selection", async () => {
  const { player, calls, verifications } = createFixture(502);
  await assert.rejects(() => player.playQueue(["spotify:track:first"]), /502_PLAY_FAILED/);
  assert.equal(calls.length, 1);
  assert.equal(verifications(), 0);
});


test("an unconfirmed previous action asks for review without sending again", async () => {
  const { player, calls, errors } = createFixture(409, {}, '{"error":"SPOTIFY_MUTATION_UNCONFIRMED"}');
  await assert.rejects(() => player.playContext("spotify:playlist:test", 0), /409_SPOTIFY_MUTATION_UNCONFIRMED/);
  assert.equal(calls.length, 1);
  assert.match(errors.at(-1) ?? "", /Controleer die in Instellingen/);
});

test("a quota stop without a server deadline does not invent a wait", async () => {
  const { player, calls, errors } = createFixture(429, { "X-Spotify-Error": "QUOTA_EXCEEDED" });
  await assert.rejects(() => player.playQueue(["spotify:track:first"]), /429_RATE_LIMITED/);
  assert.equal(calls.length, 1);
  assert.match(errors.at(-1) ?? "", /Bekijk de Spotify-limiet/);
});

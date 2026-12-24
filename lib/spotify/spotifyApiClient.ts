import { getSqlite } from "@/lib/db/client";
import { beginSpotifyMutation, isConfirmedSpotifyMutation } from "./mutationIntents";
import { incCounter, observeHistogram } from "@/lib/observability/metrics";
import { logEvent } from "@/lib/observability/logger";
import { createCorrelationId } from "@/lib/observability/correlation";
import { recordSpotifyRateLimitBackoff } from "@/lib/observability/rateLimit";
import { recordRateLimitActivity } from "@/lib/observability/rateLimitActivities";
import { recordSlowActivity } from "@/lib/observability/slowActivities";
import {
  registerSpotifyRequestFailure,
  registerSpotifyRequestSuccess,
  scheduleSpotifyRequest,
  SpotifyRateLimitError,
} from "@/lib/spotify/rateLimitManager";
import {
  coalesceInflight,
  getCachedStaleValue,
  getCachedValue,
  getUserCacheVersion,
  setCachedValue,
} from "@/lib/spotify/requestCache";
import {
  inferSpotifyRequestPriority,
  type SpotifyRequestPriority,
} from "@/lib/spotify/requestPriority";
import { getSpotifyRequestBudget } from "@/lib/spotify/sharedRequestBudget";
import {
  getSpotifyCatalogItems,
  getSpotifyRequestCost,
  parseRetryAfterMs,
  readSpotify429,
} from "../../worker/spotifyRateLimit.cjs";
import {
  classifySpotifyErrorCode,
  shouldRetrySpotifyRequest,
} from "@/lib/spotify/errorPolicy";

const MAX_INLINE_RETRY_WAIT_MS = 5_000;
const MIN_INTERVAL_ME_PLAYER_STATE_GET_MS = Number(
  process.env.SPOTIFY_MIN_INTERVAL_ME_PLAYER_STATE_GET_MS || "1500"
);
const MIN_INTERVAL_ME_PLAYER_DEVICES_GET_MS = Number(
  process.env.SPOTIFY_MIN_INTERVAL_ME_PLAYER_DEVICES_GET_MS || "1200"
);
const MIN_INTERVAL_ME_PLAYER_QUEUE_GET_MS = Number(
  process.env.SPOTIFY_MIN_INTERVAL_ME_PLAYER_QUEUE_GET_MS || "1200"
);
const MIN_INTERVAL_CURRENTLY_PLAYING_GET_MS = Number(
  process.env.SPOTIFY_MIN_INTERVAL_CURRENTLY_PLAYING_GET_MS || "900"
);
const MIN_DEDUPE_ME_PLAYER_STATE_GET_MS = Number(
  process.env.SPOTIFY_MIN_DEDUPE_ME_PLAYER_STATE_GET_MS || "1000"
);
const MIN_DEDUPE_ME_PLAYER_DEVICES_GET_MS = Number(
  process.env.SPOTIFY_MIN_DEDUPE_ME_PLAYER_DEVICES_GET_MS || "900"
);
const MIN_DEDUPE_ME_PLAYER_QUEUE_GET_MS = Number(
  process.env.SPOTIFY_MIN_DEDUPE_ME_PLAYER_QUEUE_GET_MS || "900"
);
const MIN_DEDUPE_CURRENTLY_PLAYING_GET_MS = Number(
  process.env.SPOTIFY_MIN_DEDUPE_CURRENTLY_PLAYING_GET_MS || "700"
);
const DEFAULT_FETCH_MAX_ATTEMPTS = Number(process.env.SPOTIFY_FETCH_MAX_ATTEMPTS || "3");
const UPSTREAM_CIRCUIT_FAILURE_THRESHOLD = Number(
  process.env.SPOTIFY_UPSTREAM_CIRCUIT_FAILURE_THRESHOLD || "4"
);
const UPSTREAM_CIRCUIT_OPEN_MS = Number(
  process.env.SPOTIFY_UPSTREAM_CIRCUIT_OPEN_MS || "10000"
);
const UPSTREAM_CIRCUIT_RESET_MS = Number(
  process.env.SPOTIFY_UPSTREAM_CIRCUIT_RESET_MS || "30000"
);

type UpstreamCircuitState = {
  failures: number;
  openUntil: number;
  lastFailureAt: number;
};

const upstreamCircuitByKey = new Map<string, UpstreamCircuitState>();

export class SpotifyApiError extends Error {
  status: number;
  code: string;
  body: string;
  retryAfterMs: number | null;
  retryable: boolean;
  correlationId: string;

  constructor(args: {
    status: number;
    code: string;
    body?: string;
    retryAfterMs?: number | null;
    retryable?: boolean;
    correlationId?: string;
  }) {
    super(`${args.code}:${args.status}`);
    this.name = "SpotifyApiError";
    this.status = args.status;
    this.code = args.code;
    this.body = args.body || "";
    this.retryAfterMs = args.retryAfterMs ?? null;
    this.retryable = Boolean(args.retryable);
    this.correlationId = args.correlationId || createCorrelationId();
  }
}

function isExpectedHttpCondition(args: {
  status: number;
  endpointGroup: string;
  method: string;
  errorCode: string;
}): boolean {
  const { status, endpointGroup, method, errorCode } = args;
  const isPlayerEndpoint =
    endpointGroup === "me_player" || endpointGroup.startsWith("me_player_");
  if (
    status === 404 &&
    isPlayerEndpoint &&
    method === "GET" &&
    errorCode === "NO_ACTIVE_DEVICE"
  ) {
    return true;
  }
  if (
    status === 404 &&
    isPlayerEndpoint &&
    method !== "GET" &&
    errorCode === "PLAYER_NOT_FOUND"
  ) {
    return true;
  }
  if (
    status === 404 &&
    endpointGroup === "me_player_devices" &&
    errorCode === "NO_CONNECT_DEVICE"
  ) {
    return true;
  }
  if (status === 403 && isPlayerEndpoint && errorCode === "RESTRICTION_VIOLATED") {
    return true;
  }
  return false;
}

function jitterMs(baseMs: number): number {
  return Math.max(10, Math.round(baseMs * (0.5 + Math.random() * 0.5)));
}

function endpointGroup(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.pathname.startsWith("/v1/me/player/devices")) return "me_player_devices";
    if (parsed.pathname.startsWith("/v1/me/player/queue")) return "me_player_queue";
    if (parsed.pathname.startsWith("/v1/me/player/currently-playing"))
      return "me_player_currently_playing";
    if (parsed.pathname === "/v1/me/player") return "me_player_state";
    if (parsed.pathname.startsWith("/v1/me/player")) return "me_player_command";
    if (parsed.pathname.startsWith("/v1/me/tracks")) return "me_tracks";
    if (parsed.pathname.startsWith("/v1/me/playlists")) return "me_playlists";
    if (parsed.pathname.startsWith("/api/token")) return "oauth_token";
    const parts = parsed.pathname.split("/").filter(Boolean).slice(0, 3);
    return parts.join("_") || "unknown";
  } catch {
    return "unknown";
  }
}

function endpointPath(url: string): string {
  try {
    const parsed = new URL(url);
    const normalized = parsed.pathname
      .split("/")
      .filter(Boolean)
      .map((segment) => {
        if (/^[A-Za-z0-9]{22}$/.test(segment)) return ":id";
        if (/^\d+$/.test(segment)) return ":n";
        return segment;
      })
      .join("/");
    return normalized ? `/${normalized}` : "/";
  } catch {
    return "unknown";
  }
}

function circuitKey(params: {
  userKey: string;
  method: string;
  group: string;
  path: string;
}): string {
  return `${params.userKey}|${params.method}|${params.group}|${params.path}`;
}

function getUpstreamCircuitRetryAfterMs(key: string, at = Date.now()): number {
  const state = upstreamCircuitByKey.get(key);
  if (!state) return 0;
  if (at - state.lastFailureAt > UPSTREAM_CIRCUIT_RESET_MS && state.openUntil <= at) {
    upstreamCircuitByKey.delete(key);
    return 0;
  }
  if (state.openUntil > at) {
    return state.openUntil - at;
  }
  return 0;
}

function registerUpstreamCircuitFailure(params: {
  key: string;
  endpointGroup: string;
  endpointPath: string;
  method: string;
  correlationId: string;
  errorCode: string;
}): void {
  const now = Date.now();
  const state = upstreamCircuitByKey.get(params.key) || {
    failures: 0,
    openUntil: 0,
    lastFailureAt: 0,
  };
  if (now - state.lastFailureAt > UPSTREAM_CIRCUIT_RESET_MS) {
    state.failures = 0;
    state.openUntil = 0;
  }

  state.failures += 1;
  state.lastFailureAt = now;
  if (state.failures >= Math.max(1, UPSTREAM_CIRCUIT_FAILURE_THRESHOLD)) {
    state.openUntil = Math.max(
      state.openUntil,
      now + Math.max(1_000, UPSTREAM_CIRCUIT_OPEN_MS)
    );
    incCounter("spotify_upstream_circuit_open_total", {
      endpoint: params.endpointGroup,
      endpoint_path: params.endpointPath,
      method: params.method,
      code: params.errorCode,
    });
    logEvent({
      level: "warn",
      event: "spotify_upstream_circuit_open",
      correlationId: params.correlationId,
      endpointGroup: params.endpointGroup,
      method: params.method,
      errorCode: params.errorCode,
      data: {
        endpointPath: params.endpointPath,
        failures: state.failures,
        openUntil: state.openUntil,
      },
    });
  }
  upstreamCircuitByKey.set(params.key, state);
}

function registerUpstreamCircuitSuccess(key: string): void {
  if (!upstreamCircuitByKey.has(key)) return;
  upstreamCircuitByKey.delete(key);
}

function getReadMinIntervalMs(args: { group: string; method: string }): number {
  if (args.method !== "GET") return 0;
  if (args.group === "me_player_state") {
    return Math.max(0, Math.floor(MIN_INTERVAL_ME_PLAYER_STATE_GET_MS));
  }
  if (args.group === "me_player_devices") {
    return Math.max(0, Math.floor(MIN_INTERVAL_ME_PLAYER_DEVICES_GET_MS));
  }
  if (args.group === "me_player_queue") {
    return Math.max(0, Math.floor(MIN_INTERVAL_ME_PLAYER_QUEUE_GET_MS));
  }
  if (args.group === "me_player_currently_playing") {
    return Math.max(0, Math.floor(MIN_INTERVAL_CURRENTLY_PLAYING_GET_MS));
  }
  return 0;
}

function getMinDedupeWindowMs(args: { group: string; method: string }): number {
  if (args.method !== "GET") return 0;
  if (args.group === "me_player_state") {
    return Math.max(1, Math.floor(MIN_DEDUPE_ME_PLAYER_STATE_GET_MS));
  }
  if (args.group === "me_player_devices") {
    return Math.max(1, Math.floor(MIN_DEDUPE_ME_PLAYER_DEVICES_GET_MS));
  }
  if (args.group === "me_player_queue") {
    return Math.max(1, Math.floor(MIN_DEDUPE_ME_PLAYER_QUEUE_GET_MS));
  }
  if (args.group === "me_player_currently_playing") {
    return Math.max(1, Math.floor(MIN_DEDUPE_CURRENTLY_PLAYING_GET_MS));
  }
  return 0;
}

const pacingSlotByKey = new Map<string, number>();

function reservePacingDelayMs(
  key: string,
  minIntervalMs: number,
  at = Date.now()
): number {
  if (!Number.isFinite(minIntervalMs) || minIntervalMs <= 0) return 0;
  const currentSlot = pacingSlotByKey.get(key) ?? 0;
  const scheduledAt = Math.max(at, currentSlot);
  pacingSlotByKey.set(key, scheduledAt + minIntervalMs);
  return Math.max(0, scheduledAt - at);
}

function stableStringify(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b)
    );
    return `{${entries.map(([key, val]) => `${key}:${stableStringify(val)}`).join(",")}}`;
  }
  return String(value);
}

function requestCacheKey(params: {
  method: string;
  url: string;
  body?: unknown;
  userKey: string;
  cacheVersion: number;
}): string {
  return `v${params.cacheVersion}|${params.userKey}|${params.method}|${params.url}|${stableStringify(
    params.body
  )}`;
}

function defaultCacheTtlMs(method: string, url: string): number {
  if (method !== "GET") return 0;
  try {
    const path = new URL(url).pathname;
    if (path.startsWith("/v1/me/player/devices")) return 2_000;
    if (path.startsWith("/v1/me/player/queue")) return 1_500;
    if (path.startsWith("/v1/me/player/currently-playing")) return 800;
    if (path.startsWith("/v1/me/player")) return 0;
    if (path.startsWith("/v1/me/tracks")) return 8_000;
    if (path.startsWith("/v1/me/playlists")) return 10_000;
    if (path.startsWith("/v1/me/top")) return 20_000;
    if (path.startsWith("/v1/me/player/recently-played")) return 15_000;
    return 5_000;
  } catch {
    return 0;
  }
}

function defaultStaleTtlMs(method: string, url: string): number {
  if (method !== "GET") return 0;
  try {
    const path = new URL(url).pathname;
    if (path.startsWith("/v1/me/player/devices")) return 12_000;
    if (path.startsWith("/v1/me/player/queue")) return 8_000;
    if (path.startsWith("/v1/me/player/currently-playing")) return 2_500;
    if (path.startsWith("/v1/me/player")) return 0;
    if (path.startsWith("/v1/me/tracks")) return 30_000;
    if (path.startsWith("/v1/me/playlists")) return 30_000;
    if (path.startsWith("/v1/me/top")) return 45_000;
    if (path.startsWith("/v1/me/player/recently-played")) return 20_000;
    if (path.startsWith("/v1/tracks/")) return 30_000;
    if (path.startsWith("/v1/artists/")) return 30_000;
    return 10_000;
  } catch {
    return 10_000;
  }
}

function defaultDedupeWindowMs(method: string, url: string): number {
  if (method !== "GET") return 300;
  try {
    const path = new URL(url).pathname;
    if (path.startsWith("/v1/me/player/devices")) return 900;
    if (path.startsWith("/v1/me/player/queue")) return 900;
    if (path.startsWith("/v1/me/player/currently-playing")) return 700;
    if (path.startsWith("/v1/me/player")) return 250;
    return 1_200;
  } catch {
    return 1_000;
  }
}

function canServeStaleForError(error: unknown): {
  reason: string;
  retryAfterMs: number | null;
} | null {
  if (!(error instanceof SpotifyApiError)) return null;
  if (error.status === 429) {
    return { reason: error.code || "RATE_LIMIT", retryAfterMs: error.retryAfterMs };
  }
  if (error.status >= 500) {
    return { reason: error.code || "SPOTIFY_UPSTREAM", retryAfterMs: error.retryAfterMs };
  }
  if (error.status === 0) {
    return {
      reason: error.code || "NETWORK_TRANSIENT",
      retryAfterMs: error.retryAfterMs,
    };
  }
  if (error.code === "UPSTREAM_CIRCUIT_OPEN" || error.code === "LOCAL_RATE_LIMIT") {
    return { reason: error.code, retryAfterMs: error.retryAfterMs };
  }
  return null;
}

export async function spotifyApiRequest<T>(params: {
  url: string;
  accessToken: string;
  correlationId?: string;
  activity?: string;
  method?: string;
  body?: unknown;
  timeoutMs?: number;
  maxAttempts?: number;
  userKey?: string;
  priority?: SpotifyRequestPriority;
  cacheTtlMs?: number;
  staleTtlMs?: number;
  dedupeWindowMs?: number;
  bypassCache?: boolean;
  useCommandBudget?: boolean;
  mutationKey?: string;
}): Promise<T | undefined> {
  const upstreamUrl = new URL(params.url);
  if (
    upstreamUrl.protocol !== "https:" ||
    upstreamUrl.hostname !== "api.spotify.com" ||
    upstreamUrl.port ||
    upstreamUrl.username ||
    upstreamUrl.password
  ) {
    throw new SpotifyApiError({
      status: 400,
      code: "INVALID_SPOTIFY_UPSTREAM",
      retryable: false,
      correlationId: params.correlationId || createCorrelationId(),
    });
  }
  const correlationId = params.correlationId || createCorrelationId();
  const method = String(params.method || "GET").toUpperCase();
  const timeoutMs = Math.min(20_000, Math.max(1000, params.timeoutMs || 15_000));
  const requestCost = getSpotifyRequestCost(upstreamUrl, method);
  const maxAttempts = Math.max(
    1,
    Math.min(4, Math.floor(params.maxAttempts ?? DEFAULT_FETCH_MAX_ATTEMPTS))
  );
  const group = endpointGroup(params.url);
  const path = endpointPath(params.url);
  const activity =
    typeof params.activity === "string" && params.activity.trim()
      ? params.activity.trim().replace(/\s+/g, "_").slice(0, 96)
      : `${method.toLowerCase()}:${group}`;
  const userKey = params.userKey || "anonymous";
  const upstreamCircuitKey = circuitKey({
    userKey,
    method,
    group,
    path,
  });
  const priority =
    params.priority || inferSpotifyRequestPriority({ method, url: params.url });
  const cacheTtlMs =
    typeof params.cacheTtlMs === "number"
      ? Math.max(0, Math.floor(params.cacheTtlMs))
      : defaultCacheTtlMs(method, params.url);
  const staleTtlMs =
    typeof params.staleTtlMs === "number"
      ? Math.max(0, Math.floor(params.staleTtlMs))
      : defaultStaleTtlMs(method, params.url);
  const dedupeWindowMs =
    typeof params.dedupeWindowMs === "number"
      ? Math.max(1, Math.floor(params.dedupeWindowMs))
      : defaultDedupeWindowMs(method, params.url);
  const minDedupeWindowMs = getMinDedupeWindowMs({ group, method });
  const effectiveDedupeWindowMs = Math.max(dedupeWindowMs, minDedupeWindowMs);
  const cacheVersion =
    method === "GET" && !params.bypassCache ? await getUserCacheVersion(userKey) : 0;
  const cacheKey = requestCacheKey({
    method,
    url: params.url,
    body: params.body,
    userKey,
    cacheVersion,
  });

  const staleCandidate =
    !params.bypassCache && cacheTtlMs > 0 && method === "GET"
      ? getCachedStaleValue<T>(cacheKey)
      : null;

  if (!params.bypassCache && cacheTtlMs > 0) {
    const cached = getCachedValue<T>(cacheKey);
    if (cached !== null) {
      incCounter("spotify_cache_hits_total", {
        endpoint: group,
        endpoint_path: path,
      });
      return cached;
    }
    incCounter("spotify_cache_misses_total", {
      endpoint: group,
      endpoint_path: path,
    });
  }

  try {
    return await coalesceInflight<T | undefined>(
      cacheKey,
      effectiveDedupeWindowMs,
      async () => {
        const deadline = performance.now() + (group.startsWith("me_player") && method !== "GET" ? 5_000 : 30_000);
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const started = Date.now();
          const circuitRetryAfterMs = getUpstreamCircuitRetryAfterMs(
            upstreamCircuitKey,
            started
          );
          if (circuitRetryAfterMs > 0) {
            incCounter("spotify_upstream_circuit_rejected_total", {
              endpoint: group,
              endpoint_path: path,
              method,
            });
            throw new SpotifyApiError({
              status: 503,
              code: "UPSTREAM_CIRCUIT_OPEN",
              retryAfterMs: circuitRetryAfterMs,
              retryable: true,
              correlationId,
            });
          }

          try {
            const minIntervalMs = params.useCommandBudget
              ? 0
              : getReadMinIntervalMs({ group, method });
            if (minIntervalMs > 0) {
              const pacingKey = `${userKey}:${group}:${method}`;
              const delayMs = reservePacingDelayMs(pacingKey, minIntervalMs, Date.now());
              if (delayMs > 0) {
                observeHistogram("spotify_read_pacing_delay_ms", delayMs, {
                  endpoint: group,
                  endpoint_path: path,
                  method,
                });
                await new Promise((resolve) => setTimeout(resolve, delayMs));
              }
            }

            const { result, responseText, rateLimit } = await scheduleSpotifyRequest({
              userKey,
              endpoint: group,
              priority,
              run: async () => {
                const budget = getSpotifyRequestBudget();
                const slot = await budget.waitForSlot(
                  method === "GET" && !params.useCommandBudget ? priority : "command",
                  requestCost,
                  getSpotifyCatalogItems(upstreamUrl, method),
                  Math.max(0, Math.min(2000, deadline - performance.now()))
                );
                if (!slot.allowed) {
                  throw new SpotifyApiError({
                    status: slot.reason === "SPOTIFY_REQUEST_TOO_LARGE" ? 400 : 429,
                    code: slot.reason,
                    retryAfterMs: slot.retryAfterMs,
                    retryable:
                      slot.reason !== "QUOTA_EXCEEDED" &&
                      slot.reason !== "SPOTIFY_REQUEST_TOO_LARGE",
                    correlationId,
                  });
                }
                const controller = new AbortController();
                const remainingMs = deadline - performance.now();
                if (remainingMs <= 0) {
                  slot.release();
                  throw new SpotifyApiError({ status: 503, code: "SPOTIFY_REQUEST_EXPIRED", retryable: false, correlationId });
                }
                const timeout = setTimeout(() => controller.abort(), Math.min(timeoutMs, remainingMs));
                try {
                  const body = params.body === undefined ? undefined : JSON.stringify(params.body);
                  const intent = method === "GET" ? null : beginSpotifyMutation(getSqlite(), {
                    userKey,
                    intentKey: params.mutationKey ?? correlationId,
                    url: upstreamUrl,
                    method,
                    body,
                  });
                  if (intent && intent.state !== "new") {
                    throw new SpotifyApiError({
                      status: 409,
                      code: intent.state === "pending" ? "SPOTIFY_MUTATION_UNCONFIRMED" : "SPOTIFY_MUTATION_ALREADY_RECORDED",
                      retryable: false, correlationId,
                    });
                  }
                  const result = await fetch(params.url, {
                    method,
                    redirect: "error",
                    headers: {
                      Authorization: `Bearer ${params.accessToken}`,
                      "Content-Type": "application/json",
                      "x-correlation-id": correlationId,
                    },
                    body,
                    signal: controller.signal,
                  });
                  if (result.status !== 429) {
                    const responseText = await result.text();
                    if (result.ok && intent) {
                      if (!isConfirmedSpotifyMutation(upstreamUrl, result.status, responseText)) {
                        throw new SpotifyApiError({ status: 502, code: "SPOTIFY_MUTATION_UNCONFIRMED", retryable: false, correlationId });
                      }
                      intent.finish("confirmed");
                    } else if ([400, 401, 403, 404].includes(result.status)) {
                      intent?.finish("rejected");
                    } else if (intent) {
                      throw new SpotifyApiError({ status: 502, code: "SPOTIFY_MUTATION_UNCONFIRMED", retryable: false, correlationId });
                    }
                    return { result, responseText, rateLimit: null };
                  }
                  const responseText = await result.text().catch(() => "");
                  const limit = readSpotify429(responseText, result.headers.get("Retry-After"), attempt);
                  if (limit.retryAfterMs !== null) limit.retryAfterMs += 50 + Math.floor(Math.random() * 251);
                  budget.block(limit);
                  if (limit.reason === "RATE_LIMIT") intent?.finish("rejected");
                  else if (limit.reason === "QUOTA_EXCEEDED") intent?.finish("stopped");
                  return { result, responseText, rateLimit: limit };
                } finally {
                  clearTimeout(timeout);
                  slot.release();
                }
              },
            });

            const durationMs = Date.now() - started;
            observeHistogram("spotify_api_latency_ms", durationMs, {
              endpoint: group,
              endpoint_path: path,
              method,
              priority,
            });
            recordSlowActivity({
              activity,
              endpointGroup: group,
              endpointPath: path,
              method,
              priority,
              statusCode: result.status,
              durationMs,
              correlationId,
            });
            incCounter("spotify_api_requests_total", {
              endpoint: group,
              endpoint_path: path,
              method,
              priority,
              status_class: `${Math.floor(result.status / 100)}xx`,
              status_code: String(result.status),
            });

            if (result.ok) {
              const cachePolicy = result.headers.get("Cache-Control") ?? "";
              const maxAge = /(?:^|,)\s*max-age=(\d+)/i.exec(cachePolicy);
              const upstreamTtlMs = maxAge ? Number(maxAge[1]) * 1000 : cacheTtlMs;
              const responseTtlMs = /(?:^|,)\s*(?:no-store|no-cache)\b/i.test(cachePolicy)
                ? 0 : Math.min(cacheTtlMs, upstreamTtlMs);
              const responseStaleTtlMs = /(?:^|,)\s*must-revalidate\b/i.test(cachePolicy) || maxAge ? 0 : staleTtlMs;
              await registerSpotifyRequestSuccess(userKey);
              registerUpstreamCircuitSuccess(upstreamCircuitKey);

              if (result.status === 204 || result.status === 205) {
                if (!params.bypassCache && responseTtlMs > 0 && method === "GET") {
                  setCachedValue(cacheKey, undefined, responseTtlMs, Date.now(), {
                    staleTtlMs: responseStaleTtlMs,
                  });
                }
                return undefined as T;
              }
              const text = responseText;
              if (!text) return undefined as T;
              const contentType = result.headers.get("Content-Type") ?? "";
              const isJson =
                contentType.includes("application/json") ||
                text.trim().startsWith("{") ||
                text.trim().startsWith("[");
              const parsed = (isJson ? JSON.parse(text) : text) as T;
              if (!params.bypassCache && responseTtlMs > 0 && method === "GET") {
                setCachedValue(cacheKey, parsed, responseTtlMs, Date.now(), {
                  staleTtlMs: responseStaleTtlMs,
                });
              }
              return parsed;
            }

            const text = responseText;
            const retryAfterMs =
              rateLimit ? rateLimit.retryAfterMs : parseRetryAfterMs(result.headers.get("Retry-After"));
            const code =
              rateLimit?.reason ??
              classifySpotifyErrorCode(result.status, text, group, method);
            const retryable = shouldRetrySpotifyRequest(result.status, method, code);
            const retryWaitMs = retryAfterMs ?? Math.min(500 * attempt * attempt, 5_000);
            incCounter("spotify_api_errors_total", {
              endpoint: group,
              endpoint_path: path,
              method,
              status_code: String(result.status),
              code,
            });
            const expected = isExpectedHttpCondition({
              status: result.status,
              endpointGroup: group,
              method,
              errorCode: code,
            });

            logEvent({
              level: retryable || expected ? "warn" : "error",
              event: "spotify_api_http_error",
              correlationId,
              endpointGroup: group,
              method,
              status: result.status,
              durationMs,
              errorCode: code,
              errorMessage: text.slice(0, 256),
              data: {
                activity,
                attempt,
                retryAfterMs,
                endpointPath: path,
              },
            });

            if (retryable && !rateLimit) {
              registerUpstreamCircuitFailure({
                key: upstreamCircuitKey,
                endpointGroup: group,
                endpointPath: path,
                method,
                correlationId,
                errorCode: code,
              });
            }

            if (rateLimit) {
              const waitMs = rateLimit.retryAfterMs;
              recordRateLimitActivity({
                activity,
                source: "spotify_http_429",
                endpointGroup: group,
                endpointPath: path,
                method,
                priority,
                statusCode: 429,
                retryAfterMs: waitMs,
                correlationId,
                attempt,
              });
              incCounter("spotify_rate_limit_activity_total", {
                activity,
                source: "spotify_http_429",
                endpoint: group,
                endpoint_path: path,
                method,
              });
              if (waitMs !== null) recordSpotifyRateLimitBackoff(waitMs);
            } else if (result.status >= 500) {
              await registerSpotifyRequestFailure(userKey, group);
            }

            if (
              retryable &&
              attempt < maxAttempts &&
              retryWaitMs <= MAX_INLINE_RETRY_WAIT_MS &&
              performance.now() + retryWaitMs + 300 < deadline
            ) {
              const waitMs =
                retryAfterMs != null
                  ? retryWaitMs
                  : jitterMs(retryWaitMs);
              incCounter("spotify_api_retries_total", {
                endpoint: group,
                endpoint_path: path,
                reason: code,
              });
              await new Promise((resolve) => setTimeout(resolve, waitMs));
              continue;
            }

            throw new SpotifyApiError({
              status: result.status,
              code,
              body: text,
              retryAfterMs,
              retryable,
              correlationId,
            });
          } catch (error) {
            if (error instanceof SpotifyApiError) {
              throw error;
            }

            if (error instanceof SpotifyRateLimitError) {
              recordRateLimitActivity({
                activity,
                source: "spotify_local_limiter",
                endpointGroup: group,
                endpointPath: path,
                method,
                priority,
                statusCode: 429,
                retryAfterMs: error.retryAfterMs,
                correlationId,
                attempt,
              });
              incCounter("spotify_rate_limit_activity_total", {
                activity,
                source: "spotify_local_limiter",
                endpoint: group,
                endpoint_path: path,
                method,
              });
              registerUpstreamCircuitFailure({
                key: upstreamCircuitKey,
                endpointGroup: group,
                endpointPath: path,
                method,
                correlationId,
                errorCode: "LOCAL_RATE_LIMIT",
              });
              throw new SpotifyApiError({
                status: 429,
                code: "LOCAL_RATE_LIMIT",
                body: error.message,
                retryAfterMs: error.retryAfterMs,
                retryable: true,
                correlationId,
              });
            }

            const durationMs = Date.now() - started;
            recordSlowActivity({
              activity,
              endpointGroup: group,
              endpointPath: path,
              method,
              priority,
              statusCode: 0,
              durationMs,
              correlationId,
            });
            const isAbort = error instanceof DOMException && error.name === "AbortError";
            const message = String((error as Error)?.message ?? error);
            const retryable =
              isAbort ||
              message.toLowerCase().includes("fetch") ||
              message.toLowerCase().includes("network") ||
              message.toLowerCase().includes("timeout");
            const networkCode = method !== "GET" ? "SPOTIFY_MUTATION_UNCONFIRMED" : isAbort
              ? "NETWORK_TIMEOUT"
              : retryable
                ? "NETWORK_TRANSIENT"
                : "NETWORK_FATAL";

            logEvent({
              level: retryable ? "warn" : "error",
              event: "spotify_api_network_error",
              correlationId,
              endpointGroup: group,
              method,
              durationMs,
              errorCode: networkCode,
              errorMessage: message.slice(0, 256),
              data: {
                attempt,
                endpointPath: path,
              },
            });

            await registerSpotifyRequestFailure(userKey, group);
            if (retryable) {
              registerUpstreamCircuitFailure({
                key: upstreamCircuitKey,
                endpointGroup: group,
                endpointPath: path,
                method,
                correlationId,
                errorCode: networkCode,
              });
            }

            if (method === "GET" && retryable && attempt < maxAttempts && performance.now() + 4_500 < deadline) {
              incCounter("spotify_api_retries_total", {
                endpoint: group,
                endpoint_path: path,
                reason: "NETWORK_TRANSIENT",
              });
              const base = Math.min(350 * attempt * attempt, 4_000);
              await new Promise((resolve) => setTimeout(resolve, jitterMs(base)));
              continue;
            }

            throw new SpotifyApiError({
              status: 0,
              code: networkCode,
              body: message,
              retryable: method === "GET" && retryable,
              correlationId,
            });
          }
        }

        throw new SpotifyApiError({
          status: 0,
          code: "RETRY_EXHAUSTED",
          correlationId,
          retryable: false,
        });
      },
      {
        crossInstance: method === "GET",
      }
    );
  } catch (error) {
    const staleFallback = canServeStaleForError(error);
    if (staleFallback && staleCandidate) {
      incCounter("spotify_cache_stale_served_total", {
        endpoint: group,
        endpoint_path: path,
        method,
        reason: staleFallback.reason,
      });
      observeHistogram("spotify_cache_stale_age_ms", staleCandidate.staleByMs, {
        endpoint: group,
        endpoint_path: path,
        method,
      });
      logEvent({
        level: "warn",
        event: "spotify_api_stale_fallback_served",
        correlationId,
        endpointGroup: group,
        method,
        errorCode: staleFallback.reason,
        data: {
          endpointPath: path,
          staleByMs: staleCandidate.staleByMs,
          retryAfterMs: staleFallback.retryAfterMs,
        },
      });
      return staleCandidate.value;
    }
    throw error;
  }
}

import { getAppAccessToken } from "@/lib/spotify/tokens";
import { getServerSession } from "next-auth";
import { getAuthOptions } from "@/lib/auth/options";
import { SpotifyFetchError } from "@/lib/spotify/errors";
import { createCorrelationId } from "@/lib/observability/correlation";
import { getValidAccessTokenForUser } from "@/lib/spotify/tokenManager";
import { SpotifyApiError, spotifyApiRequest } from "@/lib/spotify/spotifyApiClient";
import { bumpUserCacheVersion } from "@/lib/spotify/requestCache";
import {
  inferSpotifyRequestPriority,
  type SpotifyRequestPriority,
} from "@/lib/spotify/requestPriority";

const FETCH_TIMEOUT_MS = Number(process.env.SPOTIFY_FETCH_TIMEOUT_MS || "8000");

function mapToFetchError(
  error: unknown,
  fallbackCorrelationId: string
): SpotifyFetchError {
  if (error instanceof SpotifyApiError) {
    return new SpotifyFetchError(error.status, error.body || error.code, {
      code: error.code,
      retryAfterMs: error.retryAfterMs,
      correlationId: error.correlationId || fallbackCorrelationId,
    });
  }
  return new SpotifyFetchError(500, String(error), {
    code: "SPOTIFY_CLIENT_ERROR",
    correlationId: fallbackCorrelationId,
  });
}

export async function spotifyFetch<T>(args: {
  url: string;
  method?: string;
  body?: unknown;
  userLevel?: boolean;
  activity?: string;
  correlationId?: string;
  priority?: SpotifyRequestPriority;
  cacheTtlMs?: number;
  dedupeWindowMs?: number;
  bypassCache?: boolean;
  useCommandBudget?: boolean;
  mutationKey?: string;
}) {
  const {
    url,
    method = "GET",
    body,
    userLevel = false,
    activity,
    correlationId = createCorrelationId(),
    priority,
    cacheTtlMs,
    dedupeWindowMs,
    bypassCache = false,
    useCommandBudget,
    mutationKey,
  } = args;

  const normalizedMethod = method.toUpperCase();
  const resolvedPriority =
    priority || inferSpotifyRequestPriority({ method: normalizedMethod, url });

  try {
    if (!userLevel) {
      const appToken = await getAppAccessToken();
      return await spotifyApiRequest<T>({
        url,
        method: normalizedMethod,
        body,
        accessToken: appToken,
        timeoutMs: FETCH_TIMEOUT_MS,
        correlationId,
        activity,
        userKey: "app",
        priority: resolvedPriority,
        cacheTtlMs,
        dedupeWindowMs,
        bypassCache,
        useCommandBudget,
        mutationKey,
      });
    }

    const session = await getServerSession(getAuthOptions());
    const appUserId =
      typeof session?.appUserId === "string" && session.appUserId.trim()
        ? session.appUserId.trim()
        : null;
    if (!appUserId) {
      throw new SpotifyFetchError(401, "UserNotAuthenticated", {
        code: "UNAUTHENTICATED",
        correlationId,
      });
    }

    const tokenResult = await getValidAccessTokenForUser({
      userId: appUserId,
      correlationId,
    });

    if (!tokenResult.ok) {
      if (
        tokenResult.code === "MISSING_REFRESH_TOKEN" ||
        tokenResult.code === "INVALID_GRANT"
      ) {
        throw new SpotifyFetchError(401, tokenResult.code, {
          code: tokenResult.code,
          correlationId,
        });
      }
      throw new SpotifyFetchError(503, tokenResult.code, {
        code: tokenResult.code,
        correlationId,
      });
    }

    try {
      const result = await spotifyApiRequest<T>({
        url,
        method: normalizedMethod,
        body,
        accessToken: tokenResult.accessToken,
        timeoutMs: FETCH_TIMEOUT_MS,
        correlationId,
        activity,
        userKey: appUserId,
        priority: resolvedPriority,
        cacheTtlMs,
        dedupeWindowMs,
        bypassCache,
        useCommandBudget,
        mutationKey,
      });
      if (normalizedMethod !== "GET") {
        await bumpUserCacheVersion(appUserId);
      }
      return result;
    } catch (error) {
      if (error instanceof SpotifyApiError && error.status === 401) {
        const forced = await getValidAccessTokenForUser({
          userId: appUserId,
          correlationId,
          forceRefresh: true,
        });
        if (!forced.ok) {
          throw new SpotifyFetchError(401, forced.code, {
            code: forced.code,
            correlationId,
          });
        }
        const retried = await spotifyApiRequest<T>({
          url,
          method: normalizedMethod,
          body,
          accessToken: forced.accessToken,
          timeoutMs: FETCH_TIMEOUT_MS,
          correlationId,
          activity,
          userKey: appUserId,
          priority: resolvedPriority,
          cacheTtlMs,
          dedupeWindowMs,
          bypassCache,
          useCommandBudget,
          mutationKey,
        });
        if (normalizedMethod !== "GET") {
          await bumpUserCacheVersion(appUserId);
        }
        return retried;
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof SpotifyFetchError) {
      throw error;
    }
    throw mapToFetchError(error, correlationId);
  }
}

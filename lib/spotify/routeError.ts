import { SpotifyFetchError } from "./errors";

type SpotifyRouteErrorOptions = {
  notFoundCode?: string;
  forbiddenCode?: string;
};

export function mapSpotifyRouteError(
  error: unknown,
  options: SpotifyRouteErrorOptions = {}
) {
  if (error instanceof SpotifyFetchError) {
    if (error.code === "SPOTIFY_MUTATION_UNCONFIRMED" || error.code === "SPOTIFY_MUTATION_ALREADY_RECORDED") {
      return { code: error.code, status: 409 };
    }
    if (error.status === 401) return { code: "UNAUTHENTICATED", status: 401 };
    if (error.status === 403) {
      return { code: options.forbiddenCode ?? "FORBIDDEN", status: 403 };
    }
    if (error.status === 404) {
      return { code: options.notFoundCode ?? "NOT_FOUND", status: 404 };
    }
    if (error.status === 429) return { code: "SPOTIFY_RATE_LIMIT", status: 429 };
    return { code: "SPOTIFY_UPSTREAM", status: 502 };
  }
  if (String(error).includes("UserNotAuthenticated")) {
    return { code: "UNAUTHENTICATED", status: 401 };
  }
  return { code: "SPOTIFY_UPSTREAM", status: 502 };
}

export function spotifyLimitResponse(error: SpotifyFetchError, rateCode = "RATE_LIMIT") {
  const quotaExceeded = error.code === "QUOTA_EXCEEDED";
  const needsReview = error.code === "SPOTIFY_UNKNOWN_429";
  const retryAfter = error.retryAfterMs
    ? Math.max(1, Math.ceil(error.retryAfterMs / 1000))
    : undefined;
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (retryAfter !== undefined) headers.set("Retry-After", String(retryAfter));
  if (quotaExceeded || needsReview) headers.set("X-Spotify-Error", error.code);
  if (error.code.startsWith("SPOTIFY_") || error.code === "LOCAL_RATE_LIMIT") {
    headers.set("X-GSPlayer-Limit", error.code);
  }

  return Response.json(
    quotaExceeded
      ? {
          error: "QUOTA_EXCEEDED",
          message:
            "This Spotify feature is temporarily unavailable because the Personal quota is exhausted.",
          retryAfter,
          retryAutomatically: false,
        }
      : { error: needsReview ? error.code : rateCode, retryAfter, retryAutomatically: false },
    { status: 429, headers }
  );
}

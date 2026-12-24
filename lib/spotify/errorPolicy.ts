import { classifySpotify429 } from "../../worker/spotifyRateLimit.cjs";

export function classifySpotifyErrorCode(
  status: number,
  body: string,
  endpointGroup: string,
  method: string
): string {
  const lower = body.toLowerCase();
  const isPlayerEndpoint =
    endpointGroup === "me_player" || endpointGroup.startsWith("me_player_");
  if (status === 401) {
    if (lower.includes("invalid_grant")) return "INVALID_GRANT";
    return "UNAUTHENTICATED";
  }
  if (status === 403) {
    if (isPlayerEndpoint && /restriction\s+violated/i.test(body)) {
      return "RESTRICTION_VIOLATED";
    }
    return "FORBIDDEN";
  }
  if (status === 404) {
    if (isPlayerEndpoint) {
      return method === "GET" ? "NO_ACTIVE_DEVICE" : "PLAYER_NOT_FOUND";
    }
    if (endpointGroup === "me_player_devices") return "NO_CONNECT_DEVICE";
    return "NOT_FOUND";
  }
  if (status === 429) return classifySpotify429(body);
  if (status >= 500) return "SPOTIFY_UPSTREAM";
  return "SPOTIFY_REQUEST_FAILED";
}

export function shouldRetrySpotifyRequest(
  status: number,
  method: string,
  code: string
): boolean {
  if (method.toUpperCase() !== "GET") return false;
  if (status === 429) return code === "RATE_LIMIT";
  return [500, 502, 503, 504].includes(status);
}

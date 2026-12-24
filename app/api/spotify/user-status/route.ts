import { getServerSession } from "next-auth";
import { getAuthOptions } from "@/lib/auth/options";
import { missingScopes, scopeCapabilities } from "@/lib/spotify/scopes";
import { getCorrelationId, jsonNoStore } from "@/lib/api/guards";
import { spotifyFetch } from "@/lib/spotify/client";
import { SpotifyFetchError } from "@/lib/spotify/errors";
import { getSqlite } from "@/lib/db/client";
import { SpotifyUserProfileSchema } from "@/lib/spotify/schemas";
import { getSpotifyRequestBudget } from "@/lib/spotify/sharedRequestBudget";
import { buildUserSpotifyStatus, type UserStatusProfile } from "@/lib/spotify/userStatus";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const correlationId = getCorrelationId(req);
  const session = await getServerSession(getAuthOptions());
  const headers = { "x-correlation-id": correlationId };
  if (!session?.appUserId) {
    return jsonNoStore({ status: "LOGGED_OUT", correlationId }, 401, headers);
  }

  const scope = session.scope as string | undefined;
  const capabilities = scopeCapabilities(scope);
  const missing = missingScopes(scope);
  const tokenMetadata = getSqlite()
    .prepare("SELECT refresh_expires_at FROM oauth_tokens WHERE user_id = ?")
    .get(session.appUserId) as { refresh_expires_at: number | null } | undefined;
  const refreshExpiresAt = tokenMetadata?.refresh_expires_at ?? null;
  if (session.error === "INVALID_GRANT") {
    return jsonNoStore({ status: "ERROR_REVOKED", correlationId }, 401, headers);
  }
  if (!tokenMetadata || (refreshExpiresAt && refreshExpiresAt <= Date.now())) {
    return jsonNoStore(
      { status: "ERROR_REAUTH_REQUIRED", refreshExpiresAt, correlationId },
      401,
      headers
    );
  }

  const sessionProfile: UserStatusProfile = {
    id: session.spotifyUserId,
    display_name: session.user?.name ?? undefined,
    images: session.user?.image ? [{ url: session.user.image }] : [],
    product: session.spotifyProduct,
  };
  const respond = (
    profile: UserStatusProfile,
    block?: { reason: string; retryAfterMs: number | null }
  ) =>
    jsonNoStore(
      {
        ...buildUserSpotifyStatus({
          profile,
          refreshExpiresAt,
          missingScopes: missing,
          block,
        }),
        capabilities,
        correlationId,
      },
      200,
      headers
    );

  const block = getSpotifyRequestBudget().getBlock();
  if (block) return respond(sessionProfile, block);
  if (session.error === "REFRESH_TEMPORARY_FAILURE") {
    return jsonNoStore({ status: "ERROR_NETWORK", correlationId }, 502, headers);
  }
  if (new URL(req.url).searchParams.get("local") === "1") return respond(sessionProfile);
  try {
    const spotifyProfile = SpotifyUserProfileSchema.parse(
      await spotifyFetch({
        url: "https://api.spotify.com/v1/me",
        userLevel: true,
        activity: "user_status_profile",
        priority: "background",
        cacheTtlMs: 15 * 60_000,
        dedupeWindowMs: 5_000,
        correlationId,
      })
    );
    return respond({
      ...sessionProfile,
      id: spotifyProfile.id ?? sessionProfile.id,
      display_name: spotifyProfile.display_name ?? sessionProfile.display_name,
      images: spotifyProfile.images ?? sessionProfile.images,
      product: spotifyProfile.product ?? sessionProfile.product,
    });
  } catch (error) {
    if (error instanceof SpotifyFetchError) {
      if (error.status === 401) {
        return jsonNoStore({ status: "ERROR_REVOKED", correlationId }, 401, headers);
      }
      if (error.status === 429) {
        return respond(sessionProfile, {
          reason: error.code,
          retryAfterMs: error.retryAfterMs,
        });
      }
    }
    return jsonNoStore({ status: "ERROR_NETWORK", correlationId }, 502, headers);
  }
}

const REAUTH_SOON_MS = 14 * 24 * 60 * 60 * 1000;

export type UserStatusProfile = {
  id?: string;
  display_name?: string;
  images: Array<{ url: string }>;
  product?: string;
};

export type UserSpotifyAvailability = {
  reason: string;
  retryAfter?: number;
};

export function buildUserSpotifyStatus({
  profile,
  refreshExpiresAt,
  missingScopes,
  block,
  now = Date.now(),
}: {
  profile: UserStatusProfile;
  refreshExpiresAt: number | null;
  missingScopes: string[];
  block?: { reason: string; retryAfterMs: number | null };
  now?: number;
}) {
  const status =
    refreshExpiresAt && refreshExpiresAt - now < REAUTH_SOON_MS
      ? "OK_REAUTH_SOON"
      : missingScopes.length > 0
        ? "OK_LIMITED"
        : "OK";
  const spotifyAvailability: UserSpotifyAvailability | undefined = block && {
    reason: block.reason,
    retryAfter: block.retryAfterMs ? Math.ceil(block.retryAfterMs / 1000) : undefined,
  };
  return { status, profile, missingScopes, refreshExpiresAt, spotifyAvailability };
}

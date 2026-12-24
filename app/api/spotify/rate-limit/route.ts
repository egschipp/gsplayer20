import { jsonNoStore, requireAdminUser, requireSameOrigin } from "@/lib/api/guards";
import { getSpotifyRequestBudget } from "@/lib/spotify/sharedRequestBudget";

export const runtime = "nodejs";

export async function GET() {
  const now = Date.now();
  try {
    return jsonNoStore({ ...getSpotifyRequestBudget().getStatus(now), now, asOf: now });
  } catch {
    return jsonNoStore({ version: 2, health: "unavailable", now }, 503);
  }
}

export async function POST(request: Request) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const { session, response } = await requireAdminUser();
  if (response) return response;
  const body = await request.json().catch(() => null);
  const reason = typeof body?.reason === "string" ? body.reason : "";
  const note = typeof body?.note === "string" ? body.note.trim() : "";
  if (!["QUOTA_EXCEEDED", "SPOTIFY_UNKNOWN_429"].includes(reason) || !note || note.length > 300) {
    return jsonNoStore({ error: "REVIEW_DETAILS_REQUIRED" }, 400);
  }
  const ok = getSpotifyRequestBudget().review({
    reason,
    reviewer: session.appUserId as string,
    note,
  });
  return jsonNoStore({ ok }, ok ? 200 : 409);
}

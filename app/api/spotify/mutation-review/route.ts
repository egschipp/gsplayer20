import { getSqlite } from "@/lib/db/client";
import { jsonNoStore, requireAdminUser, requireSameOrigin } from "@/lib/api/guards";
import { getPendingSpotifyMutations, reviewSpotifyMutation } from "@/lib/spotify/mutationIntents";

export const runtime = "nodejs";

export async function GET() {
  const { session, response } = await requireAdminUser();
  if (response) return response;
  return jsonNoStore({ pending: getPendingSpotifyMutations(getSqlite(), session.appUserId as string) });
}

export async function POST(request: Request) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const { session, response } = await requireAdminUser();
  if (response) return response;
  const body = await request.json().catch(() => null);
  const intentKey = typeof body?.intentKey === "string" ? body.intentKey : "";
  const outcome = body?.outcome;
  const note = typeof body?.note === "string" ? body.note.trim() : "";
  if (!intentKey || intentKey.length > 128 || !note || note.length > 300 ||
      (outcome !== "confirmed" && outcome !== "stopped")) {
    return jsonNoStore({ error: "REVIEW_DETAILS_REQUIRED" }, 400);
  }
  const ok = reviewSpotifyMutation(getSqlite(), { userKey: session.appUserId as string, intentKey, note, outcome });
  return jsonNoStore({ ok }, ok ? 200 : 409);
}

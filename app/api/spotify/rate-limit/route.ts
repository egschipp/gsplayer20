import { jsonNoStore } from "@/lib/api/guards";
import { getSpotifyRequestBudget } from "@/lib/spotify/sharedRequestBudget";

export const runtime = "nodejs";

export async function GET() {
  const now = Date.now();
  return jsonNoStore({ ...getSpotifyRequestBudget().getStatus(now), now });
}

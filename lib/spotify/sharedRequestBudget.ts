import { getSqlite } from "@/lib/db/client";
import { createSpotifyRequestBudget } from "../../worker/spotifyRateLimit.cjs";

let budget: ReturnType<typeof createSpotifyRequestBudget> | undefined;

export function getSpotifyRequestBudget() {
  budget ??= createSpotifyRequestBudget(getSqlite());
  return budget;
}

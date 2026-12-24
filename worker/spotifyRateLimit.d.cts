import type Database from "better-sqlite3";

type Priority = "foreground" | "default" | "background" | "command";
type Block = { allowed: false; retryAfterMs: number | null; reason: string };
type Slot = { allowed: true; release: () => void } | Block;
export type SpotifyBudgetStatus = {
  version: 2;
  health: "ok";
  minStartGapMs: number;
  capabilities: Array<{
    kind: "playback" | "liveReading" | "mutations" | "background";
    state: "available" | "review_required" | "paused";
    reason: string | null;
    earliestRetryAt: number | null;
  }>;
  upstreamPauses: Array<{ reason: string; earliestRetryAt: number | null; requiresReview: boolean }>;
  block: Block | null;
  foregroundWait: Block | null;
  readWait: Block | null;
  backgroundWait: Block | null;
  windows: Array<{
    seconds: number;
    httpRequests: number;
    catalogItems: number;
    total: number;
    background: number;
    used: number;
    backgroundUsed: number;
  }>;
};

export function getSpotifyCatalogItems(url: string | URL, method?: string): number;
export function getSpotifyRequestCost(url: string | URL, method?: string): number;
export function parseRetryAfterMs(header: string | null, now?: number): number | null;
export function classifySpotify429(body: string): "QUOTA_EXCEEDED" | "RATE_LIMIT" | "SPOTIFY_UNKNOWN_429";
export function readSpotify429(
  body: string,
  retryAfter: string | null,
  attempt?: number,
  now?: number
): { reason: ReturnType<typeof classifySpotify429>; retryAfterMs: number | null };
export function createSpotifyRequestBudget(db: Database.Database): {
  reserve(source: Priority, now?: number, cost?: number, catalogItems?: number): Slot;
  waitForSlot(source: Priority, cost?: number, catalogItems?: number, waitMs?: number): Promise<Slot>;
  getBlock(now?: number): Block | null;
  getNextBackgroundSlot(now?: number): Block | null;
  getStatus(now?: number): SpotifyBudgetStatus;
  review(args: { reason: string; reviewer: string; note: string; now?: number }): boolean;
  block(args: { retryAfterMs: number | null; reason: string; now?: number }): void;
};

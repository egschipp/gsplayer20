import type Database from "better-sqlite3";

type Priority = "foreground" | "default" | "background" | "command";
type Block = { allowed: false; retryAfterMs: number; reason: string };
type Slot = { allowed: true; release: () => void } | Block;
export type SpotifyBudgetStatus = {
  block: Block | null;
  foregroundWait: Block | null;
  readWait: Block | null;
  backgroundWait: Block | null;
  windows: Array<{
    seconds: number;
    total: number;
    background: number;
    used: number;
    backgroundUsed: number;
  }>;
};

export function getSpotifyRequestCost(url: string | URL, method?: string): number;
export function parseRetryAfterMs(header: string | null, now?: number): number | null;
export function classifySpotify429(body: string): "QUOTA_EXCEEDED" | "RATE_LIMIT";
export function readSpotify429(
  body: string,
  retryAfter: string | null
): { reason: ReturnType<typeof classifySpotify429>; retryAfterMs: number };
export function createSpotifyRequestBudget(db: Database.Database): {
  reserve(source: Priority, now?: number, cost?: number): Slot;
  waitForSlot(source: Priority, cost?: number): Promise<Slot>;
  getBlock(now?: number): Block | null;
  getNextBackgroundSlot(now?: number): Block | null;
  getStatus(now?: number): SpotifyBudgetStatus;
  block(args: { retryAfterMs: number; reason: string; now?: number }): void;
};

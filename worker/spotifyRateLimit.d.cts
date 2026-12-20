import type Database from "better-sqlite3";

type Priority = "foreground" | "default" | "background";
type Block = { allowed: false; retryAfterMs: number; reason: string };
type Slot = { allowed: true } | Block;

export function parseRetryAfterMs(header: string | null, now?: number): number | null;
export function classifySpotify429(body: string): "QUOTA_EXCEEDED" | "RATE_LIMIT";
export function readSpotify429(
  body: string,
  retryAfter: string | null
): { reason: ReturnType<typeof classifySpotify429>; retryAfterMs: number };
export function createSpotifyRequestBudget(db: Database.Database): {
  reserve(source: Priority, now?: number): Slot;
  waitForSlot(source: Priority): Promise<Slot>;
  getBlock(now?: number): Block | null;
  block(args: { retryAfterMs: number; reason: string; now?: number }): void;
};

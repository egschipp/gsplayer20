import { NextResponse } from "next/server";
import { getSqlite } from "@/lib/db/client";
import { cryptoRandomId } from "@/lib/db/queries";
import {
  getRequestIp,
  rateLimitResponse,
  requireAppUser,
  requireSameOrigin,
} from "@/lib/api/guards";

export const runtime = "nodejs";

const jobMap: Record<string, string> = {
  tracks_initial: "SYNC_TRACKS_INITIAL",
  tracks_incremental: "SYNC_TRACKS_INCREMENTAL",
  playlists: "SYNC_PLAYLISTS",
  playlist_items: "SYNC_PLAYLIST_ITEMS",
  artists: "SYNC_ARTISTS",
  track_metadata: "SYNC_TRACK_METADATA",
  covers: "SYNC_COVERS",
};

const SPOTIFY_ID_REGEX = /^[A-Za-z0-9]{22}$/;

function clampInt(value: unknown, min: number, max: number, fallback: number) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(Math.floor(parsed), max));
}

function normalizePayload(type: string, payload: unknown) {
  const raw =
    payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};

  if (
    type === "SYNC_TRACKS_INITIAL" ||
    type === "SYNC_TRACKS_INCREMENTAL" ||
    type === "SYNC_PLAYLISTS"
  ) {
    return {
      offset: clampInt(raw.offset, 0, 500_000, 0),
      limit: clampInt(raw.limit, 1, 50, 50),
      maxPagesPerRun: clampInt(raw.maxPagesPerRun, 1, 100, 10),
    };
  }

  if (type === "SYNC_PLAYLIST_ITEMS") {
    const playlistId =
      typeof raw.playlistId === "string" && SPOTIFY_ID_REGEX.test(raw.playlistId)
        ? raw.playlistId
        : null;

    if (!playlistId) {
      return null;
    }

    return {
      playlistId,
      snapshotId:
        typeof raw.snapshotId === "string" ? raw.snapshotId.slice(0, 128) : null,
      offset: clampInt(raw.offset, 0, 200_000, 0),
      limit: clampInt(raw.limit, 1, 50, 50),
      maxPagesPerRun: clampInt(raw.maxPagesPerRun, 1, 100, 10),
      runId: typeof raw.runId === "string" ? raw.runId.slice(0, 64) : undefined,
    };
  }

  if (
    type === "SYNC_ARTISTS" ||
    type === "SYNC_TRACK_METADATA" ||
    type === "SYNC_COVERS"
  ) {
    return {
      cursor: typeof raw.cursor === "string" ? raw.cursor.slice(0, 128) : "",
      limit: clampInt(raw.limit, 1, 50, 50),
      maxBatches: clampInt(raw.maxBatches, 1, 100, 20),
    };
  }

  return {};
}

export async function POST(req: Request) {
  const originCheck = requireSameOrigin(req);
  if (originCheck) return originCheck;

  const ip = getRequestIp(req);
  const body = await req.json().catch(() => ({}));
  const libraryUpdate = body?.type === "library";
  const type = jobMap[body?.type] ?? null;
  const rlKey = libraryUpdate ? `sync:library:${ip}` : type ? `sync:${type}:${ip}` : `sync:${ip}`;
  const rl = await rateLimitResponse({
    key: rlKey,
    limit: 30,
    windowMs: 60_000,
    includeRetryAfter: true,
  });
  if (rl) return rl;

  const { session, response } = await requireAppUser();
  if (response) return response;

  if (libraryUpdate) {
    const db = getSqlite();
    const userId = session.appUserId as string;
    const steps = [
      ["SYNC_TRACKS_INITIAL", "tracks", { offset: 0, limit: 50, maxPagesPerRun: 50 }],
      ["SYNC_PLAYLISTS", "playlists", {}],
      ["SYNC_ARTISTS", "artists", {}],
      ["SYNC_TRACK_METADATA", "track_metadata", {}],
      ["SYNC_COVERS", "covers", {}],
    ] as const;
    const operationId = cryptoRandomId();
    const now = Date.now();
    const jobIds = db.transaction(() => steps.map(([jobType, resource, payload]) => {
      const existing = db.prepare(`
        SELECT id FROM jobs WHERE user_id = ? AND sync_key = ? AND status IN ('queued', 'running')
      `).get(userId, jobType) as { id: string } | undefined;
      if (existing) return existing.id;
      const jobId = cryptoRandomId();
      db.prepare(`
        INSERT INTO jobs (id, user_id, type, sync_key, payload, run_after, status, created_at, updated_at, operation_id)
        VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
      `).run(jobId, userId, jobType, jobType, JSON.stringify(payload), now, now, now, operationId);
      db.prepare(`
        INSERT INTO sync_state (user_id, resource, status, updated_at) VALUES (?, ?, 'queued', ?)
        ON CONFLICT(user_id, resource) DO UPDATE SET
          status='queued', updated_at=excluded.updated_at, retry_after_at=NULL, last_error_code=NULL
      `).run(userId, resource, now);
      return jobId;
    })).immediate();
    return NextResponse.json({ operationId, jobIds, status: "queued" });
  }

  if (!type) {
    return NextResponse.json({ error: "INVALID_TYPE" }, { status: 400 });
  }

  const normalizedPayload = normalizePayload(type, body?.payload);
  if (normalizedPayload === null) {
    return NextResponse.json({ error: "INVALID_PAYLOAD" }, { status: 400 });
  }

  const userId = session.appUserId as string;
  const playlist = "playlistId" in normalizedPayload ? normalizedPayload : null;
  const syncKey = playlist
    ? `${type}:${playlist.playlistId}:${playlist.snapshotId ?? ""}`
    : type;
  const resourceByType: Record<string, string> = {
    SYNC_PLAYLISTS: "playlists",
    SYNC_ARTISTS: "artists",
    SYNC_TRACK_METADATA: "track_metadata",
    SYNC_COVERS: "covers",
  };
  const resource = playlist
    ? `playlist_items:${playlist.playlistId}`
    : (resourceByType[type] ?? "tracks");
  const db = getSqlite();
  const result = db
    .transaction(() => {
      const existing = db
        .prepare(
          "SELECT id AS jobId, status FROM jobs WHERE user_id=? AND sync_key=? AND status IN ('queued','running')"
        )
        .get(userId, syncKey) as { jobId: string; status: string } | undefined;
      if (existing) return existing;

      const jobId = cryptoRandomId();
      const now = Date.now();
      db.prepare(
        `INSERT INTO jobs (id, user_id, type, sync_key, payload, run_after, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`
      ).run(
        jobId,
        userId,
        type,
        syncKey,
        JSON.stringify(normalizedPayload),
        now,
        now,
        now
      );
      db.prepare(
        `INSERT INTO sync_state (user_id, resource, status, updated_at)
      VALUES (?, ?, 'queued', ?)
      ON CONFLICT(user_id, resource) DO UPDATE SET
        status='queued', updated_at=excluded.updated_at, retry_after_at=NULL, last_error_code=NULL`
      ).run(userId, resource, now);
      return { jobId, status: "queued" };
    })
    .immediate();
  return NextResponse.json(result);
}

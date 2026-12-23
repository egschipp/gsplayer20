"use client";

import { useEffect, useState } from "react";
import type { SpotifyBudgetStatus } from "../../worker/spotifyRateLimit.cjs";

type Status = SpotifyBudgetStatus & { now: number };

const windowLabels: Record<number, string> = {
  30: "30 seconden",
  3600: "1 uur",
  86400: "24 uur",
};

function pauseLabel(status: Status) {
  if (status.block?.reason === "QUOTA_EXCEEDED") return "Personal-quotum bereikt";
  if (status.block) return "Spotify-ratelimiet bereikt";
  if (status.foregroundWait) return "Lokaal budget bereikt";
  if (status.readWait) return "Uitlezen tijdelijk gepauzeerd";
  if (status.backgroundWait) return "Achtergrond tijdelijk gepauzeerd";
  return "Binnen lokaal budget";
}

export default function SpotifyRateLimitStatus() {
  const [status, setStatus] = useState<Status | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    async function refresh() {
      try {
        const response = await fetch("/api/spotify/rate-limit", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Status unavailable");
        const data = (await response.json()) as Status;
        if (controller.signal.aborted) return;
        setStatus(data);
        setUnavailable(false);
      } catch {
        if (!controller.signal.aborted) setUnavailable(true);
      }
    }
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 15_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, []);

  const blocking = status?.block ?? status?.foregroundWait;
  const limited = status?.readWait ?? status?.backgroundWait;
  const pause = blocking ?? limited;
  const summary = unavailable
    ? "Status niet beschikbaar"
    : status
      ? pauseLabel(status)
      : "Status laden";
  return (
    <details className="nav-spotify-limits">
      <summary
        className={
          blocking || unavailable
            ? "pill pill-warn"
            : limited
              ? "pill"
              : "pill pill-success"
        }
      >
        <span>Spotify-limiet</span>
        <span role="status">{summary}</span>
      </summary>
      <div className="spotify-limits-panel panel">
        {pause && status ? (
          <p>
            {blocking ? "Gepauzeerd tot" : "Achtergrond of uitlezen hervat om"}{" "}
            {new Date(status.now + pause.retryAfterMs).toLocaleString("nl-NL")}
          </p>
        ) : null}
        {status ? (
          <>
            <p>Verbruik binnen de lokale aanvraagbudgetten van GSPlayer</p>
            <dl>
              {status.windows.map((window) => (
                <div key={window.seconds}>
                  <dt>{windowLabels[window.seconds]}</dt>
                  <dd>
                    {window.used}/{window.total} totaal · {window.backgroundUsed}/
                    {window.background} achtergrond
                  </dd>
                </div>
              ))}
            </dl>
          </>
        ) : null}
      </div>
    </details>
  );
}

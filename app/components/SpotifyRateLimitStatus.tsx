"use client";

import { useEffect, useState } from "react";
import SpotifyLimitDetails, { spotifyLimitLabel, type SpotifyLimitSnapshot } from "./SpotifyLimitDetails";

export default function SpotifyRateLimitStatus() {
  const [status, setStatus] = useState<SpotifyLimitSnapshot | null>(null);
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
        const data = (await response.json()) as SpotifyLimitSnapshot;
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
  const summary = unavailable
    ? "Status niet beschikbaar"
    : status
      ? spotifyLimitLabel(status)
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
        <span className="rate-limit-help-label">Uitleg</span>
      </summary>
      <div className="spotify-limits-panel panel">
        {status && !unavailable && <SpotifyLimitDetails status={status} />}
        <details className="rate-limit-help">
          <summary>Wat betekenen de statussen?</summary>
          <p><b>Lokaal budget</b> is de ruimte die GSPlayer zelf voor aanvragen reserveert.</p>
          <p><b>Achtergrond gepauzeerd</b> betekent dat automatische sync en metadata wachten.</p>
          <p><b>Uitlezen gepauzeerd</b> betekent dat live gegevens wachten. Opgeslagen gegevens blijven zichtbaar.</p>
          <p><b>Spotify-ratelimiet</b> is een tijdelijke afwijzing van Spotify.</p>
          <p><b>Personal-quotum bereikt</b> stopt de getroffen opdracht. Controle kan nodig zijn.</p>
        </details>
      </div>
    </details>
  );
}

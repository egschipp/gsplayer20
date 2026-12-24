import type { SpotifyBudgetStatus } from "../../worker/spotifyRateLimit.cjs";

export type SpotifyLimitSnapshot = SpotifyBudgetStatus & { now: number };

const periods: Record<number, string> = { 30: "30 seconden", 3600: "1 uur", 86400: "24 uur" };

export function spotifyLimitLabel(status: SpotifyLimitSnapshot) {
  if (status.block?.reason === "QUOTA_EXCEEDED") return "Personal-quotum bereikt";
  if (status.block?.reason === "SPOTIFY_UNKNOWN_429") return "Spotify-afwijzing vereist controle";
  if (status.block) return "Spotify-ratelimiet bereikt";
  if (status.foregroundWait) return "Lokaal budget bereikt";
  if (status.readWait) return "Uitlezen tijdelijk gepauzeerd";
  if (status.backgroundWait) return "Achtergrond tijdelijk gepauzeerd";
  return "Binnen lokaal budget";
}

export default function SpotifyLimitDetails({ status }: { status: SpotifyLimitSnapshot }) {
  const all = status.block ?? status.foregroundWait;
  const labels = {
    playback: "Afspeelbediening",
    liveReading: "Live gegevens ophalen",
    mutations: "Wijzigingen in Spotify",
    background: "Automatische synchronisatie",
  };
  const capabilities = status.capabilities ?? ([
    ["playback", all],
    ["liveReading", all ?? status.readWait],
    ["mutations", all],
    ["background", all ?? status.backgroundWait],
  ] as const).map(([kind, wait]) => ({
    kind,
    state: !wait ? "available" : wait.retryAfterMs === null ? "review_required" : "paused",
    earliestRetryAt: wait?.retryAfterMs == null ? null : status.now + wait.retryAfterMs,
  }));
  const review = status.upstreamPauses?.some((pause) => pause.requiresReview);
  return (
    <>
      <dl className="settings-status-list">
        {capabilities.map(({ kind, state, earliestRetryAt }) => (
          <div key={kind}>
            <dt>{labels[kind]}</dt>
            <dd>{state === "available" ? "Beschikbaar" : earliestRetryAt === null ? "Controle nodig"
              : `Gepauzeerd tot ${new Date(earliestRetryAt).toLocaleString("nl-NL")}`}</dd>
          </div>
        ))}
      </dl>
      {review && <p>Spotify gaf een onduidelijke afwijzing of geen wachttijd voor het quotum. Controle is nodig voordat de app deze pauze opheft.</p>}
      {status.block?.reason === "QUOTA_EXCEEDED" && <p>De getroffen opdracht is gestopt. Start na de pauze zelf een nieuwe opdracht.</p>}
      {status.block && <p>Lokaal opgeslagen gegevens blijven zichtbaar.</p>}
      <details>
        <summary>Lokaal gebruik per periode</summary>
        <dl className="settings-status-list">
          {status.windows.map((window) => (
            <div key={window.seconds}>
              <dt>{periods[window.seconds] ?? `${window.seconds} seconden`}</dt>
              <dd>
                {window.used}/{window.total} totaal · {window.backgroundUsed}/{window.background} achtergrond
                {window.httpRequests !== undefined && (
                  <small className="spotify-limit-usage">{window.httpRequests} HTTP-verzoeken · {window.catalogItems} catalogusitems</small>
                )}
              </dd>
            </div>
          ))}
        </dl>
      </details>
    </>
  );
}

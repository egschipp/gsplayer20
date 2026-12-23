"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { clientFetch } from "@/lib/http/clientFetch";
import type { SpotifyBudgetStatus } from "../../worker/spotifyRateLimit.cjs";

type LibraryStatus = {
  counts: { user_playlists: number; user_saved_tracks: number };
  sync: { running: boolean; staleRunning: number; lastSuccessfulAt: number | null };
};
type AccountStatus = {
  status: string;
  capabilities?: { playback: boolean };
  profile?: { display_name?: string };
};
type BudgetStatus = SpotifyBudgetStatus & { now: number };
type Snapshot = {
  library: LibraryStatus;
  account: AccountStatus | null;
  budget: BudgetStatus | null;
  worker: { status: string } | null;
};

const dateTime = new Intl.DateTimeFormat("nl-NL", {
  dateStyle: "medium",
  timeStyle: "short",
});
const number = new Intl.NumberFormat("nl-NL");
const periods: Record<number, string> = { 30: "30 seconden", 3600: "1 uur", 86400: "24 uur" };

async function readStatus<T>(path: string): Promise<T | null> {
  try {
    const response = await clientFetch(path);
    return response.ok ? (await response.json() as T) : null;
  } catch {
    return null;
  }
}

function connectSpotify() {
  window.location.assign(new URL("/api/auth/login", window.location.origin));
}

export default function MonitoringDashboard() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [refreshing, setRefreshing] = useState(true);
  const [statusError, setStatusError] = useState("");
  const [signIn, setSignIn] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState("");
  const refreshPending = useRef(false);

  const refresh = useCallback(async () => {
    if (refreshPending.current) return;
    refreshPending.current = true;
    setRefreshing(true);
    try {
      const libraryResponse = await clientFetch("/api/spotify/db-status");
      setSignIn(libraryResponse.status === 401);
      if (libraryResponse.status === 401 || libraryResponse.status === 403) {
        setSnapshot(null);
        const details = await libraryResponse.json().catch(() => null);
        setStatusError(
          libraryResponse.status === 401
            ? "Meld je aan met Spotify om de instellingen te openen."
            : details?.error === "ADMIN_NOT_CONFIGURED"
              ? "Er is nog geen beheerder ingesteld voor deze pagina."
              : "Dit Spotify-account heeft geen toegang tot deze instellingen."
        );
        return;
      }
      if (!libraryResponse.ok) throw new Error("Status unavailable");
      const library = await libraryResponse.json() as LibraryStatus;
      const [account, budget, worker] = await Promise.all([
        readStatus<AccountStatus>("/api/spotify/user-status?local=1"),
        readStatus<BudgetStatus>("/api/spotify/rate-limit"),
        readStatus<Snapshot["worker"]>("/api/spotify/worker-health"),
      ]);
      setSnapshot({ library, account, budget, worker });
      setStatusError("");
    } catch {
      setStatusError("De status kon niet worden vernieuwd.");
    } finally {
      refreshPending.current = false;
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function syncLibrary() {
    setSyncing(true);
    setSyncMessage("");
    let queued = 0;
    try {
      for (const type of ["tracks_initial", "playlists", "artists", "track_metadata", "covers"]) {
        const response = await clientFetch("/api/spotify/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type, ...(type === "tracks_initial" && { payload: { maxPagesPerRun: 50 } }) }),
        });
        if (!response.ok) throw new Error("Sync request failed");
        queued += 1;
      }
      setSyncMessage("De bibliotheekupdate staat in de wachtrij.");
    } catch {
      setSyncMessage(queued
        ? "Een deel van de update staat in de wachtrij. Probeer het later opnieuw."
        : "De update kon niet worden ingepland. Probeer het opnieuw.");
    } finally {
      await refresh();
      setSyncing(false);
    }
  }

  const account = snapshot?.account;
  const connected = account?.status === "OK" || account?.status === "OK_LIMITED" || account?.status === "OK_REAUTH_SOON";
  const budget = snapshot?.budget;
  const wait = budget?.block ?? budget?.foregroundWait ?? budget?.readWait ?? budget?.backgroundWait;
  const budgetLabel = budget?.block?.reason === "QUOTA_EXCEEDED"
    ? "Spotify heeft het quotum gepauzeerd"
    : budget?.block ? "Spotify heeft aanvragen gepauzeerd"
    : budget?.foregroundWait ? "Lokaal aanvraagbudget bereikt"
    : budget?.readWait ? "Leesverzoeken gepauzeerd"
    : budget?.backgroundWait ? "Achtergrondtaken gepauzeerd"
    : budget ? "Binnen het lokale budget" : "Status niet beschikbaar";

  return (
    <main id="main-content" tabIndex={-1} className="page settings-page ops-page">
      <section className="card ops-shell settings-shell">
        <header className="ops-control-header settings-heading">
          <h1>Instellingen</h1>
          <button type="button" className="btn btn-secondary" disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? "Status laden…" : "Status vernieuwen"}
          </button>
        </header>
        {statusError && (
          <div className="ops-inline-alert ops-tone-warn" role="status">
            {statusError} {snapshot && "Je ziet de laatst opgehaalde gegevens."}
          </div>
        )}
        {signIn && <button type="button" className="btn btn-primary" onClick={connectSpotify}>Verbinden met Spotify</button>}
        {snapshot && (
          <div className="settings-overview-grid">
            <section className="panel settings-card" aria-labelledby="settings-spotify">
              <h2 id="settings-spotify">Spotify</h2>
              <dl className="settings-status-list">
                <div><dt>Verbinding</dt><dd>{connected ? account?.profile?.display_name || "Verbonden" : "Status of verbinding niet beschikbaar"}</dd></div>
                <div><dt>Afspeelrechten</dt><dd>{connected ? (account?.capabilities?.playback ? "In orde" : "Opnieuw verbinden") : "Onbekend"}</dd></div>
              </dl>
              {account?.status === "OK_REAUTH_SOON" && <p>Je Spotify-sessie verloopt binnenkort.</p>}
              {(!connected || !account?.capabilities?.playback || account.status === "OK_REAUTH_SOON") && (
                <button type="button" className="btn btn-primary" onClick={connectSpotify}>Spotify opnieuw verbinden</button>
              )}
            </section>

            <section className="panel settings-card" aria-labelledby="settings-library">
              <h2 id="settings-library">Bibliotheek</h2>
              <dl className="settings-counts">
                <div><dt>Afspeellijsten</dt><dd>{number.format(snapshot.library.counts.user_playlists)}</dd></div>
                <div><dt>Opgeslagen nummers</dt><dd>{number.format(snapshot.library.counts.user_saved_tracks)}</dd></div>
              </dl>
              {snapshot.library.sync.running ? <p>Synchronisatie bezig.</p>
                : snapshot.library.sync.staleRunning > 0 ? <p>De vorige synchronisatie vraagt aandacht.</p>
                : snapshot.library.sync.lastSuccessfulAt && <p>Laatst bijgewerkt op {dateTime.format(snapshot.library.sync.lastSuccessfulAt)}.</p>}
              {snapshot.worker?.status !== "OK" && <p>De synchronisatieservice is momenteel niet beschikbaar.</p>}
              <button type="button" className="btn btn-secondary"
                disabled={syncing || !connected || snapshot.library.sync.running || snapshot.worker?.status !== "OK"}
                onClick={() => void syncLibrary()}>
                {syncing ? "Update inplannen…" : "Bibliotheek bijwerken"}
              </button>
              {syncMessage && <p role="status">{syncMessage}</p>}
            </section>

            <section className="panel settings-card settings-budget" aria-labelledby="settings-budget">
              <h2 id="settings-budget">Spotify-limiet</h2>
              <p><strong>{budgetLabel}</strong></p>
              {budget && wait && <p>Verwachte hervatting op {dateTime.format(budget.now + wait.retryAfterMs)}.</p>}
              {budget && (
                <details>
                  <summary>Lokaal gebruik per periode</summary>
                  <dl className="settings-status-list">
                    {budget.windows.map((window) => (
                      <div key={window.seconds}>
                        <dt>{periods[window.seconds] ?? `${window.seconds} seconden`}</dt>
                        <dd>{window.used}/{window.total} totaal · {window.backgroundUsed}/{window.background} achtergrond</dd>
                      </div>
                    ))}
                  </dl>
                </details>
              )}
            </section>
          </div>
        )}
      </section>
    </main>
  );
}

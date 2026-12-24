"use client";

import { useState, type FormEvent } from "react";
import { clientFetch } from "@/lib/http/clientFetch";

type PendingMutation = { intentKey: string; startedAt: number; feature: string };

export default function SpotifyMutationReview() {
  const [pending, setPending] = useState<PendingMutation[] | null>(null);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const response = await clientFetch("/api/spotify/mutation-review");
      if (!response.ok) throw new Error("Status unavailable");
      const data = await response.json() as { pending: PendingMutation[] };
      setPending(data.pending);
    } catch {
      setFeedback("De onbevestigde wijzigingen konden niet worden opgehaald.");
    }
  }

  async function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    setBusy(true);
    setFeedback("");
    try {
      const response = await clientFetch("/api/spotify/mutation-review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.fromEntries(values)),
      });
      if (!response.ok) throw new Error("Review failed");
      setFeedback("Beoordeling opgeslagen.");
      await load();
    } catch {
      setFeedback("De beoordeling kon niet worden opgeslagen.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <details onToggle={(event) => {
      if (event.currentTarget.open) {
        setFeedback("");
        void load();
      }
    }}>
      <summary>Onbevestigde wijzigingen controleren</summary>
      {pending?.length === 0 && <p>Er zijn geen wijzigingen die beoordeeld kunnen worden.</p>}
      {pending?.map((item) => (
        <form key={item.intentKey} onSubmit={review}>
          <p><strong>{item.feature}</strong> · {new Date(item.startedAt).toLocaleString("nl-NL")}</p>
          <input type="hidden" name="intentKey" value={item.intentKey} />
          <label>
            Resultaat na controle in Spotify
            <select className="input" name="outcome" required defaultValue="">
              <option value="" disabled>Kies het resultaat</option>
              <option value="confirmed">Wijziging is uitgevoerd</option>
              <option value="stopped">Actie afsluiten zonder herhaling</option>
            </select>
          </label>
          <label>
            Wat heb je gecontroleerd?
            <input className="input" name="note" maxLength={300} required />
          </label>
          <button type="submit" className="btn btn-secondary" disabled={busy}>Beoordeling opslaan</button>
        </form>
      ))}
      <p role="status">{feedback}</p>
    </details>
  );
}

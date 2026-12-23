"use client";

import Image from "next/image";
import Link from "next/link";
import { signIn } from "next-auth/react";
import { useCallback, useEffect, useRef, useState } from "react";

export default function SpotifySignIn({
  autoStart,
  hasError,
}: {
  autoStart: boolean;
  hasError: boolean;
}) {
  const [busy, setBusy] = useState(autoStart);
  const [failed, setFailed] = useState(hasError);
  const inFlight = useRef(false);

  const start = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await signIn("spotify", { callbackUrl: "/" });
    } catch {
      inFlight.current = false;
      setBusy(false);
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    if (!autoStart) return;
    const timer = window.setTimeout(() => void start(), 0);
    return () => window.clearTimeout(timer);
  }, [autoStart, start]);

  return (
    <main id="main-content" tabIndex={-1} className="login-shell">
      <div className="login-card">
        <Image
          src="/georgies-player-logo-wide.png"
          alt="Georgies Player"
          width={1160}
          height={402}
          sizes="(max-width: 450px) 72vw, 290px"
          className="login-logo"
        />
        <h1 className="login-title">Aanmelden bij Spotify</h1>
        {failed && (
          <p role="alert" className="text-subtle">
            Spotify aanmelden is niet gelukt. Probeer het opnieuw.
          </p>
        )}
        <button type="button" className="btn btn-primary" disabled={busy} onClick={start}>
          {busy ? "Spotify openen…" : "Doorgaan naar Spotify"}
        </button>
        <Link href="/" className="text-subtle">
          Terug naar GSPlayer
        </Link>
      </div>
    </main>
  );
}

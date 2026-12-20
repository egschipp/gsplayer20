import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import "./globals.css";
import AuthSessionProvider from "./components/SessionProvider";
import MainNav from "./components/MainNav";
import { PlayerProvider } from "@/lib/playback/PlayerProvider";

const title = "Georgies Player";
const description = "Persoonlijke muziekspeler met Spotify-integratie";
const previewImage = "/georgies-player-social.png?v=6";

export const metadata: Metadata = {
  metadataBase: new URL(
    process.env.AUTH_URL ||
      process.env.NEXTAUTH_URL ||
      "https://gsplayer.schippers-online.nl"
  ),
  title,
  description,
  manifest: "/site.webmanifest?v=6",
  icons: {
    icon: [
      { url: "/favicon.ico?v=6" },
      { url: "/favicon-16x16.png?v=6", sizes: "16x16", type: "image/png" },
      { url: "/favicon-32x32.png?v=6", sizes: "32x32", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png?v=6", sizes: "180x180", type: "image/png" }],
  },
  openGraph: {
    title,
    description,
    images: [{ url: previewImage, width: 1200, height: 630, alt: title }],
  },
  twitter: { card: "summary_large_image", title, description, images: [previewImage] },
};

export const viewport: Viewport = {
  themeColor: "#12bfa2",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  await connection();
  return (
    <html lang="nl">
      <body>
        <a className="skip-link" href="#main-content">
          Naar hoofdinhoud
        </a>
        <AuthSessionProvider>
          <div className="shell header-shell fixed-top">
            <header className="panel">
              <MainNav />
            </header>
          </div>
          <PlayerProvider>{children}</PlayerProvider>
        </AuthSessionProvider>
      </body>
    </html>
  );
}

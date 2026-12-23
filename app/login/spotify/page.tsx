import SpotifySignIn from "./SpotifySignIn";

export default async function SpotifySignInPage({
  searchParams,
}: {
  searchParams: Promise<{ start?: string | string[]; error?: string | string[] }>;
}) {
  const { start, error } = await searchParams;
  return <SpotifySignIn autoStart={start === "1" && !error} hasError={Boolean(error)} />;
}

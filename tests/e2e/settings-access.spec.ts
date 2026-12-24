import { expect, test } from "@playwright/test";

test("reports restricted system status without a healthy badge or extra diagnostic requests", async ({
  page,
}) => {
  let diagnosticsRequests = 0;
  await page.route("**/api/spotify/db-status", (route) =>
    route.fulfill({ status: 403, json: { error: "ADMIN_NOT_CONFIGURED" } })
  );
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/monitoring/diagnostics")
      diagnosticsRequests += 1;
  });
  await page.goto("/login?next=/status");
  await page.getByLabel("Pincode").fill("123456");
  await page.getByRole("button", { name: "Ontgrendelen" }).click();
  await expect(page).toHaveURL("/status");
  await expect(
    page.getByText("Er is nog geen beheerder ingesteld voor deze pagina.")
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Bibliotheek bijwerken" })).toHaveCount(0);
  expect(diagnosticsRequests).toBe(0);
});

test("shows the library and background pause and queues a library update", async ({ page }) => {
  await page.route("**/api/spotify/db-status", (route) => route.fulfill({
    json: {
      counts: { user_playlists: 12, user_saved_tracks: 48 },
      sync: { running: false, staleRunning: 0, lastSuccessfulAt: null },
    },
  }));
  await page.route("**/api/spotify/user-status?local=1", (route) => route.fulfill({
    json: { status: "OK_LIMITED", profile: { display_name: "Testgebruiker" }, capabilities: { playback: true } },
  }));
  await page.route("**/api/spotify/worker-health", (route) => route.fulfill({ json: { status: "OK" } }));
  await page.route("**/api/spotify/rate-limit", (route) => route.fulfill({
    json: {
      now: Date.now(),
      backgroundWait: { reason: "SPOTIFY_SHARED_BUDGET", retryAfterMs: 180_000 },
      windows: [{ seconds: 86400, used: 321, total: 1200, backgroundUsed: 80, background: 80 }],
    },
  }));
  const jobs: string[] = [];
  await page.route("**/api/spotify/sync", (route) => {
    jobs.push(route.request().postDataJSON().type);
    return route.fulfill({ json: { status: "queued" } });
  });
  await page.goto("/login?next=/status");
  await page.getByLabel("Pincode").fill("123456");
  await page.getByRole("button", { name: "Ontgrendelen" }).click();
  await expect(page.getByRole("heading", { name: "Instellingen" })).toBeVisible();
  await expect(page.getByText("Testgebruiker")).toBeVisible();
  await expect(page.getByRole("region", { name: "Spotify-limiet" }).getByText("Achtergrond tijdelijk gepauzeerd")).toBeVisible();
  await page.getByRole("region", { name: "Spotify-limiet" }).getByText("Lokaal gebruik per periode").click();
  await expect(page.getByRole("region", { name: "Spotify-limiet" }).getByText("321/1200 totaal · 80/80 achtergrond")).toBeVisible();
  await page.getByRole("button", { name: "Bibliotheek bijwerken" }).click();
  await expect(page.getByText("De bibliotheekupdate staat in de wachtrij.")).toBeVisible();
  expect(jobs).toEqual(["library"]);
});

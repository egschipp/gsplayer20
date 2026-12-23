import { expect, test } from "@playwright/test";

test("shows local Spotify usage and the upstream quota pause in the app header", async ({
  page,
}) => {
  await page.goto("/login");
  await page.getByLabel("Pincode").fill("123456");
  await page.getByRole("button", { name: "Ontgrendelen" }).click();
  await expect(page).toHaveURL("/");
  const summary = page.locator("summary").filter({ hasText: "Spotify-limiet" });
  await expect(summary).toContainText("Binnen lokaal budget");

  await page.route("**/api/spotify/rate-limit", (route) =>
    route.fulfill({
      json: {
        now: Date.UTC(2026, 11, 20, 10),
        block: { reason: "QUOTA_EXCEEDED", retryAfterMs: 43_200_000 },
        foregroundWait: null,
        backgroundWait: null,
        windows: [
          { seconds: 30, total: 12, used: 2, background: 2, backgroundUsed: 1 },
          { seconds: 3600, total: 240, used: 50, background: 20, backgroundUsed: 8 },
          { seconds: 86400, total: 1200, used: 200, background: 80, backgroundUsed: 25 },
        ],
      },
    })
  );
  await page.reload();
  await expect(summary).toContainText("Personal-quotum bereikt");
  const badge = await summary.boundingBox();
  const status = await summary.locator('[role="status"]').boundingBox();
  expect(badge).not.toBeNull();
  expect(status).not.toBeNull();
  expect(status!.y + status!.height).toBeLessThanOrEqual(badge!.y + badge!.height);
  await summary.click();
  await expect(page.getByText("Gepauzeerd tot").first()).toBeVisible();
  await expect(page.getByText("200/1200 totaal · 25/80 achtergrond")).toBeVisible();
});

test("uses the local playlist list on startup", async ({ page }) => {
  const request = page.waitForRequest(/\/api\/spotify\/me\/playlists\?/);
  await page.goto("/login");
  await page.getByLabel("Pincode").fill("123456");
  await page.getByRole("button", { name: "Ontgrendelen" }).click();
  await expect(page).toHaveURL("/");
  const url = new URL((await request).url());
  expect(url.searchParams.get("live")).toBeNull();
  expect(url.searchParams.get("cursor")).toBeNull();
});

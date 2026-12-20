import { expect, test } from "@playwright/test";

test("uses the supplied brand on the login screen, player and app icons", async ({
  page,
}) => {
  await page.goto("/login");
  const loginLogo = page.locator(".login-logo");
  await expect(loginLogo).toBeVisible();
  await expect(loginLogo).toHaveAttribute("src", /georgies-player-logo\.png/);
  await expect
    .poll(() => loginLogo.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);

  const manifestLink = page.locator('link[rel="manifest"]');
  await expect(manifestLink).toHaveAttribute("href", "/site.webmanifest?v=5");
  const manifest = await page.request.get("/site.webmanifest?v=5");
  expect(manifest.ok()).toBe(true);
  const { icons } = await manifest.json();
  expect(icons).toEqual([
    { src: "/icon-192.png?v=5", sizes: "192x192", type: "image/png" },
    { src: "/icon-512.png?v=5", sizes: "512x512", type: "image/png" },
  ]);
  const publicImages = [
    "/georgies-player-logo.png",
    "/apple-touch-icon.png?v=5",
    "/favicon-32x32.png?v=5",
    ...icons.map(({ src }: { src: string }) => src),
  ];
  for (const src of publicImages) {
    const response = await page.request.get(src, { maxRedirects: 0 });
    expect(response.ok()).toBe(true);
    expect(response.headers()["content-type"]).toContain("image/png");
  }

  await page.getByLabel("Pincode").fill("123456");
  await page.getByRole("button", { name: "Ontgrendelen" }).click();
  await expect(page).toHaveURL("/");
  const playerLogo = page.locator(".library-logo");
  await expect(playerLogo).toBeVisible();
  await expect(playerLogo).toHaveAttribute("src", /georgies-player-logo\.png/);
  await expect
    .poll(() => playerLogo.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);
});

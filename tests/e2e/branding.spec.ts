import { expect, test } from "@playwright/test";

test("uses the supplied brand on the login screen, player and app icons", async ({
  page,
}) => {
  await page.goto("/login");
  const loginLogo = page.locator(".login-logo");
  await expect(loginLogo).toBeVisible();
  await expect(loginLogo).toHaveAttribute("src", /georgies-player-logo-wide\.png/);
  await expect
    .poll(() => loginLogo.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);

  const manifestLink = page.locator('link[rel="manifest"]');
  await expect(manifestLink).toHaveAttribute("href", "/site.webmanifest?v=6");
  const manifest = await page.request.get("/site.webmanifest?v=6");
  expect(manifest.ok()).toBe(true);
  const { icons } = await manifest.json();
  expect(icons).toEqual([
    { src: "/icon-192.png?v=6", sizes: "192x192", type: "image/png" },
    { src: "/icon-512.png?v=6", sizes: "512x512", type: "image/png" },
  ]);
  const publicImages = [
    "/georgies-player-logo-wide.png",
    "/georgies-player-social.png?v=6",
    "/apple-touch-icon.png?v=6",
    "/favicon-32x32.png?v=6",
    ...icons.map(({ src }: { src: string }) => src),
  ];
  for (const src of publicImages) {
    const response = await page.request.get(src, { maxRedirects: 0 });
    expect(response.ok()).toBe(true);
    expect(response.headers()["content-type"]).toContain("image/png");

    const pixels = await page.evaluate(async (url) => {
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Cannot read logo transparency");
      ctx.drawImage(image, 0, 0);
      return {
        corner: ctx.getImageData(0, 0, 1, 1).data[3],
        center: ctx.getImageData(
          Math.floor(canvas.width / 2),
          Math.floor(canvas.height / 2),
          1,
          1
        ).data[3],
      };
    }, src);
    expect(pixels.corner).toBe(0);
    if (src.startsWith("/icon-") || src.startsWith("/apple-touch-icon")) {
      expect(pixels.center).toBe(255);
    }
  }

  await page.getByLabel("Pincode").fill("123456");
  await page.getByRole("button", { name: "Ontgrendelen" }).click();
  await expect(page).toHaveURL("/");
  const playerLogo = page.locator(".library-logo");
  await expect(playerLogo).toBeVisible();
  await expect(playerLogo).toHaveAttribute("src", /georgies-player-logo-wide\.png/);
  await expect
    .poll(() => playerLogo.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);
});

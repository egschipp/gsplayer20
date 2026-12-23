import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Pincode").fill("123456");
  await page.getByRole("button", { name: "Ontgrendelen" }).click();
  await expect(page).toHaveURL("/");
});

test("starts Spotify OAuth directly from the app sign-in route", async ({ page }) => {
  // The HTTP test server stubs the OAuth backend, which requires HTTPS in production.
  await page.route("**/api/auth/providers", (route) =>
    route.fulfill({ json: { spotify: { id: "spotify", type: "oauth" } } })
  );
  await page.route("**/api/auth/csrf", (route) =>
    route.fulfill({ json: { csrfToken: "fixture-csrf" } })
  );
  await page.route("**/api/auth/signin/spotify", (route) =>
    route.fulfill({ json: { url: "https://accounts.spotify.com/authorize" } })
  );
  await page.route("https://accounts.spotify.com/authorize", (route) =>
    route.fulfill({ contentType: "text/html", body: "<h1>Spotify authorization</h1>" })
  );

  const form = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/auth/signin/spotify"
  );
  await page.goto("/api/auth/login");
  const params = new URLSearchParams((await form).postData() ?? "");
  expect(params.get("csrfToken")).toBe("fixture-csrf");
  expect(params.get("callbackUrl")).toBe("/");
  await expect(
    page.getByRole("heading", { name: "Spotify authorization" })
  ).toBeVisible();
});

test("displays Spotify sign-in errors in the app without starting OAuth again", async ({
  page,
}) => {
  await page.goto("/login/spotify?start=1&error=OAuthCallback");
  await expect(
    page.getByRole("heading", { name: "Aanmelden bij Spotify" })
  ).toBeVisible();
  await expect(
    page.getByText("Spotify aanmelden is niet gelukt. Probeer het opnieuw.")
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Doorgaan naar Spotify" })).toBeEnabled();
});

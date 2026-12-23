import { expect, test } from "@playwright/test";

test("reports restricted system status without a healthy badge or extra diagnostic requests", async ({
  page,
}) => {
  let diagnosticsRequests = 0;
  await page.route("**/api/monitoring/summary", (route) =>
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
  await expect(page.getByText("Status: Unavailable")).toBeVisible();
  await expect(
    page.getByText("System status is unavailable until an administrator is configured.")
  ).toBeVisible();
  await expect(page.getByText("Status: Healthy")).toHaveCount(0);
  expect(diagnosticsRequests).toBe(0);
});

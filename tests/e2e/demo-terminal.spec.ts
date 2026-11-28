import { expect, test } from "@playwright/test";

test("a narrow terminal requires a backend session and hides fixture trading", async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 390, height: 844 });
  const sessionCheck = page.waitForResponse(response => response.url().endsWith("/api/demo/accounts"));
  await page.goto("/", { waitUntil: "domcontentloaded" });
  expect((await sessionCheck).status()).toBe(401);
  await expect(page.getByText("DEMO · Simulated data")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Demo sign in" })).toBeVisible({ timeout: 15000 });
  await expect(page.getByLabel("Demo email")).toBeVisible();
  await expect(page.getByRole("button", { name: "Submit demo order request" })).toHaveCount(0);
});

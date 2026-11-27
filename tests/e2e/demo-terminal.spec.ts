import { expect, test } from "@playwright/test";

test("review, confirm and close a demo trade from a narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.getByText("DEMO · Simulated data")).toBeVisible();
  await expect(page.locator(".price-chart canvas").first()).toBeVisible();
  await page.getByRole("button", { name: "1h", exact: true }).click();
  await expect(page.getByRole("button", { name: "1h", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Moving average" }).click();
  await expect(page.getByRole("button", { name: "Moving average" })).toHaveAttribute("aria-pressed", "true");
  await page.getByLabel("Quantity (base units)").fill("25");
  await page.getByRole("button", { name: "Review order" }).click();
  await expect(page.getByText("No open demo positions")).toBeVisible();
  await page.getByRole("button", { name: "Confirm demo order" }).click();
  await expect(page.getByText("Demo execution confirmed")).toBeVisible();
  await page.getByRole("button", { name: "Close DEMO-P-1" }).click();
  await page.getByRole("button", { name: "Confirm demo order" }).click();
  await expect(page.getByRole("region", { name: "Closed trades" })).toContainText("DEMO-E-2");
});

const { mkdir } = require("node:fs/promises");
const { chromium, expect } = require("@playwright/test");
const { Pool } = require("pg");

async function verifyDemoBrowser({ databaseUrl, invitation, password, artifactDirectory, channel }) {
  const pool = new Pool({ connectionString: databaseUrl });
  let browser;
  try {
    browser = await chromium.launch({ channel });
    const page = await browser.newPage();
    page.setDefaultTimeout(30000);
    const email = "browser-acceptance@example.test";
    async function credentials() {
      await page.getByLabel("Demo email").fill(email);
      await page.getByLabel("Demo password").fill(password);
    }
    await page.goto("http://localhost:3100/registration");
    await credentials();
    await page.getByLabel("Display name").fill("Browser Acceptance");
    await page.getByLabel("Demo invitation").fill(invitation);
    await page.getByRole("button", { name: "Register", exact: true }).click();
    await expect(page.getByText("Demo identity created. Sign in to continue.")).toBeVisible({ timeout: 30000 });
    await page.goto("http://localhost:3100/login");
    await credentials();
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByText("Signed in to the demo.")).toBeVisible({ timeout: 30000 });
    await page.goto("http://localhost:3101/");
    const staging = page.getByRole("link", { name: "Open staging terminal (new tab)" });
    await expect(staging).toHaveAttribute("href", "http://localhost:3102/live");
    const popup = page.waitForEvent("popup");
    await staging.click();
    const trading = await popup;
    await expect(trading.getByRole("heading", { name: "Live account terminal" })).toBeVisible({ timeout: 30000 });
    await expect(trading.getByRole("button", { name: "Continue" })).toBeVisible();
    await trading.close();
    await page.goto("http://localhost:3101/deposits");
    const created = page.waitForResponse(value => value.url().endsWith("/api/demo/accounts") && value.request().method() === "POST");
    await page.getByRole("button", { name: "Create virtual USD account" }).click();
    const response = await created;
    if (!response.ok()) throw new Error("Demo account creation returned an error");
    const { id: account } = await response.json();
    await post("100", "deposits");
    await post("25", "withdrawals");
    await expect(page.getByText(/Virtual balance · 75(?:\.0+)? USD/)).toBeVisible({ timeout: 30000 });
    await expect(page.getByRole("row").filter({ hasText: /deposit.*100/ })).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: /withdrawal.*25/ })).toBeVisible();
    const { rows: [row] } = await pool.query("SELECT balance::text FROM vexel.effective_account_balances WHERE account_id=$1", [account]);
    if (!/^75(?:\.0+)?$/.test(row?.balance)) throw new Error("Committed demo balance does not match the browser");
    await mkdir(artifactDirectory, { recursive: true });
    await page.screenshot({ path: artifactDirectory + "/demo-virtual-cash.png" });

    async function post(amount, route) {
      await page.goto("http://localhost:3101/" + route);
      await page.getByLabel("Amount in virtual USD").fill(amount);
      const response = page.waitForResponse(value => value.url().endsWith("/accounts/" + account + "/" + route)
        && value.request().method() === "POST");
      await page.getByRole("button", { name: "Post virtual transaction" }).click();
      if (!(await response).ok()) throw new Error("Demo payment returned an error");
      await expect(page.getByText(/Virtual transaction posted/)).toBeVisible({ timeout: 30000 });
    }
  } finally {
    await browser?.close();
    await pool.end();
  }
}

module.exports = { verifyDemoBrowser };

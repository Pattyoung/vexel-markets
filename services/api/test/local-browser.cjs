const { mkdir } = require("node:fs/promises");
const { chromium, expect } = require("@playwright/test");
const { Pool } = require("pg");
const { Secret,TOTP } = require("otpauth");

async function verifyStagingBrowser({channel,password,account,closeAmount,publish}) {
  const browser=await chromium.launch({channel});
  try {
    const page=await browser.newPage();
    page.setDefaultTimeout(30000);
    await page.goto("http://localhost:3101/staging");
    await page.getByLabel("Email",{exact:true}).fill("taylor@example.test");
    await page.getByLabel("Password",{exact:true}).fill(password);
    await page.getByRole("button",{name:"Continue",exact:true}).click();
    await expect(page.getByText("Email verified",{exact:false})).toBeVisible({timeout:30000});
    await expect(page.getByLabel("Staging trading account")).toHaveValue(account);
    await expect(page.getByRole("row").filter({hasText:/0\.1/}).first()).toBeVisible();
    await publish();
    await page.getByRole("link",{name:"Trade this staging account"}).click();
    await expect(page.getByLabel("Trading account")).toHaveValue(account,{timeout:30000});
    await page.getByRole("button",{name:"Close position",exact:true}).click();
    await page.getByRole("button",{name:"Confirm test close"}).click();
    await expect(page.getByText("Staging fill committed")).toBeVisible({timeout:30000});
    await page.getByRole("link",{name:"Return to staging portal"}).click();
    await expect(page.getByLabel("Staging trading account")).toHaveValue(account,{timeout:30000});
    await expect(page.getByText(closeAmount,{exact:true}).first()).toBeVisible({timeout:30000});
    const training=page.getByRole("listitem").filter({hasText:"forex-training"});
    await expect(training.getByText("STAGE-CFD, STAGE-METAL",{exact:true})).toBeVisible();
    await expect(training.getByText("Minimum balance for new exposure 100 USD")).toBeVisible();
    await page.getByRole("combobox",{name:/Account type/}).selectOption({label:"forex-training"});
    await page.getByRole("combobox",{name:/Leverage/}).selectOption("10");
    const created=page.waitForResponse(response=>response.url().endsWith("/api/staging/accounts") &&
      response.request().method()==="POST" && response.ok());
    await page.getByRole("button",{name:"Create staging account"}).click();
    const {accountId}=await (await created).json();
    await expect(page.getByLabel("Staging trading account")).toHaveValue(accountId);
    await expect(page.getByText("Account created. Trading requires separate eligibility approval.")).toBeVisible();
    await page.getByLabel("Staging trading account").selectOption(account);
    await page.getByRole("button",{name:"Load sessions"}).click();
    await expect(page.getByText(/This session/)).toBeVisible();
    await page.getByLabel("Current password").fill(password);
    const setup=page.waitForResponse(response=>response.url().endsWith("/security/mfa/setup") && response.ok());
    await page.getByRole("button",{name:"Set up authenticator"}).click();
    const {otpUri}=await (await setup).json();
    const generator=new TOTP({secret:Secret.fromBase32(new URL(otpUri).searchParams.get("secret")),period:30,digits:6});
    await page.getByLabel("Confirmation code").fill(generator.generate({timestamp:Date.now()-30000}));
    const confirmed=page.waitForResponse(response=>response.url().endsWith("/security/mfa/confirm") && response.ok());
    await page.getByRole("button",{name:"Confirm authenticator"}).click();
    const enrollment=await (await confirmed).json();
    await expect(page.getByText("Authenticator enabled. Sign in again.")).toBeVisible({timeout:30000});
    await page.getByLabel("Email",{exact:true}).fill("taylor@example.test");
    await page.getByLabel("Password",{exact:true}).fill(password);
    await page.getByLabel("Authenticator code",{exact:true}).fill(generator.generate());
    await page.getByRole("button",{name:"Continue",exact:true}).click();
    await expect(page.getByLabel("Staging trading account")).toHaveValue(account,{timeout:30000});
    await page.getByRole("button",{name:"Sign out of staging"}).click();
    await expect(page.getByLabel("Email",{exact:true})).toBeVisible();
    await page.getByRole("combobox",{name:"Staging authentication action"}).selectOption("recover-mfa");
    await page.getByLabel("Email",{exact:true}).fill("taylor@example.test");
    await page.getByLabel("Password",{exact:true}).fill(password);
    await page.getByLabel("One-time recovery code").fill(enrollment.recoveryCodes[0]);
    const recovery=page.waitForResponse(response=>response.url().endsWith("/auth/recover-mfa") && response.ok());
    await page.getByRole("button",{name:"Continue",exact:true}).click();
    const replacement=await (await recovery).json();
    const replacementGenerator=new TOTP({secret:Secret.fromBase32(new URL(replacement.otpUri).searchParams.get("secret")),period:30,digits:6});
    await page.getByText(/Replacement authenticator key/).waitFor();
    await page.getByLabel("Authenticator code",{exact:true}).fill(replacementGenerator.generate({timestamp:Date.now()-30000}));
    await page.getByRole("button",{name:"Continue",exact:true}).click();
    await expect(page.getByText("Authenticator replaced. Save your new recovery codes and sign in.")).toBeVisible({timeout:30000});
    await page.goto("http://localhost:3102/live?account="+account);
    await expect(page.getByRole("button",{name:"Continue"})).toBeVisible({timeout:30000});
  } finally {await browser.close();}
}

async function verifyDemoBrowser({ databaseUrl, invitation, password, artifactDirectory, channel, staffEmail, staffOtp }) {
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
    await expect(page.getByText(/Virtual balance · 100(?:\.0+)? USD/)).toBeVisible({ timeout: 30000 });
    await expect(page.getByRole("row").filter({ hasText: /deposit.*100/ })).toBeVisible();
    await post("25", "withdrawals", 409);
    await page.goto("http://localhost:3101/verification");
    await page.getByLabel("Fictional verification PDF").setInputFiles({
      name:"fictional.pdf",mimeType:"application/pdf",buffer:Buffer.from("%PDF-1.4\nfictional acceptance document"),
    });
    const uploaded=page.waitForResponse(value=>value.url().endsWith("/identity/verification") && value.request().method()==="POST");
    await page.getByRole("button",{name:"Submit for review"}).click();
    const upload=await uploaded;
    if (!upload.ok()) throw new Error("Identity submission returned HTTP "+upload.status());
    const {id:submission}=await upload.json();
    await expect(page.getByText("Status · pending review")).toBeVisible({timeout:30000});
    const staff=await browser.newPage();
    await staff.goto("http://localhost:3103/verification");
    await staff.getByLabel("Demo email").fill(staffEmail);
    await staff.getByLabel("Demo password").fill(password);
    await staff.getByLabel("Staff verification code").fill(staffOtp());
    await staff.getByRole("button",{name:"Sign in",exact:true}).click();
    await staff.getByLabel("Submission ID to review").fill(submission);
    await staff.getByLabel("Decision (approved, rejected or more_information)").fill("approved");
    await staff.getByLabel("Feedback to customer").fill("Fictional acceptance document reviewed");
    await staff.getByRole("button",{name:"Record identity review"}).click();
    await expect(staff.getByText("Staff review recorded.")).toBeVisible({timeout:30000});
    await page.reload();
    await expect(page.getByText("Status · approved")).toBeVisible({timeout:30000});
    const {rows:[review]}=await pool.query(`SELECT r.decision,r.reviewer<>s.customer_actor AS independent,
      EXISTS(SELECT 1 FROM vexel.audit_events a WHERE a.action='identity.reviewed' AND a.target_id=s.id) AS audited
      FROM vexel.identity_reviews r JOIN vexel.identity_submissions s ON s.id=r.submission_id WHERE s.id=$1`,[submission]);
    if (review?.decision!=="approved" || !review.independent || !review.audited) throw new Error("Expected a persisted independent and audited identity review");
    await post("25", "withdrawals");
    await expect(page.getByRole("row").filter({ hasText: /withdrawal.*25/ })).toBeVisible();
    const { rows: [row] } = await pool.query("SELECT balance::text FROM vexel.effective_account_balances WHERE account_id=$1", [account]);
    if (!/^75(?:\.0+)?$/.test(row?.balance)) throw new Error("Committed demo balance does not match the browser");
    await mkdir(artifactDirectory, { recursive: true });
    await page.screenshot({ path: artifactDirectory + "/demo-virtual-cash.png" });
    await page.goto("http://localhost:3101/account-overview");
    await expect(page.getByText(/Virtual balance · 75(?:\.0+)? USD/)).toBeVisible({timeout:30000});
    await expect(page.getByRole("heading",{name:"Pending orders"})).toBeVisible();
    await expect(page.getByText("Equity",{exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Create virtual USD account"}).click();
    const accountSelector=page.getByRole("combobox",{name:/Demo account/});
    await expect(accountSelector.locator("option")).toHaveCount(2,{timeout:30000});
    await accountSelector.selectOption(account);
    await expect(page.getByText(/Virtual balance · 75(?:\.0+)? USD/)).toBeVisible({timeout:30000});

    async function post(amount, route, expected=201) {
      await page.goto("http://localhost:3101/" + route);
      await page.getByLabel("Amount in virtual USD").fill(amount);
      const response = page.waitForResponse(value => value.url().endsWith("/accounts/" + account + "/" + route)
        && value.request().method() === "POST");
      await page.getByRole("button", { name: "Post virtual transaction" }).click();
      const result=await response;
      if (result.status()!==expected) throw new Error("Unexpected demo payment status "+result.status());
      if (expected===201) await expect(page.getByText(/Virtual transaction posted/)).toBeVisible({ timeout: 30000 });
    }
  } finally {
    await browser?.close();
    await pool.end();
  }
}

module.exports = { verifyDemoBrowser,verifyStagingBrowser };

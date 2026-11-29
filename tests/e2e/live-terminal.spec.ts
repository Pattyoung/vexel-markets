import { expect,test } from "@playwright/test";

test("live terminal keeps unavailable accounts and execution separate from the demo",async({page})=>{
  await page.route("**/v1/live/auth/login",route=>route.fulfill({status:401,json:{status:"authentication_failed"}}));
  await page.goto("http://localhost:3102/live");
  await expect(page.getByRole("heading",{name:"Live account terminal"})).toBeVisible();
  await expect(page.getByText("Trading unavailable.",{exact:false})).toBeVisible();
  await page.getByLabel("Email",{exact:true}).fill("fixture@example.test");
  await page.getByLabel("Password",{exact:true}).fill("test-only-password");
  await page.getByRole("button",{name:"Continue"}).click();
  await expect(page.getByRole("alert").filter({hasText:"could not be completed"})).toBeVisible();
  await expect(page.getByRole("button",{name:/buy|sell/i})).toHaveCount(0);
});

import { expect,test } from "@playwright/test";
import { browserStaging } from "../../services/api/test/staging-browser-fixture";

test("staff propose and approve a staging risk version through the dashboard",async({page})=>{
  const database=process.env.STAGING_E2E_DATABASE_URL;
  test.skip(!database,"Requires the isolated PostgreSQL test service");
  test.setTimeout(120000);
  page.setDefaultTimeout(12000);
  const origin="http://localhost:3103";
  const fixture=await browserStaging(database!,origin);
  try {
    await page.route(/\/api\/staging-policy(?:\/|$)/,async route=>{
      const path=new URL(route.request().url()).pathname.replace("/api/staging-policy","/v1/live/operations/staging-policy");
      await route.fulfill({response:await route.fetch({url:"http://127.0.0.1:"+fixture.port+path})});
    });
    await page.goto(origin+"/staging-policy");
    async function load(token:string){
      await page.getByLabel("Staff access token").fill(token);
      await page.getByRole("button",{name:"Load policies"}).click();
      await expect(page.getByRole("heading",{name:"Policy versions"})).toBeVisible();
    }
    await load(fixture.authorToken);
    await expect(page.getByRole("option",{name:"Account portfolio risk",exact:true})).toHaveCount(1);
    await expect(page.getByRole("option",{name:"Historical data rights",exact:true})).toHaveCount(1);
    await page.getByRole("combobox",{name:"Instrument",exact:true}).selectOption({label:"SPX · S&P 500"});
    await page.getByRole("combobox",{name:"Policy type",exact:true}).selectOption("risk");
    await page.getByLabel("Effective from (ISO UTC)").fill(new Date(Date.now()-1000).toISOString());
    await page.getByLabel("Effective until (ISO UTC)").fill(new Date(Date.now()+3600000).toISOString());
    await page.getByLabel("Terms (JSON)").fill(JSON.stringify({marginPerLot:"100",maxAccountLots:"5",maxGrossLots:"10"}));
    await page.getByLabel("Proposal reason").fill("Playwright fixture risk proposal");
    await page.getByRole("button",{name:"Submit proposal"}).click();
    await expect(page.getByRole("option",{name:"SPX · risk · proposed",exact:true})).toHaveCount(1);
    async function decide(token:string,action:string,next:string){
      await load(token);
      await page.getByRole("combobox",{name:"Policy action",exact:true}).selectOption(action);
      await page.getByLabel("Decision reason").fill("Independent fixture approval");
      await page.getByRole("button",{name:"Record decision"}).click();
      await expect(page.getByRole("option",{name:"SPX · risk · "+next,exact:true})).toHaveCount(1);
    }
    await decide(fixture.reviewerToken,"review","reviewed");
    await decide(fixture.financeToken,"finance","finance_approved");
    await decide(fixture.activatorToken,"activate","effective");
  } finally {await fixture.close();}
});

import { expect,test,type Page } from "@playwright/test";
import { browserStaging,WebSocket } from "../../services/api/test/staging-browser-fixture";
import { reconcileLiveAccount } from "../../services/api/src/live/reconcile";

async function connectTerminal(page:Page,port:number,origin:string){
  await page.route("**/v1/live/**",async route=>{
    const url=new URL(route.request().url());
    const response=await route.fetch({url:"http://127.0.0.1:"+port+url.pathname+url.search});
    await route.fulfill({response});
  });
  await page.routeWebSocket("**/v1/live/stream",route=>{
    const socket=new WebSocket("ws://127.0.0.1:"+port+"/v1/live/stream",{origin});
    const queue:(string|Buffer)[]=[];
    route.onMessage(message=>{if(socket.readyState===WebSocket.OPEN)socket.send(message);else queue.push(message);});
    route.onClose(()=>{if(socket.readyState===WebSocket.OPEN || socket.readyState===WebSocket.CONNECTING) socket.close();});
    socket.once("open",()=>{for(const message of queue)socket.send(message);});
    socket.on("message",message=>route.send(message.toString()));
    socket.on("close",code=>route.close({code:code===1006 ? 1011 : code}));
    socket.on("error",()=>route.close({code:1011}));
  });
}

test("customer sees a posted rollover and its conversion evidence in the terminal",async({page,request})=>{
  const database=process.env.STAGING_E2E_DATABASE_URL;
  test.skip(!database,"Requires the isolated PostgreSQL test service");
  test.setTimeout(90000);
  const origin="http://localhost:3102";
  // Warm the browser route before starting the fixture's accounting clock.
  await page.goto(origin+"/live");
  await expect(page.getByRole("heading",{name:"Live account terminal"})).toBeVisible();
  const fixture=await browserStaging(database!,origin,undefined,true,
    {currency:"USD",primaryProfit:"EUR",secondaryProfit:"EUR",browserRollover:true,maxAgeMs:120000});
  try {
    const base="http://127.0.0.1:"+fixture.port+"/v1/live/";
    const email="staging-financing-browser@example.test",password="staging-fixture-password";
    expect((await request.post(base+"auth/register",{data:{email,password}})).status()).toBe(202);
    expect((await request.post(base+"auth/verify",{data:{token:fixture.challenge(),password}})).status()).toBe(200);
    await fixture.fund(email);
    await fixture.fxPair("EUR","USD","1.10","1.11");
    await fixture.fxPair("EUR","GBP","0.85","0.86");
    const quote=await fixture.quote("100","100.02");
    const session=await (await request.post(base+"auth/login",{data:{email,password}})).json();
    const opened=await request.post(base+"accounts/"+fixture.account+"/orders",{
      headers:{Authorization:"Bearer "+session.accessToken,"Idempotency-Key":"staging-browser-financing-open"},
      data:{type:"market",instrument:fixture.instrument,quote,lots:"1",side:"buy",price:"100.02"},
    });
    expect(await opened.json()).toMatchObject({status:"filled"});
    const {rows:[fill]}=await fixture.owner.query("SELECT executed_at FROM vexel_live.fills");
    expect(fill.executed_at.getTime()).toBeLessThan(fixture.financingCutoff!.getTime());
    await connectTerminal(page,fixture.port,origin);
    await page.goto(origin+"/live");
    await page.getByLabel("Email",{exact:true}).fill(email);
    await page.getByLabel("Password",{exact:true}).fill(password);
    await page.getByRole("combobox",{name:"Action",exact:true}).selectOption("login");
    await page.getByRole("button",{name:"Continue"}).click();
    await page.getByLabel("Trading account").selectOption(fixture.account);
    await page.getByRole("button",{name:/STAGE-CFD/}).click();
    await expect(page.getByRole("heading",{name:"Financing history"})).toBeVisible();
    await expect(page.getByText(/Posted · .*3 chargeable days · 3.75 EUR → 4.13 USD · EUR\/USD bid 1.1/))
      .toBeVisible({timeout:55000});
    await expect(page.getByText(/financing · 4.13 USD/)).toBeVisible();
    // The next estimate uses a different approved window, so posting cannot consume the estimate's only window.
    let interrupted=false;
    await page.route("**/estimate",route=>{
      if (interrupted || route.request().postDataJSON()?.lots!=="2") return route.fallback();
      interrupted=true;
      return route.abort();
    });
    await page.getByLabel("Volume (lots)").fill("2");
    await expect(page.getByText("Financing estimate could not be loaded.")).toBeVisible();
    const estimateResponse=page.waitForResponse(response=>response.url().endsWith("/estimate") && response.ok());
    await page.getByRole("button",{name:"Retry estimate"}).click();
    const {financing}=await (await estimateResponse).json();
    expect(financing).toMatchObject({status:"estimated",amount:"8.25",currency:"USD",windows:[{rate:"1.25",days:3}]});
    expect(new Date(financing.windows[0].cutoff).toISOString()).toBe(fixture.futureFinancingCutoff!.toISOString());
    await expect(page.getByText("Estimated financing 8.25 USD across configured rollovers")).toBeVisible();
    await expect(page.getByText(/Rate 1.25 · 3 chargeable days/)).toBeVisible();
    const client=await fixture.owner.connect();
    try {
      expect(await reconcileLiveAccount(client,fixture.account)).toMatchObject({reconciled:true,exceptions:[]});
      expect((await client.query("SELECT count(*)::int AS count FROM vexel_live.financing_postings")).rows[0].count).toBe(1);
    } finally {client.release();}
  } finally {await fixture.close();}
});

test("customer submits a reconciled staging trade from the terminal",async({page})=>{
  const database=process.env.STAGING_E2E_DATABASE_URL;
  test.skip(!database,"Requires the isolated PostgreSQL test service");
  test.setTimeout(120000);
  page.setDefaultTimeout(12000);
  const origin="http://localhost:3102";
  const fixture=await browserStaging(database!,origin);
  const email="staging-browser@example.test",password="staging-fixture-password";
  try {
    await connectTerminal(page,fixture.port,origin);
    await page.goto(origin+"/live");
    const action=page.getByRole("combobox",{name:"Action",exact:true});
    await page.getByLabel("Email",{exact:true}).fill(email);
    await page.getByLabel("Password",{exact:true}).fill(password);
    await action.selectOption("register");
    await expect(action).toHaveValue("register");
    await page.getByRole("button",{name:"Continue"}).click();
    await expect(page.getByText("Check your email",{exact:false})).toBeVisible();
    await action.selectOption("verify");
    await page.getByLabel("Verification or reset token").fill(fixture.challenge());
    await page.getByRole("button",{name:"Continue"}).click();
    await expect(page.getByText("Confirmed. You can sign in.")).toBeVisible();
    await fixture.fund(email);
    await fixture.quote("100","100.02");
    await action.selectOption("login");
    await page.getByRole("button",{name:"Continue"}).click();
    await expect(page.getByText("Isolated staging · Test fixtures · No real money")).toBeVisible();
    await page.getByLabel("Trading account").selectOption(fixture.account);
    await page.getByLabel("Asset class").selectOption("energies");
    await page.getByLabel("Search instruments").fill("West Texas");
    await page.getByRole("button",{name:/WTI/}).click();
    await expect(page.getByText("Catalogue reference only. Trading specifications await approval.")).toBeVisible();
    await page.getByRole("button",{name:"Add to watchlist"}).click();
    await expect(page.getByRole("button",{name:"Remove from watchlist"})).toBeVisible();
    await page.getByLabel("Asset class").selectOption("");
    await page.getByLabel("Search instruments").fill("STAGE");
    await page.getByRole("button",{name:/STAGE-CFD/}).click();
    await expect(page.getByText(/Test executable 100 \/ 100.02/)).toBeVisible();
    await page.getByLabel("Volume (lots)").fill("0.15");
    await expect(page.getByText(/Volume is outside the instrument limits/)).toBeVisible();
    await expect(page.getByRole("button",{name:"Submit test market order"})).toBeDisabled();
    await page.getByLabel("Volume (lots)").fill("1");
    await expect(page.getByText(/Estimated margin 100 USD · Commission 2/)).toBeVisible();
    await expect(page.getByText("Projected equity 996 · Used margin 100 · Available margin 896")).toBeVisible();
    await expect(page.getByText("Pending margin 0 · Available margin 1000")).toBeVisible();
    await page.getByRole("button",{name:"Use displayed test quote"}).click();
    await fixture.quote("101","101.02");
    await expect(page.getByText(/Test executable 101 \/ 101.02/)).toBeVisible();
    await page.getByRole("button",{name:"Submit test market order"}).click();
    await page.getByRole("button",{name:"Reject test requote"}).click();
    await expect(page.getByText(/Test price 101.02 · rejected/)).toBeVisible();
    await page.getByRole("button",{name:"Use displayed test quote"}).click();
    await fixture.quote("102","102.02");
    await expect(page.getByText(/Test executable 102 \/ 102.02/)).toBeVisible();
    await page.getByRole("button",{name:"Submit test market order"}).click();
    await page.getByRole("button",{name:"Accept test requote"}).click();
    await expect(page.getByText("Staging fill committed")).toBeVisible();
    await expect(page.getByText(/Balance 998 USD · Equity 996 · Used margin 100/)).toBeVisible();
    await expect(page.getByText("Risk status margin call")).toBeVisible();
    await fixture.quote("103","103.02",true);
    await expect(page.getByText(/Equity Unavailable · Used margin 100/)).toBeVisible();
    await fixture.quote("103","103.02");
    await expect(page.getByText(/Test executable 103 \/ 103.02/)).toBeVisible();
    await page.getByRole("button",{name:"Close position"}).click();
    await page.getByLabel("Close volume").fill("0.4");
    await page.getByRole("button",{name:"Confirm test close"}).click();
    await expect(page.getByText(/0.6 lots · Margin 60/)).toBeVisible();
    await fixture.quote("104","104.02");
    await expect(page.getByText(/Test executable 104 \/ 104.02/)).toBeVisible();
    await page.getByRole("button",{name:"Close position"}).click();
    await page.getByRole("button",{name:"Confirm test close"}).click();
    await expect(page.getByText(/Balance 1154 USD · Equity 1154 · Used margin 0/)).toBeVisible();
    await expect(page.getByText("No open positions are available.")).toBeVisible();
    await expect(page.getByRole("heading",{name:"Execution history"})).toBeVisible();
    await expect(page.getByRole("heading",{name:"Financing history"})).toBeVisible();
    await expect(page.getByText("No financing accruals.")).toBeVisible();
    await expect(page.getByText(/commission · 1.2 USD/)).toBeVisible();
    const {rows:[counts]}=await fixture.owner.query(`SELECT
      (SELECT count(*)::int FROM vexel_live.fills) AS fills,
      (SELECT count(*)::int FROM vexel_live.terminal_events WHERE kind='valuation' AND evidence->>'reconciled'='true') AS reconciled`);
    expect(counts).toEqual({fills:3,reconciled:3});
    await page.getByRole("combobox",{name:"Order type"}).selectOption("limit");
    await page.getByLabel("Volume (lots)").fill("0.1");
    await page.getByLabel("Limit price").fill("103.02");
    await page.getByRole("button",{name:"Place test pending order"}).click();
    await expect(page.getByText(/limit · buy · working · placed/)).toBeVisible();
    await page.getByRole("button",{name:"Amend pending order"}).click();
    await page.getByLabel("Limit price").fill("103.01");
    await page.getByRole("button",{name:"Save pending amendment"}).click();
    await expect(page.getByText(/limit · buy · working · amended/)).toBeVisible();
    await fixture.quote("102.99","103.01");
    await expect(page.getByText(/limit · buy · filled · limit crossed/)).toBeVisible();
    await page.getByRole("button",{name:"Position protection"}).click();
    await page.getByLabel("Trailing distance").fill("0.50");
    await page.getByRole("button",{name:"Save test protection"}).click();
    await expect(page.getByText(/protection · sell · working · placed/)).toBeVisible();
    await fixture.quote("104","104.02");
    await expect(page.getByText(/protection · sell · working · trailing watermark/)).toBeVisible();
    await fixture.quote("103.49","103.51");
    await expect(page.getByText(/protection · sell · filled · trailing stop/)).toBeVisible();
    await expect(page.getByText("No open positions are available.")).toBeVisible();
    await page.getByRole("combobox",{name:"Order type"}).selectOption("market");
    await page.getByLabel("Volume (lots)").fill("1");
    await page.getByRole("button",{name:"Submit test market order"}).click();
    await expect(page.getByRole("button",{name:"Close position",exact:true})).toBeVisible();
    await fixture.quote("99.49","99.51");
    await expect(page.getByText("No open positions are available.")).toBeVisible();
    const liquidations=await fixture.owner.query(`SELECT count(*)::int AS count FROM vexel_live.staging_risk_events
      WHERE evidence->'liquidation'->>'status'='filled'`);
    expect(liquidations.rows[0].count).toBe(1);
    await page.getByRole("button",{name:"Sign out"}).click();
    await expect(page.getByRole("status")).toHaveText("Signed out");
  } finally {await fixture.close();}
});

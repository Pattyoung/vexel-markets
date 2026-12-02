import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { stagingTerminal } from "../src/live/staging-http";
import { browserStaging } from "./staging-browser-fixture";
import { reconcileLiveAccount } from "../src/live/reconcile";

jest.setTimeout(90000);
test("opens only governed owned staging accounts and serializes the account limit",async()=>{
  const f=await browserStaging(process.env.DATABASE_URL!,"http://localhost:3102",stagingTerminal,true,undefined,
    {maxProductLeverage:10,reserve:true,tickSecondary:true});
  try {
    const base="http://127.0.0.1:"+f.port+"/v1/live/";
    async function call(path:string,body?:object,token?:string){
      const response=await fetch(base+path,{method:body?"POST":"GET",headers:{
        ...(token?{Authorization:"Bearer "+token}:{}),...(body?{"Content-Type":"application/json","Idempotency-Key":randomUUID()}:{}),
      },body:body?JSON.stringify(body):undefined});
      return {status:response.status,body:await response.json()};
    }
    async function register(email:string){
      const password="staging-account-fixture";
      expect((await call("auth/register",{email,password})).status).toBe(202);
      expect((await call("auth/verify",{token:f.challenge(),password})).status).toBe(200);
      const token=(await call("auth/login",{email,password})).body.accessToken;
      return {token,id:(await call("profile",undefined,token)).body.profile.id};
    }
    const customer=await register("account-product@example.test"),other=await register("other-product@example.test");
    const policies="operations/staging-policy/";
    const proposal=await call(policies+"propose",{kind:"account_product",instrumentId:f.instrument,
      effectiveFrom:new Date(Date.now()-1000).toISOString(),effectiveTo:new Date(Date.now()+600000).toISOString(),
      reason:"Isolated account product test",terms:{accountType:"fixture",legalEntity:"staging-fixture",currencies:["USD"],
        leverages:[5,10,20],minimumLeverage:5,maximumLeverage:20,maximumAccounts:1,customerIds:[customer.id],
        marginModel:"notional_v1",maintenanceFraction:"0.5",jurisdiction:"ZZ",jurisdictionMaxLeverage:10,leverageChanges:"new_exposure_v1",
        instruments:[{id:f.instrument,maxLeverage:10,orderTypes:["market","limit"]},
          {id:f.secondary!.instrument,maxLeverage:10,orderTypes:["market","limit"]}],
        assetClassLeverage:{forex:10,metals:10},minimumBalance:{USD:"500"},minimumInitialDeposit:{USD:"600"},
        maintenanceBalance:{effect:"restrict_opening",account:{USD:"500"},assetClasses:{metals:{USD:"798"}}},
        concentration:{maxGross:"10000",maxNet:"10000",instruments:{[f.instrument]:"10000"},
          assetClasses:{forex:"10000"},groups:{training:{maxGross:"7200",instruments:[f.instrument,f.secondary!.instrument]}}},
        commission:{method:"per_lot",amount:"3",currency:"USD"}}},f.authorToken);
    expect(proposal.body).toMatchObject({status:"recorded"});
    const policy=proposal.body.versionId,decision={versionId:policy,reason:"Fixture staff review"};
    expect((await call(policies+"review",decision,f.authorToken)).status).toBe(403);
    for (const [action,token] of [["review",f.reviewerToken],["finance",f.financeToken],["activate",f.activatorToken]])
      expect((await call(policies+action,decision,token)).body).toMatchObject({status:"recorded"});
    expect((await call("account-products",undefined,customer.token)).body.rows).toEqual([]);
    const classification={customer:customer.id,jurisdiction:"ZZ",evidence:"Fictional staging classification",
      validUntil:new Date(Date.now()+450000).toISOString()};
    expect((await call("operations/staging-jurisdiction",classification,f.operationsToken)).status).toBe(403);
    expect((await call("operations/staging-jurisdiction",classification,f.complianceToken)).body.status).toBe("recorded");
    expect((await call("account-products",undefined,customer.token)).body.rows).toEqual([expect.objectContaining({id:policy,leverages:[5,10],
      instruments:[expect.objectContaining({id:f.instrument,assetClass:"forex"}),
        expect.objectContaining({id:f.secondary!.instrument,assetClass:"metals"})]})]);
    expect((await call("account-products",undefined,other.token)).body.rows).toEqual([]);
    const input={policy,currency:"USD",leverage:"10",key:randomUUID()};
    expect((await call("accounts",input,other.token)).body.status).toBe("configuration_unavailable");
    expect((await call("accounts",{...input,leverage:"20"},customer.token)).body.status).toBe("leverage_restricted");
    const inputs=[input,{...input,key:randomUUID()}];
    const results=await Promise.all(inputs.map(body=>call("accounts",body,customer.token)));
    expect(results.map(result=>result.body.status).sort()).toEqual(["account_limit_reached","created"]);
    const winner=results.findIndex(result=>result.body.status==="created");
    const account=results[winner].body.accountId;
    expect((await call("accounts",inputs[winner],customer.token)).body.accountId).toBe(account);
    expect((await call("accounts",undefined,customer.token)).body.accounts).toEqual([
      expect.objectContaining({account_id:account,eligible:false,productPolicyId:policy,leverage:10,balance:"0"}),
    ]);
    const review="operations/staging-accounts/"+account+"/review";
    const reviewTerms={decision:"approved",evidence:"Independent staging fixture review",validUntil:new Date(Date.now()+120000).toISOString()};
    expect((await call(review,reviewTerms,f.operationsToken)).status).toBe(403);
    expect((await call(review,reviewTerms,f.complianceToken)).body.status).toBe("recorded");
    expect((await call("accounts",undefined,customer.token)).body.accounts[0].eligible).toBe(true);
    expect((await call("accounts/"+account+"/deactivate",{},other.token)).status).toBe(404);
    expect((await call("accounts/"+account+"/deactivate",{},customer.token)).body.status).toBe("closed");
    expect((await call("accounts",undefined,customer.token)).body.accounts[0]).toMatchObject({eligible:false,decision:"closed"});
    expect((await f.owner.query("SELECT count(*)::int AS count FROM vexel_live.audit_outbox WHERE kind LIKE 'staging.account.%'")).rows[0].count).toBe(4);
    const funded=(await call("accounts",{...input,key:randomUUID()},customer.token)).body.accountId;
    expect((await call("operations/staging-accounts/"+funded+"/review",reviewTerms,f.complianceToken)).body.status).toBe("recorded");
    const quote=await f.quote("100","100.02");
    const orders="accounts/"+funded+"/orders", order={type:"market",instrument:f.instrument,quote,side:"buy",price:"100.02"};
    expect((await call(orders,{...order,lots:"0.1"},customer.token)).body.reason).toBe("minimum_initial_deposit_unmet");
    expect((await call("accounts",undefined,customer.token)).body.accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({account_id:funded,initialDeposit:{currency:"USD",required:"600",booked:"0",met:false,policyId:policy}}),
    ]));
    const event=randomUUID();
    await f.owner.query("INSERT INTO vexel_live.test_opening_evidence VALUES($1,$2,800)",[event,funded]);
    await f.owner.query(`INSERT INTO vexel_live.journals(account_id,chart_id,entity,currency,event_id,kind,book,debit,credit,amount)
      SELECT account_id,chart_id,entity,currency,$2,'test_seed','customer','cash_control','customer_liability',800
      FROM vexel_live.account_books WHERE account_id=$1`,[funded,event]);
    const instructions="accounts/"+funded+"/instructions";
    const pending=(await call(instructions,{action:"place",kind:"limit",instrument:f.instrument,side:"buy",lots:"0.2",limit:"99"},customer.token)).body;
    expect(pending).toMatchObject({status:"working"});
    const details="accounts/"+funded+"/valuation";
    expect((await call(details,undefined,customer.token)).body.valuation).toMatchObject({pendingMargin:"200.04"});
    const trade=(await call(orders,{...order,lots:"0.5"},customer.token)).body;
    expect(trade).toMatchObject({status:"filled"});
    expect((await call(details,undefined,customer.token)).body.valuation)
      .toMatchObject({usedMargin:"500.1",maintenanceMargin:"250.05",actualBalance:"798.5",pendingMargin:"200.04"});
    expect((await call(orders,{...order,lots:"0.2"},customer.token)).body.status).toBe("rejected");
    const {rows:[fill]}=await f.owner.query("SELECT margin_evidence FROM vexel_live.fills");
    expect(fill.margin_evidence).toMatchObject({mode:"product_notional_v1",productPolicyId:policy,leverage:10});
    const verifier=await f.owner.connect();
    try {
      await verifier.query("BEGIN");
      await verifier.query("ALTER TABLE vexel_live.fills DISABLE TRIGGER immutable_history");
      await verifier.query("UPDATE vexel_live.fills SET margin_evidence=jsonb_set(margin_evidence,'{leverage}','20')");
      expect(await reconcileLiveAccount(verifier,funded,[quote])).toMatchObject({reconciled:false,
        exceptions:expect.arrayContaining([expect.objectContaining({kind:"margin_evidence_mismatch"})])});
    } finally {await verifier.query("ROLLBACK");verifier.release();}
    const metalQuote=await f.secondary!.quote("50","50.02");
    const metal={...order,instrument:f.secondary!.instrument,quote:metalQuote,price:"50.02",lots:"0.1"};
    expect((await call(instructions,{action:"place",kind:"stop",instrument:metal.instrument,
      side:"buy",lots:"0.1",trigger:"51"},customer.token)).body.reason).toBe("account_product_restricted");
    const competing=await Promise.all([call(orders,metal,customer.token),call(orders,metal,customer.token)]);
    expect(competing.map(result=>result.body.reason ?? result.body.status).sort()).toEqual(["filled","product_correlated_group_limit"]);
    const metalTrade=competing.find(result=>result.body.status==="filled")!.body;
    expect(metalTrade).toMatchObject({status:"filled"});
    expect((await call(details,undefined,customer.token)).body.valuation)
      .toMatchObject({usedMargin:"512.61",pendingMargin:"200.04",reconciled:true});
    const evidence=await f.owner.connect();
    try {
      await evidence.query("BEGIN");
      await evidence.query("ALTER TABLE vexel_live.orders DISABLE TRIGGER immutable_history");
      await evidence.query(`UPDATE vexel_live.orders SET request=jsonb_set(request,'{productExposure,gross}','"1"')
        WHERE id=$1`,[metalTrade.orderId]);
      expect(await reconcileLiveAccount(evidence,funded,[quote,metalQuote])).toMatchObject({reconciled:false,
        exceptions:expect.arrayContaining([expect.objectContaining({kind:"product_exposure_evidence_mismatch",source_id:metalTrade.orderId})])});
    } finally {await evidence.query("ROLLBACK");evidence.release();}
    const close="accounts/"+funded+"/close";
    expect((await call(close,{...metal,side:"sell",price:"50",positionId:metalTrade.positionId},customer.token)).body)
      .toMatchObject({status:"filled"});
    expect((await call(orders,metal,customer.token)).body.reason).toBe("maintenance_balance_below_threshold");
    expect((await f.owner.query(`SELECT evidence FROM vexel_live.audit_outbox
      WHERE kind='staging.account.maintenance_balance.v1' AND evidence->>'restricted'='true'`)).rows)
      .toEqual([expect.objectContaining({evidence:expect.objectContaining({policyId:policy,required:"798",account:funded})})]);
    const leveragePath="accounts/"+funded+"/leverage";
    const requestTerms={action:"request",key:randomUUID(),leverage:"5"};
    const change=(await call(leveragePath,requestTerms,customer.token)).body;
    expect(change).toMatchObject({status:"requested"});
    expect((await call(leveragePath,requestTerms,customer.token)).body).toEqual(change);
    expect((await call(leveragePath,{...requestTerms,key:randomUUID()},customer.token)).body.status).toBe("request_pending");
    expect((await call(leveragePath,undefined,other.token)).body.rows).toEqual([]);
    const reviewChange="operations/staging-accounts/"+funded+"/leverage";
    const changeDecision={action:"approved",id:change.id,reason:"Finance fixture approved change"};
    expect((await call(reviewChange,changeDecision,customer.token)).status).toBe(403);
    expect((await call(reviewChange,changeDecision,f.financeToken)).body.status).toBe("pending_orders_block_change");
    expect((await call(instructions,{action:"cancel",id:pending.id,revision:pending.revision},customer.token)).body.status).toBe("cancelled");
    expect((await call(reviewChange,changeDecision,f.financeToken)).body.status).toBe("approved");
    expect((await call("accounts",undefined,customer.token)).body.accounts.find((row:{account_id:string})=>row.account_id===funded).leverage).toBe(5);
    expect((await call(details,undefined,customer.token)).body.valuation).toMatchObject({usedMargin:"500.1",reconciled:true});
    const newExposure=(await call(orders,{...order,lots:"0.1"},customer.token)).body;
    expect(newExposure).toMatchObject({status:"filled"});
    expect((await call(details,undefined,customer.token)).body.valuation).toMatchObject({usedMargin:"700.14",reconciled:true});
    expect((await call(close,{...order,side:"sell",price:"100",lots:"0.1",positionId:newExposure.positionId},customer.token)).body)
      .toMatchObject({status:"filled"});
    expect((await call(policies+"suspend",decision,f.financeToken)).status).toBe(403);
    expect((await call(policies+"suspend",decision,f.activatorToken)).body.status).toBe("recorded");
    expect((await call("account-products",undefined,customer.token)).body.rows).toEqual([]);
    expect((await call(orders,{...order,lots:"0.1"},customer.token)).body.reason).toBe("account_product_restricted");
    expect((await call(policies+"resume",decision,f.activatorToken)).body.status).toBe("recorded");
    expect((await call("account-products",undefined,customer.token)).body.rows).toHaveLength(1);
    expect((await call(policies+"retire",decision,f.activatorToken)).body.status).toBe("recorded");
    expect((await call(orders,{...order,lots:"0.1"},customer.token)).body.reason).toBe("account_product_restricted");
    expect((await call(close,{...order,side:"sell",price:"100",lots:"0.2",positionId:trade.positionId},customer.token)).body)
      .toMatchObject({status:"filled"});
    expect((await call(details,undefined,customer.token)).body.valuation).toMatchObject({usedMargin:"300.06"});
  } finally {await f.close();}
});

test("charges a product override in its original currency and reconciles the governed conversion",async()=>{
  const f=await browserStaging(process.env.DATABASE_URL!,"http://localhost:3102",stagingTerminal,true,
    {currency:"USD",primaryProfit:"EUR",secondaryProfit:"EUR",functionalPosting:true,exposures:true},{accountLeverage:10});
  try {
    async function call(path:string,body:object,token?:string) {
      const response=await fetch(`http://127.0.0.1:${f.port}/v1/live/${path}`,{method:"POST",
        headers:{"Content-Type":"application/json","Idempotency-Key":randomUUID(),...(token?{Authorization:"Bearer "+token}:{})},
        body:JSON.stringify(body)});
      return response.json();
    }
    const email="product-fx@example.test",password="staging-account-fixture";
    await call("auth/register",{email,password});
    await call("auth/verify",{token:f.challenge(),password});
    const {accessToken}=await call("auth/login",{email,password});
    const {rows:[identity]}=await f.owner.query("SELECT identity_id AS id FROM vexel_live.credentials WHERE email=$1",[email]);
    const workflow="operations/staging-policy/";
    const proposal=await call(workflow+"propose",{kind:"account_product",instrumentId:f.instrument,
      effectiveFrom:new Date(Date.now()-1000).toISOString(),effectiveTo:new Date(Date.now()+600000).toISOString(),
      reason:"FX fee fixture",terms:{accountType:"fx-fee",legalEntity:"staging-fixture",currencies:["USD"],
        leverages:[10],minimumLeverage:10,maximumLeverage:10,maximumAccounts:1,customerIds:[identity.id],
        commission:{method:"fixed",amount:"3",currency:"EUR"},deferredCommission:"receivable_v1"}},f.authorToken);
    expect(proposal.status).toBe("recorded");
    for (const [action,token] of [["review",f.reviewerToken],["finance",f.financeToken],["activate",f.activatorToken]])
      expect((await call(workflow+action,{versionId:proposal.versionId,reason:"FX fee fixture"},token)).status).toBe("recorded");
    const {accountId}=await call("accounts",{policy:proposal.versionId,currency:"USD",leverage:"10",key:randomUUID()},accessToken);
    expect(accountId).toBeDefined();
    expect((await call("operations/staging-accounts/"+accountId+"/review",
      {decision:"approved",evidence:"Isolated FX product",validUntil:new Date(Date.now()+120000).toISOString()},f.complianceToken)).status).toBe("recorded");
    const event=randomUUID();
    await f.owner.query("INSERT INTO vexel_live.test_opening_evidence VALUES($1,$2,800)",[event,accountId]);
    await f.owner.query(`INSERT INTO vexel_live.journals(account_id,chart_id,entity,currency,event_id,kind,book,debit,credit,amount)
      SELECT account_id,chart_id,entity,currency,$2,'test_seed','customer','cash_control','customer_liability',800
      FROM vexel_live.account_books WHERE account_id=$1`,[accountId,event]);
    const quote=await f.quote("100","100.02"),orders="accounts/"+accountId+"/orders";
    const order={type:"market",instrument:f.instrument,quote,side:"buy",lots:"1",price:"100.02"};
    expect(await call(orders,order,accessToken)).toMatchObject({status:"rejected",reason:"fx_conversion_unavailable"});
    await f.fxPair("EUR","USD","1.10","1.11");
    const source=await f.fxPair("EUR","GBP","0.85","0.86");
    const opened=await call(orders,order,accessToken);
    expect(opened).toMatchObject({status:"filled"});
    const {rows:[fill]}=await f.owner.query("SELECT fx_evidence FROM vexel_live.fills");
    expect(fill.fx_evidence.commission).toMatchObject({sourceAmount:"-3",amount:"-3.33",legs:[expect.objectContaining({side:"ask"})]});
    const {rows:[exposure]}=await f.owner.query("SELECT currency,trim_scale(original)::text AS original,trim_scale(carrying)::text AS carrying FROM vexel_live.fx_exposures");
    expect(exposure).toEqual({currency:"EUR",original:"3",carrying:"2.58"});
    await f.owner.query(`INSERT INTO vexel_live.fx_observations
      (id,entitlement_id,provider,provider_symbol,observation_id,base,quote,bid,ask,source_at,provenance)
      VALUES(gen_random_uuid(),$1,'staging-fixture','EUR/GBP',$2,'EUR','GBP',0.95,0.96,clock_timestamp(),'test_fixture')`,
    [source.entitlement,randomUUID()]);
    const fxRoute="operations/staging-fx-exposure/";
    const input={exposureId:opened.executionId,original:"1",reason:"Isolated product fee settlement"};
    const preview=await call(fxRoute+"preview",input,f.operationsToken);
    expect(preview.realized).toBe("0.09");
    const requestId=randomUUID();
    await call(fxRoute+"request",{...input,requestId},f.operationsToken);
    const approval={requestId,reason:input.reason,approvalFingerprint:preview.approvalFingerprint};
    const settled=await call(fxRoute+"approve",approval,f.financeToken);
    expect(await call(fxRoute+"approve",approval,f.financeToken)).toEqual(settled);
    expect((await f.owner.query("SELECT count(*)::int AS count FROM vexel_live.fx_settlements")).rows[0].count).toBe(1);
    const client=await f.owner.connect();
    try {expect(await reconcileLiveAccount(client,accountId,[quote])).toMatchObject({actualBalance:"796.67",reconciled:true});}
    finally {client.release();}
  } finally {await f.close();}
});

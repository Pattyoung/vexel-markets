import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { stagingTerminal } from "../src/live/staging-http";
import { browserStaging } from "./staging-browser-fixture";
import { reconcileLiveAccount } from "../src/live/reconcile";

jest.setTimeout(90000);

test("serializes pending account capacity and liquidates multiple instruments in approved order",async()=>{
  const f=await browserStaging(process.env.DATABASE_URL!,"http://localhost:3102",stagingTerminal,true,undefined,
    {reserve:true,portfolioLiquidation:true});
  try {
    const second=f.secondary!;
    let access="";
    async function call(path:string,body?:object) {
      const response=await fetch("http://127.0.0.1:"+f.port+"/v1/live/"+path,{method:body ? "POST" : "GET",
        headers:{Authorization:"Bearer "+access,...(body ? {"Content-Type":"application/json","Idempotency-Key":randomUUID()} : {})},
        body:body ? JSON.stringify(body) : undefined});
      const result=await response.json();
      expect(response.status).toBe(path==="auth/register" ? 202 : 200);
      return result;
    }
    const email="portfolio-risk@example.test",password="stage-only-passphrase";
    await call("auth/register",{email,password});
    await call("auth/verify",{token:f.challenge(),password});
    access=(await call("auth/login",{email,password})).accessToken;
    await f.fund(email);
    const a="accounts/"+f.account;
    const firstQuote=await f.quote("100","100.02"),secondQuote=await second.quote("200","200.02");
    const params={action:"place",kind:"limit",side:"buy",lots:"5"};
    const [left,right]=await Promise.all([
      call(a+"/instructions",{...params,instrument:f.instrument,limit:"98"}),
      call(a+"/instructions",{...params,instrument:second.instrument,limit:"198"}),
    ]);
    expect([left.status,right.status]).toEqual(["working","working"]);
    expect((await call(a+"/valuation")).valuation).toMatchObject({pendingMargin:"1000",availableMargin:"0"});
    const db=await f.owner.connect();
    try {
      await db.query("BEGIN");
      await db.query(`UPDATE vexel_live.staging_instructions SET terms=jsonb_set(terms,'{lots}','"4"') WHERE id=$1`,[left.id]);
      expect(await reconcileLiveAccount(db,f.account)).toMatchObject({reconciled:false,exceptions:expect.arrayContaining([
        {kind:"pending_margin_reservation_mismatch",source_id:left.id},
      ])});
    } finally {await db.query("ROLLBACK");db.release();}
    const blocked=await call(a+"/orders",{type:"market",instrument:f.instrument,quote:firstQuote,side:"buy",lots:"1",price:"100.02"});
    expect(blocked).toMatchObject({status:"rejected",reason:"pending_margin_reserved"});
    for(const order of [left,right]) {
      expect(await call(a+"/instructions",{action:"cancel",id:order.id,revision:"1"})).toMatchObject({status:"cancelled"});
    }
    expect((await call(a+"/valuation")).valuation).toMatchObject({pendingMargin:"0",availableMargin:"1000"});
    const first=await call(a+"/orders",{type:"market",instrument:f.instrument,quote:firstQuote,side:"buy",lots:"1",price:"100.02"});
    const other=await call(a+"/orders",{type:"market",instrument:second.instrument,quote:secondQuote,side:"buy",lots:"2",price:"200.02"});
    expect(first.status).toBe("filled");
    expect(other.status).toBe("filled");
    await f.quote("97","97.02");
    await second.quote("197","197.02");
    const deadline=Date.now()+15000;
    let liquidations:{positionId:string}[]=[];
    while (Date.now()<deadline) {
      liquidations=(await f.owner.query(`SELECT evidence->'liquidation'->>'positionId' AS "positionId"
        FROM vexel_live.staging_risk_events WHERE evidence->'liquidation'->>'status'='filled' ORDER BY recorded_at,id`)).rows;
      if (liquidations.length===2) break;
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    expect(liquidations).toEqual([{positionId:other.positionId},{positionId:first.positionId}]);
    expect((await call(a+"/valuation")).valuation).toMatchObject({usedMargin:"0",pendingMargin:"0",actualBalance:"82",reconciled:true});
  } finally {await f.close();}
});

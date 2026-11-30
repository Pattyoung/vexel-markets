import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { stagingTerminal } from "../src/live/staging-http";
import { browserStaging } from "./staging-browser-fixture";

jest.setTimeout(90000);
test("enforces governed proposals and cross-currency tiered initial and maintenance margin",async()=>{
  const f=await browserStaging(process.env.DATABASE_URL!,"http://localhost:3102",stagingTerminal,true,
    {currency:"USD",primaryProfit:"EUR",secondaryProfit:"JPY"},{tiered:true,reserve:true});
  try {
    let access="";
    async function call(path:string,body?:object,status=200,token=access) {
      const response=await fetch("http://127.0.0.1:"+f.port+"/v1/live/"+path,{
        method:body ? "POST" : "GET",headers:{Authorization:"Bearer "+token,
          ...(body ? {"Content-Type":"application/json","Idempotency-Key":randomUUID()} : {})},
        body:body ? JSON.stringify(body) : undefined,
      });
      const result=await response.json();
      expect({status:response.status,error:response.status!==status ? result : undefined}).toEqual({status,error:undefined});
      return result;
    }
    const email="governed-risk@example.test",password="staging-fixture-password";
    await call("auth/register",{email,password},202);
    await call("auth/verify",{token:f.challenge(),password});
    access=(await call("auth/login",{email,password})).accessToken;
    await f.fund(email);
    const {rows:[discovery]}=await f.owner.query("SELECT id FROM vexel_live.instruments WHERE symbol='SPX'");
    const base="operations/staging-policy",reason="Independent staging review";
    const proposal={kind:"risk",instrumentId:discovery.id,terms:{marginPerLot:"100",maxAccountLots:"5",maxGrossLots:"10"},
      effectiveFrom:new Date(Date.now()-1000).toISOString(),effectiveTo:new Date(Date.now()+3600000).toISOString(),reason};
    await call(base,undefined,403);
    const declined=await call(base+"/propose",proposal,200,f.authorToken);
    await call(base+"/return",{versionId:declined.versionId,reason},200,f.reviewerToken);
    await call(base+"/review",{versionId:declined.versionId,reason},409,f.reviewerToken);
    const version=await call(base+"/propose",proposal,200,f.authorToken);
    const decision={versionId:version.versionId,reason};
    await call(base+"/review",decision,403,f.authorToken);
    await call(base+"/review",decision,200,f.reviewerToken);
    await call(base+"/activate",decision,409,f.activatorToken);
    await call(base+"/finance",decision,200,f.financeToken);
    await call(base+"/activate",decision,200,f.activatorToken);
    expect((await call(base,undefined,200,f.financeToken)).rows).toEqual(expect.arrayContaining([
      expect.objectContaining({id:version.versionId,status:"effective"}),
      expect.objectContaining({id:declined.versionId,status:"returned"}),
    ]));
    expect((await call("instruments")).instruments.find((row:{id:string})=>row.id===discovery.id))
      .toMatchObject({trading_status:"specification_required",testQuote:null});
    await call(base+"/retire",decision,200,f.activatorToken);
    expect((await f.owner.query("SELECT count(*)::int AS count FROM vexel_live.audit_outbox WHERE kind LIKE 'staging.policy.%'")).rows[0].count)
      .toBe(7);

    const account="accounts/"+f.account;
    const quote=await f.quote("100","100.02");
    const order={type:"market",instrument:f.instrument,quote,lots:"2",side:"buy",price:"100.02"};
    expect(await call(account+"/orders",order)).toMatchObject({status:"rejected"});
    await f.fxPair("EUR","USD","1.10","1.11");
    await f.fxPair("EUR","GBP","0.85","0.86");
    expect(await call(account+"/estimate",{instrument:f.instrument,lots:"2",side:"buy"})).toMatchObject({
      status:"estimated",margin:"288.6",maintenanceMargin:"166.5",
    });
    const pending=await call(account+"/instructions",{action:"place",kind:"limit",side:"buy",lots:"2",instrument:f.instrument,limit:"98"});
    expect(pending).toMatchObject({status:"working"});
    expect((await call(account+"/valuation")).valuation).toMatchObject({pendingMargin:"288.6",reconciled:true});
    expect(await call(account+"/instructions",{action:"cancel",id:pending.id,revision:"1"})).toMatchObject({status:"cancelled"});
    const opened=await call(account+"/orders",order);
    expect(opened.status).toBe("filled");
    expect((await call(account+"/valuation")).valuation).toMatchObject({usedMargin:"288.6",maintenanceMargin:"166.5",reconciled:true});
    await f.quote("96.17","96.19");
    let status="";
    const deadline=Date.now()+12000;
    while (Date.now()<deadline) {
      status=(await call(account+"/valuation")).valuation.risk?.status;
      if (status==="maintenance_breach") break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    expect(status).toBe("maintenance_breach");
    const closing=await f.quote("101","101.02");
    expect(await call(account+"/close",{...order,quote:closing,lots:"1",positionId:opened.positionId,side:"sell",price:"101"}))
      .toMatchObject({status:"filled"});
    expect((await call(account+"/valuation")).valuation).toMatchObject({usedMargin:"111",maintenanceMargin:"66.6",reconciled:true});
  } finally {await f.close();}
});

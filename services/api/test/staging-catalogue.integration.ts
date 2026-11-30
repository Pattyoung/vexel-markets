import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { stagingTerminal } from "../src/live/staging-http";
import { browserStaging } from "./staging-browser-fixture";

jest.setTimeout(90000);
test.each([false,true])("discovers catalogue and enforces approved tick contracts and sessions (closed=%s)",async closedPrimary=>{
  const f=await browserStaging(process.env.DATABASE_URL!,"http://localhost:3102",stagingTerminal,false,undefined,
    {tickContract:true,closedPrimary});
  try {
    const email="catalogue@example.test",password="stage-only-passphrase";
    let access="";
    async function call(path:string,body?:object) {
      const response=await fetch("http://127.0.0.1:"+f.port+"/v1/live/"+path,{method:body ? "POST" : "GET",
        headers:{Authorization:"Bearer "+access,...(body ? {"Content-Type":"application/json","Idempotency-Key":randomUUID()} : {})},
        body:body ? JSON.stringify(body) : undefined});
      const result=await response.json();
      expect(response.status).toBe(path==="auth/register" ? 202 : 200);
      return result;
    }
    await call("auth/register",{email,password});
    await call("auth/verify",{token:f.challenge(),password});
    access=(await call("auth/login",{email,password})).accessToken;
    await f.fund(email);
    const quote=await f.quote("100","100.02");
    const {instruments}=await call("instruments");
    const discovery=instruments.filter((row:{trading_status:string})=>row.trading_status==="specification_required");
    expect(discovery).toHaveLength(32);
    expect(new Set(discovery.map((row:{category:string})=>row.category)).size).toBe(8);
    expect(discovery.every((row:{testQuote:unknown})=>row.testQuote===null)).toBe(true);
    expect(instruments.find((row:{id:string})=>row.id===f.instrument)).toMatchObject({
      trading_status:closedPrimary ? "market_closed" : "staging_test_only",
      specification:{method:"tick_value_v1",tickValue:"0.25",minimumStopDistance:"0.10"},
    });
    const account="accounts/"+f.account;
    const order={type:"market",instrument:f.instrument,quote,lots:"1",side:"buy",price:"100.02"};
    const opened=await call(account+"/orders",order);
    if (closedPrimary) {
      expect(opened).toMatchObject({status:"rejected",reason:"quote_unavailable"});
      return;
    }
    expect(opened.status).toBe("filled");
    expect(await call(account+"/instructions",{action:"place",kind:"protection",instrument:f.instrument,
      positionId:opened.positionId,stopLoss:"99.95"})).toMatchObject({status:"rejected",reason:"below_minimum_stop_distance"});
    const close=await f.quote("101","101.02");
    expect(await call(account+"/close",{...order,quote:close,side:"sell",price:"101",positionId:opened.positionId}))
      .toMatchObject({status:"filled"});
    expect((await call(account+"/valuation")).valuation).toMatchObject({realizedPnl:"24.5",actualBalance:"1020.5",reconciled:true});
  } finally {await f.close();}
});

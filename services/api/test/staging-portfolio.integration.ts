import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { stagingTerminal } from "../src/live/staging-http";
import { browserStaging } from "./staging-browser-fixture";

jest.setTimeout(90000);

test("values multiple instruments and holds new exposure when a portfolio mark expires",async()=>{
  const fixture=await browserStaging(process.env.DATABASE_URL!,"http://localhost:3102",stagingTerminal,true);
  try {
    const email="stage-portfolio@example.test",password="stage-only-passphrase";
    const secondary=fixture.secondary!;
    let access="";
    async function call(path:string,body?:object) {
      const response=await fetch("http://127.0.0.1:"+fixture.port+"/v1/live/"+path,{
        method:body ? "POST" : "GET",
        headers:{Authorization:"Bearer "+access,...(body ? {"Content-Type":"application/json","Idempotency-Key":randomUUID()} : {})},
        body:body ? JSON.stringify(body) : undefined,
      });
      expect(response.ok).toBe(true);
      return response.json();
    }
    await call("auth/register",{email,password});
    await call("auth/verify",{token:fixture.challenge(),password});
    access=(await call("auth/login",{email,password})).accessToken;
    await fixture.fund(email);
    const account="accounts/"+fixture.account;
    const first=await fixture.quote("100","100.02");
    const second=await secondary.quote("200","200.02");
    const buy={type:"market",instrument:fixture.instrument,quote:first,side:"buy",lots:"1",price:"100.02"};
    const sell={type:"market",instrument:secondary.instrument,quote:second,side:"sell",lots:"2",price:"200"};
    const opened=await Promise.all([call(account+"/orders",buy),call(account+"/orders",sell)]);
    for (const result of opened) expect(result).toMatchObject({status:"filled"});
    const updated=await fixture.quote("101","101.02");
    await secondary.quote("199","199.02");
    const {valuation}=await call(account+"/valuation");
    expect(valuation).toMatchObject({expectedBalance:"994",usedMargin:"300",unrealizedPnl:"294",equity:"1288",
      freeMargin:"988",reconciled:true,exposure:expect.arrayContaining([
        expect.objectContaining({asset_class:"forex",net_lots:"1"}),
        expect.objectContaining({asset_class:"metals",net_lots:"-2"}),
      ])});
    expect(await call(account+"/close",{instrument:fixture.instrument,positionId:opened[0].positionId,
      quote:updated,lots:"0.5",side:"sell",price:"101"})).toMatchObject({status:"filled"});
    expect((await call(account+"/valuation")).valuation).toMatchObject({realizedPnl:"49",usedMargin:"250",reconciled:true});
    await secondary.quote("199","199.02",true);
    expect((await call(account+"/valuation")).valuation).toMatchObject({equity:null,unrealizedPnl:null});
    expect(await call(account+"/orders",{...buy,quote:updated,price:"101.02"})).toMatchObject({status:"rejected",reason:"risk_rejected"});
  } finally {await fixture.close();}
});

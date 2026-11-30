import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { stagingTerminal } from "../src/live/staging-http";
import { browserStaging } from "./staging-browser-fixture";

jest.setTimeout(90000);

test("executes all six pending variants with atomic revisions, expiry and protective closes",async()=>{
  const fixture=await browserStaging(process.env.DATABASE_URL!,"http://localhost:3102",stagingTerminal);
  try {
    const email="stage-instructions@example.test",password="stage-only-passphrase";
    let access="";
    async function call(path:string,body?:object,key=randomUUID()){
      const response=await fetch("http://127.0.0.1:"+fixture.port+"/v1/live/"+path,{method:body ? "POST" : "GET",
        headers:{"Authorization":"Bearer "+access,...(body ? {"Content-Type":"application/json","Idempotency-Key":key} : {})},
        body:body ? JSON.stringify(body) : undefined});
      return {status:response.status,body:await response.json()};
    }
    expect((await call("auth/register",{email,password})).status).toBe(202);
    expect((await call("auth/verify",{token:fixture.challenge(),password})).status).toBe(200);
    access=(await call("auth/login",{email,password})).body.accessToken;
    await fixture.fund(email);
    const endpoint="accounts/"+fixture.account+"/instructions";
    async function state(id:string,expected:string){
      for (let attempt=0;attempt<80;attempt++) {
        const row=(await call(endpoint)).body.rows.find((item:{id:string})=>item.id===id);
        if (row?.state===expected) return row;
        if (row && ["filled","expired","cancelled","rejected"].includes(row.state)) {
          throw new Error("Unexpected terminal instruction state "+JSON.stringify(row));
        }
        await new Promise(resolve=>setTimeout(resolve,75));
      }
      throw new Error("Instruction did not reach "+expected);
    }
    await fixture.quote("100","100.02");
    for (const scenario of [
      {kind:"limit",side:"buy",limit:"100.02",mark:["99.99","100.01"]},
      {kind:"limit",side:"sell",limit:"100",mark:["100.01","100.03"]},
      {kind:"stop",side:"buy",trigger:"100.02",mark:["100.02","100.04"]},
      {kind:"stop",side:"sell",trigger:"100",mark:["99.98","100"]},
      {kind:"stop_limit",side:"buy",trigger:"100.03",limit:"100.03",mark:["100.03","100.05"],limitMark:["100","100.02"]},
      {kind:"stop_limit",side:"sell",trigger:"99.99",limit:"99.99",mark:["99.98","100"],limitMark:["100","100.02"]},
    ]) {
      const placed=await call(endpoint,{action:"place",instrument:fixture.instrument,lots:"0.1",
        kind:scenario.kind,side:scenario.side,limit:scenario.limit,trigger:scenario.trigger});
      expect(placed.body).toMatchObject({status:"working"});
      await fixture.quote(scenario.mark[0],scenario.mark[1]);
      if (scenario.limitMark) {
        await state(placed.body.id,"armed");
        await fixture.quote(scenario.limitMark[0],scenario.limitMark[1]);
      }
      await state(placed.body.id,"filled");
    }
    const limit={action:"place",instrument:fixture.instrument,lots:"0.1",kind:"limit",side:"buy",limit:"98.00"};
    const key=randomUUID();
    const first=(await call(endpoint,limit,key)).body;
    expect((await call(endpoint,limit,key)).body).toEqual(first);
    expect((await call(endpoint,{...limit,limit:"98.01"},key)).body).toMatchObject({reason:"idempotency_conflict"});
    const [left,right]=await Promise.all([
      call(endpoint,{action:"cancel",id:first.id,revision:"1"}),
      call(endpoint,{...limit,action:"amend",id:first.id,revision:"1",limit:"98.01"}),
    ]);
    expect([left.body,right.body].filter(result=>result.reason==="instruction_changed")).toHaveLength(1);
    const latest=(await call(endpoint)).body.rows.find((row:{id:string})=>row.id===first.id);
    if (latest.state==="working") await call(endpoint,{action:"cancel",id:first.id,revision:String(latest.revision)});
    await state(first.id,"cancelled");
    const expiring=(await call(endpoint,{...limit,expiresAt:new Date(Date.now()+1500).toISOString()})).body;
    await state(expiring.id,"expired");

    const positions=(await call("accounts/"+fixture.account+"/positions")).body.rows;
    const long=positions.find((position:{remaining:string})=>!position.remaining.startsWith("-"));
    const short=positions.find((position:{remaining:string})=>position.remaining.startsWith("-"));
    const target=(await call(endpoint,{action:"place",instrument:fixture.instrument,kind:"protection",
      positionId:long.position_id,takeProfit:"100.50"})).body;
    const stop=(await call(endpoint,{action:"place",instrument:fixture.instrument,kind:"protection",
      positionId:short.position_id,stopLoss:"100.52"})).body;
    expect((await call(endpoint,{action:"amend",id:stop.id,revision:"1",stopLoss:"100.53"})).body)
      .toMatchObject({reason:"stop_cannot_loosen"});
    await fixture.quote("100.50","100.52");
    expect((await state(target.id,"filled")).last_decision).toBe("take_profit");
    expect((await state(stop.id,"filled")).last_decision).toBe("stop_loss");
    const {rows:[evidence]}=await fixture.owner.query(`SELECT
      (SELECT count(*)::int FROM vexel_live.fills) AS fills,
      (SELECT count(*)::int FROM vexel_live.terminal_events WHERE kind='valuation' AND evidence->>'reconciled'='true') AS reconciled`);
    expect(evidence).toEqual({fills:8,reconciled:8});
  } finally {await fixture.close();}
});

import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { stagingTerminal } from "../src/live/staging-http";
import { browserStaging } from "./staging-browser-fixture";
import { reconcileLiveAccount } from "../src/live/reconcile";

jest.setTimeout(90000);
test("recognizes an approved commission receivable and clears it with partial settlements",async()=>{
  const f=await browserStaging(process.env.DATABASE_URL!,"http://localhost:3102",stagingTerminal,true,
    {currency:"USD",primaryProfit:"EUR",secondaryProfit:"JPY",functionalPosting:true,exposures:true});
  try {
    const base="operations/staging-fx-exposure/",reason="Verified isolated settlement evidence";
    const email="stage-exposure@example.test",password="stage-only-passphrase";
    async function call(path:string,body:object,token="",status=200){
      const response=await fetch("http://127.0.0.1:"+f.port+"/v1/live/"+path,{method:"POST",
        headers:{"Content-Type":"application/json",Authorization:"Bearer "+token,"Idempotency-Key":randomUUID()},
        body:JSON.stringify(body)});
      const result=await response.json();
      expect({status:response.status,error:response.status!==status ? result : undefined}).toEqual({status,error:undefined});
      return result;
    }
    await call("auth/register",{email,password},"",202);
    await call("auth/verify",{token:f.challenge(),password});
    const login=await call("auth/login",{email,password});
    await f.fund(email);
    await f.fxPair("EUR","USD","1.10","1.11");
    const source=await f.fxPair("EUR","GBP","0.85","0.86");
    const quote=await f.quote("100","100.02");
    const opening=await call("accounts/"+f.account+"/orders",{type:"market",instrument:f.instrument,quote,
      side:"buy",lots:"1",price:"100.02"},login.accessToken);
    expect(opening.status).toBe("filled");
    const exposureId=opening.executionId;
    const report={accountId:f.account,reason};
    await call(base+"inspect",report,login.accessToken,403);
    expect((await call(base+"inspect",report,f.financeToken)).rows).toMatchObject([
      {id:exposureId,currency:"EUR",original:"2",clearing:"1.72",unsettled:"2",functional_currency:"GBP"},
    ]);
    async function rate(bid:string,ask:string) {
      await f.owner.query(`INSERT INTO vexel_live.fx_observations
        (id,entitlement_id,provider,provider_symbol,observation_id,base,quote,bid,ask,source_at,provenance)
        VALUES(gen_random_uuid(),$1,'staging-fixture','EUR/GBP',$2,'EUR','GBP',$3,$4,clock_timestamp(),'test_fixture')`,
      [source.entitlement,randomUUID(),bid,ask]);
    }
    await rate("0.95","0.96");
    const input={exposureId,original:"1",reason};
    const preview=await call(base+"preview",input,f.operationsToken);
    expect(preview).toMatchObject({realized:"0.09",evidence:expect.objectContaining({amount:"0.95"})});
    const rejectedId=randomUUID(),cancelledId=randomUUID();
    for (const id of [rejectedId,cancelledId]) await call(base+"request",{...input,requestId:id},f.operationsToken);
    await call(base+"reject",{requestId:rejectedId,reason},f.operationsToken,403);
    await call(base+"reject",{requestId:rejectedId,reason},f.financeToken);
    await call(base+"cancel",{requestId:cancelledId,reason},f.operationsToken);
    for (const id of [rejectedId,cancelledId]) {
      await call(base+"approve",{requestId:id,reason,approvalFingerprint:preview.approvalFingerprint},f.financeToken,409);
    }
    expect((await call(base+"inspect",report,f.financeToken)).rows[0].history).toEqual(expect.arrayContaining([
      expect.objectContaining({id:rejectedId,status:"rejected"}),
      expect.objectContaining({id:cancelledId,status:"cancelled"}),
    ]));
    const requestId=randomUUID(),approval={requestId,reason,approvalFingerprint:preview.approvalFingerprint};
    await call(base+"request",{...input,requestId},f.operationsToken);
    await call(base+"approve",approval,f.operationsToken,403);
    await f.owner.query(`CREATE FUNCTION vexel_live.test_fail_fx_clearing() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture clearing failure'; END $$;
      CREATE TRIGGER test_fail_fx_clearing BEFORE INSERT ON vexel_live.journals
        FOR EACH ROW WHEN (NEW.kind='fx_settlement') EXECUTE FUNCTION vexel_live.test_fail_fx_clearing()`);
    await call(base+"approve",approval,f.financeToken,409);
    expect((await f.owner.query("SELECT 1 FROM vexel_live.fx_settlements WHERE id=$1",[requestId])).rowCount).toBe(0);
    await f.owner.query("DROP TRIGGER test_fail_fx_clearing ON vexel_live.journals");
    await Promise.all([call(base+"approve",approval,f.financeToken),call(base+"approve",approval,f.financeToken)]);
    await rate("0.75","0.76");
    const finalPreview=await call(base+"preview",input,f.financeToken);
    expect(finalPreview.realized).toBe("-0.11");
    const compete=[randomUUID(),randomUUID()];
    for (const id of compete) await call(base+"request",{...input,requestId:id},f.operationsToken);
    const results=await Promise.all(compete.map(id=>fetch("http://127.0.0.1:"+f.port+"/v1/live/"+base+"approve",{
      method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+f.financeToken},
      body:JSON.stringify({...approval,requestId:id,approvalFingerprint:finalPreview.approvalFingerprint}),
    }).then(response=>({id,status:response.status}))));
    expect(results.map(row=>row.status).sort()).toEqual([200,409]);
    const settled=results.find(row=>row.status===200)!.id;
    expect((await call(base+"inspect",report,f.financeToken)).rows).toMatchObject([
      {id:exposureId,unsettled:"0",clearing:"0",realized:"-0.02"},
    ]);
    const client=await f.owner.connect();
    try {
      expect(await reconcileLiveAccount(client,f.account)).toMatchObject({reconciled:true,actualBalance:"997.78",exceptions:[]});
      const next=await call("accounts/"+f.account+"/orders",{type:"market",instrument:f.instrument,quote,
        side:"buy",lots:"1",price:"100.02"},login.accessToken);
      expect(next.status).toBe("filled");
      const closedRequest=randomUUID(),closedInput={...input,exposureId:next.executionId};
      await call(base+"request",{...closedInput,requestId:closedRequest},f.operationsToken);
      const closedPreview=await call(base+"preview",closedInput,f.financeToken);
      await f.closeFunctionalPeriod();
      await call(base+"approve",{requestId:closedRequest,reason,approvalFingerprint:closedPreview.approvalFingerprint},f.financeToken,409);
      await client.query("BEGIN");
      await client.query("ALTER TABLE vexel_live.journals DISABLE TRIGGER immutable_history");
      await client.query("UPDATE vexel_live.journals SET amount=1 WHERE event_id=$1 AND kind='fx_settlement'",[settled]);
      expect(await reconcileLiveAccount(client,f.account)).toMatchObject({reconciled:false,exceptions:expect.arrayContaining([
        {kind:"fx_clearing_posting_mismatch",source_id:settled},
      ])});
    } finally {await client.query("ROLLBACK");client.release();}
  } finally {await f.close();}
});

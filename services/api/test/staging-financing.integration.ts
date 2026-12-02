import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { stagingTerminal } from "../src/live/staging-http";
import { browserStaging } from "./staging-browser-fixture";
import { StagingFinancing } from "../src/live/staging-financing";
import { reconcileLiveAccount } from "../src/live/reconcile";

jest.setTimeout(90000);

test("posts one FX-aware financing accrual per eligible position and reconstructs both books",async()=>{
  const fixture=await browserStaging(process.env.DATABASE_URL!,"http://localhost:3102",stagingTerminal,true,
    {currency:"USD",primaryProfit:"EUR",secondaryProfit:"EUR",rolloverDelayMs:40000,maxAgeMs:120000});
  const financingCutoff=fixture.financingCutoff!;
  try {
    const email="staging-financing@example.test",password="stage-only-passphrase";
    let access="";
    async function call(path:string,body?:object){
      const response=await fetch("http://127.0.0.1:"+fixture.port+"/v1/live/"+path,{
        method:body ? "POST" : "GET",headers:{Authorization:"Bearer "+access,
          ...(body ? {"Content-Type":"application/json","Idempotency-Key":randomUUID()} : {})},
        body:body ? JSON.stringify(body) : undefined,
      });
      const result=await response.json();
      expect(response.ok).toBe(true);
      return result;
    }
    await call("auth/register",{email,password});
    await call("auth/verify",{token:fixture.challenge(),password});
    access=(await call("auth/login",{email,password})).accessToken;
    await fixture.fund(email);
    expect((await call("instruments")).instruments).toEqual(expect.arrayContaining([
      expect.objectContaining({id:fixture.instrument,specification:expect.objectContaining({
        financingTerms:expect.objectContaining({currency:"EUR",longRate:"1.25"}),
        nextFinancing:expect.objectContaining({days:3}),
      })}),
    ]));
    expect(await fetch("http://127.0.0.1:"+fixture.port+"/v1/live/operations/staging-financing",
      {headers:{Authorization:"Bearer "+access}}).then(response=>response.status)).toBe(403);
    const account="accounts/"+fixture.account;
    const quote=await fixture.quote("100","100.02");
    const estimate={instrument:fixture.instrument,lots:"0.5",side:"buy",holdingDays:"1"};
    expect(await call(account+"/estimate",estimate)).toMatchObject({financing:{status:"unavailable",reason:"fx_unavailable"}});
    await fixture.fxPair("EUR","USD","1.10","1.11");
    await fixture.fxPair("EUR","GBP","0.85","0.86");
    expect(await call(account+"/estimate",estimate)).toMatchObject({status:"estimated",financing:{status:"estimated",amount:"2.07",
      windows:[expect.objectContaining({days:3,rate:"1.25",fx:expect.objectContaining({sourceAmount:"1.88"})})]}});
    expect(await call(account+"/estimate",{...estimate,lots:"1",side:"sell"})).toMatchObject({financing:{amount:"-6.66"}});
    const order={type:"market",instrument:fixture.instrument,quote,lots:"1"};
    const long=await call(account+"/orders",{...order,side:"buy",price:"100.02"});
    expect(long).toMatchObject({status:"filled"});
    expect(await call(account+"/orders",{...order,side:"sell",price:"100"})).toMatchObject({status:"filled"});
    expect(await call(account+"/close",{...order,lots:"0.5",side:"sell",price:"100",positionId:long.positionId})).toMatchObject({status:"filled"});
    expect(Date.now()).toBeLessThan(financingCutoff.getTime());
    await fixture.owner.query(`CREATE FUNCTION vexel_live.test_interrupt_financing() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.kind='financing' THEN RAISE EXCEPTION 'test-only financing interruption'; END IF; RETURN NEW; END
    $$;
    CREATE TRIGGER test_interrupt_financing BEFORE INSERT ON vexel_live.journals
      FOR EACH ROW EXECUTE FUNCTION vexel_live.test_interrupt_financing()`);
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,financingCutoff.getTime()-Date.now()+200)));
    const worker=new StagingFinancing(fixture.owner);
    await Promise.all([worker.work(),new StagingFinancing(fixture.owner).work()]);
    const interrupted=(await call(account+"/financing")).rows;
    expect(interrupted).toHaveLength(2);
    expect(interrupted.every((row:{posted_at:string|null})=>row.posted_at===null)).toBe(true);
    expect((await call(account+"/valuation")).valuation).toMatchObject({actualBalance:"993.34",financing:"0"});
    await fixture.owner.query("DROP TRIGGER test_interrupt_financing ON vexel_live.journals");
    const recovered=new StagingFinancing(fixture.owner);
    for (const row of interrupted) await Promise.all([recovered.post(row.id,fixture.account),worker.post(row.id,fixture.account)]);
    await worker.work();
    const {rows}=await call(account+"/financing");
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({posted_at:expect.any(String),evidence:expect.objectContaining({quantity:"0.5",days:3,
        fx:expect.objectContaining({amount:"2.07",sourceAmount:"1.88",sourceCurrency:"EUR",currency:"USD"}),
        functional:expect.objectContaining({amount:"1.598",currency:"GBP"})})}),
      expect.objectContaining({posted_at:expect.any(String),evidence:expect.objectContaining({quantity:"-1",days:3,
        fx:expect.objectContaining({amount:"-6.66",sourceAmount:"-6"})})}),
    ]));
    const client=await fixture.owner.connect();
    try {
      // Supply a fresh valuation tick separately from the immutable rollover observations.
      await client.query(`INSERT INTO vexel_live.fx_observations
        (id,entitlement_id,provider,provider_symbol,observation_id,base,quote,bid,ask,source_at,provenance)
        SELECT gen_random_uuid(),entitlement_id,provider,provider_symbol,'valuation-refresh',base,quote,bid,ask,clock_timestamp(),provenance
        FROM vexel_live.fx_observations`);
      expect(await reconcileLiveAccount(client,fixture.account)).toMatchObject({
        financing:"-4.59",expectedBalance:"988.75",actualBalance:"988.75",reconciled:true,exceptions:[],
      });
      const {rows:[counts]}=await client.query(`SELECT
        (SELECT count(*)::int FROM vexel_live.financing_batches) AS batches,
        (SELECT count(*)::int FROM vexel_live.journals WHERE kind='financing') AS journals,
        (SELECT count(*)::int FROM vexel_live.functional_financing_journals) AS functional`);
      expect(counts).toEqual({batches:1,journals:4,functional:2});
      await client.query("BEGIN");
      await client.query("ALTER TABLE vexel_live.financing_accruals DISABLE TRIGGER immutable_history");
      await client.query("UPDATE vexel_live.financing_accruals SET evidence=jsonb_set(evidence,'{days}','1') WHERE id=$1",[rows[0].id]);
      expect(await reconcileLiveAccount(client,fixture.account)).toMatchObject({reconciled:false,exceptions:
        expect.arrayContaining([expect.objectContaining({kind:"financing_evidence_mismatch",source_id:rows[0].id})])});
      await client.query("ROLLBACK");
      const {rows:windows}=await client.query(`SELECT cutoff::text FROM vexel_live.financing_windows(
        '{"timezone":"America/New_York","weekends":"closed","holidays":["2026-03-09"],"windows":[
          {"business_date":"2026-03-06","cutoff":"2026-03-06T17:00:00-05:00","days":1},
          {"business_date":"2026-03-08","cutoff":"2026-03-08T17:00:00-04:00","days":1},
          {"business_date":"2026-03-09","cutoff":"2026-03-09T17:00:00-04:00","days":1},
          {"business_date":"2026-03-10","cutoff":"2026-03-10T17:00:00-04:00","days":1}
        ]}') ORDER BY cutoff`);
      expect(windows).toHaveLength(2);
    } finally {await client.query("ROLLBACK");client.release();}
  } finally {await fixture.close();}
});

import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { stagingTerminal } from "../src/live/staging-http";
import { browserStaging } from "./staging-browser-fixture";
import { reconcileLiveAccount } from "../src/live/reconcile";

jest.setTimeout(90000);

test.each([
  {currency:"USD",primaryProfit:"EUR",secondaryProfit:"JPY",primaryPnl:"53.9",secondaryPnl:"-0.73",fee:"2.22",balance:"1098.19"},
  {currency:"EUR",primaryProfit:"USD",secondaryProfit:"JPY",primaryPnl:"44.14",secondaryPnl:"-0.65",fee:"2",balance:"1079.63"},
])("settles and independently reconciles signed FX in a $currency account",async terms=>{
  const fixture=await browserStaging(process.env.DATABASE_URL!,"http://localhost:3102",stagingTerminal,true,
    {...terms,functionalPosting:true},{currencyExposure:true});
  try {
    const email="staging-fx@example.test",password="stage-only-passphrase",secondary=fixture.secondary!;
    let access="";
    async function call(path:string,body?:object,key=randomUUID(),expectedStatus?:number) {
      const response=await fetch("http://127.0.0.1:"+fixture.port+"/v1/live/"+path,{
        method:body ? "POST" : "GET",headers:{Authorization:"Bearer "+access,
          ...(body ? {"Content-Type":"application/json","Idempotency-Key":key} : {})},
        body:body ? JSON.stringify(body) : undefined,
      });
      const result=await response.json();
      if (expectedStatus) expect(response.status).toBe(expectedStatus);
      else expect({status:response.ok,result:response.ok ? undefined : result}).toEqual({status:true,result:undefined});
      return result;
    }
    await call("auth/register",{email,password});
    await call("auth/verify",{token:fixture.challenge(),password});
    access=(await call("auth/login",{email,password})).accessToken;
    await fixture.fund(email);
    const account="accounts/"+fixture.account;
    const first=await fixture.quote("100","100.02"),second=await secondary.quote("200","200.02");
    const buy={type:"market",instrument:fixture.instrument,quote:first,side:"buy",lots:"1",price:"100.02"};
    const sell={type:"market",instrument:secondary.instrument,quote:second,side:"sell",lots:"1",price:"200"};
    expect(await call(account+"/orders",buy)).toMatchObject({status:"rejected",reason:"fx_conversion_unavailable"});
    await fixture.fxPair("EUR","USD","1.10","1.11");
    await fixture.fxPair("EUR","GBP","0.85","0.86");
    await fixture.fxPair("EUR","JPY","156","157",true);
    expect(await call(account+"/orders",sell)).toMatchObject({status:"rejected",reason:"fx_conversion_unavailable"});
    await fixture.owner.query(`INSERT INTO vexel_live.fx_observations
      (id,entitlement_id,provider,provider_symbol,observation_id,base,quote,bid,ask,source_at,provenance)
      SELECT gen_random_uuid(),entitlement_id,provider,provider_symbol,'recovered-jpy',base,quote,bid,ask,clock_timestamp(),provenance
      FROM vexel_live.fx_observations WHERE provider_symbol='EUR/JPY'`);
    const [opened,short]=await Promise.all([call(account+"/orders",buy),call(account+"/orders",sell)]);
    expect(opened.status).toBe("filled");
    expect(short.status).toBe("filled");
    const closeQuote=await fixture.quote("101","101.02");
    const shortQuote=await secondary.quote("201","201.02");
    const {valuation}=await call(account+"/valuation");
    expect(valuation).toMatchObject({usedMargin:"200",commission:terms.currency==="USD" ? "4.44" : "4",reconciled:true,
      currencyExposure:[
        {currency:"EUR",net:"10002",gross:"30202",long:"20102",short:"10100"},
        {currency:"GBP",net:"0",gross:"200",long:"100",short:"100"},
      ],
      positions:expect.arrayContaining([
        expect.objectContaining({profitCurrency:terms.primaryProfit,originalPnl:"98"}),
        expect.objectContaining({profitCurrency:"JPY",originalPnl:"-102",pnl:terms.secondaryPnl}),
      ])});
    const partial={instrument:fixture.instrument,quote:closeQuote,positionId:opened.positionId,side:"sell",lots:"0.5",price:"101"};
    const key=randomUUID();
    await fixture.owner.query(`CREATE FUNCTION vexel_live.test_interrupt_fx() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.kind='pnl' THEN RAISE EXCEPTION 'test-only accounting interruption'; END IF; RETURN NEW; END
    $$;
    CREATE TRIGGER test_interrupt_fx BEFORE INSERT ON vexel_live.journals
      FOR EACH ROW EXECUTE FUNCTION vexel_live.test_interrupt_fx()`);
    try {
      await call(account+"/close",partial,key,503);
      const {rows:[counts]}=await fixture.owner.query(`SELECT
        (SELECT count(*)::int FROM vexel_live.fills) AS fills,
        (SELECT count(*)::int FROM vexel_live.orders WHERE request_key=$1) AS interrupted`,[key]);
      expect(counts).toEqual({fills:2,interrupted:0});
    } finally {
      await fixture.owner.query("DROP TRIGGER test_interrupt_fx ON vexel_live.journals");
    }
    const partialResult=await call(account+"/close",partial,key);
    expect(partialResult.status).toBe("filled");
    expect(await call(account+"/close",partial,key)).toEqual(partialResult);
    expect(await call(account+"/close",partial)).toMatchObject({status:"filled"});
    expect(await call(account+"/close",{instrument:secondary.instrument,quote:shortQuote,positionId:short.positionId,
      side:"buy",lots:"1",price:"201.02"})).toMatchObject({status:"filled"});
    const history=(await call(account+"/history")).rows;
    expect(history).toEqual(expect.arrayContaining([
      expect.objectContaining({fx_evidence:expect.objectContaining({pnl:expect.objectContaining({sourceAmount:"49",amount:terms.primaryPnl,
        legs:[expect.objectContaining({side:terms.currency==="USD" ? "bid" : "ask"})]}),commission:expect.anything(),
        functionalPnl:expect.objectContaining({currency:"GBP",amount:terms.currency==="USD" ? "41.65" : "37.523"})})}),
      expect.objectContaining({fx_evidence:expect.objectContaining({pnl:expect.objectContaining({sourceAmount:"-102",amount:terms.secondaryPnl,
        path:terms.currency==="USD" ? ["JPY","EUR","USD"] : ["JPY","EUR"]}),
        commission:expect.objectContaining({amount:"-"+terms.fee})})}),
    ]));
    const client=await fixture.owner.connect();
    try {
      const {rows:[scales]}=await client.query(`SELECT
        vexel_live.convert_fx(specification_id,1.5,'JPY','JPY',0,statement_timestamp())->>'amount' AS zero_digits,
        vexel_live.convert_fx(specification_id,-1.2345,'USD','USD',3,statement_timestamp())->>'amount' AS three_digits,
        vexel_live.original_commission('{"commission":{"method":"fixed","amount":"1.25"}}',3,100)::text AS fixed,
        trim_scale(vexel_live.original_commission(
          '{"quoteCurrency":"USD","contractSize":"100","commission":{"method":"percent_notional","amount":"0.01","currency":"USD"}}',
          2,100))::text AS percentage
        FROM vexel_live.fills WHERE id=$1`,[partialResult.executionId]);
      expect(scales).toEqual({zero_digits:"2",three_digits:"-1.235",fixed:"1.25",percentage:"2"});
      await client.query(`INSERT INTO vexel_live.fx_observations
        (id,entitlement_id,provider,provider_symbol,observation_id,base,quote,bid,ask,source_at,provenance)
        SELECT gen_random_uuid(),entitlement_id,provider,provider_symbol,'updated-eur-usd',base,quote,1.20,1.21,clock_timestamp(),provenance
        FROM vexel_live.fx_observations WHERE provider_symbol='EUR/USD'`);
      const report=await reconcileLiveAccount(client,fixture.account,undefined,true);
      expect(report).toMatchObject({
        reconciled:true,exceptions:[],usedMargin:"0",expectedBalance:terms.balance,actualBalance:terms.balance,
      });
      if (terms.currency==="USD") expect(report.fxResiduals).toMatchObject({truncated:false,totals:expect.arrayContaining([
        {scope:"account",currency:"USD",numerator:"11",denominator:"2600"},
      ])});
      const inspection={accountId:fixture.account,reason:"Verify fixture journal scopes"};
      expect(await call("operations/staging-accounting/inspect",inspection,randomUUID(),403)).toEqual({status:"forbidden"});
      const customerAccess=access;
      access=fixture.financeToken;
      expect(await call("operations/staging-accounting/inspect",inspection)).toMatchObject({reconciled:true,
        periods:[expect.objectContaining({entity:"staging-fixture",closed_at:null})]});
      access=customerAccess;
      expect((await client.query(`SELECT 1 FROM vexel_live.audit_outbox
        WHERE kind='staging.accounting.inspected.v1' AND evidence @> $1::jsonb`,[inspection])).rowCount).toBe(1);
      const {rows:postings}=await client.query(`SELECT kind,debit,credit,amount::text,currency FROM vexel_live.journals
        WHERE event_id=$1 AND kind LIKE 'functional_%' ORDER BY kind`,[partialResult.executionId]);
      expect(postings).toEqual([
        {kind:"functional_commission",debit:"broker_control",credit:"commission",amount:"0.86",currency:"GBP"},
        {kind:"functional_pnl",debit:"dealing",credit:"broker_control",
          amount:terms.currency==="USD" ? "41.65" : "37.523",currency:"GBP"},
      ]);
      await fixture.closeFunctionalPeriod();
      const blockedKey=randomUUID(),blockedQuote=await fixture.quote("101","101.02");
      expect(await call(account+"/orders",{...buy,quote:blockedQuote,price:"101.02"},blockedKey,503)).toMatchObject({status:"unavailable"});
      expect((await client.query("SELECT 1 FROM vexel_live.orders WHERE request_key=$1",[blockedKey])).rowCount).toBe(0);
      expect(await reconcileLiveAccount(client,fixture.account)).toMatchObject({reconciled:true,actualBalance:terms.balance});
      await client.query("BEGIN");
      await client.query("ALTER TABLE vexel_live.journals DISABLE TRIGGER immutable_history");
      await client.query("UPDATE vexel_live.journals SET amount=1 WHERE kind='functional_pnl' AND event_id=$1",[partialResult.executionId]);
      expect(await reconcileLiveAccount(client,fixture.account)).toMatchObject({reconciled:false,
        exceptions:expect.arrayContaining([expect.objectContaining({kind:"functional_trade_posting_mismatch",source_id:partialResult.executionId})])});
      await client.query("ALTER TABLE vexel_live.fills DISABLE TRIGGER immutable_history");
      await client.query("UPDATE vexel_live.fills SET fx_evidence=jsonb_set(fx_evidence,'{pnl,amount}','\"0\"') WHERE id=$1",
        [partialResult.executionId]);
      expect(await reconcileLiveAccount(client,fixture.account)).toMatchObject({reconciled:false,
        exceptions:expect.arrayContaining([expect.objectContaining({kind:"fx_evidence_mismatch",source_id:partialResult.executionId})])});
    } finally {await client.query("ROLLBACK");client.release();}
  } finally {await fixture.close();}
});

import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { LiveExecution, type LiveOrder } from "../src/live/execution";
import { reconcileLiveAccount, recordLiveReconciliation } from "../src/live/reconcile";
import { migrate } from "../src/migration-runner";

jest.setTimeout(60000);

test("commits and independently reconciles a test-only trade on the isolated live schema",async()=>{
  const admin=new Pool({connectionString:process.env.DATABASE_URL});
  const database="live_test_"+randomUUID().replaceAll("-","");
  const backup=database.replace("live_test_","backup_");
  const url=new URL(process.env.DATABASE_URL!);
  url.pathname="/"+database;
  const pool=new Pool({connectionString:url.toString()});
  let created=false;
  let copied=false;
  let closedPool=false;
  try {
    await admin.query(`CREATE DATABASE ${database}`);
    created=true;
    await migrate(pool,"live",database);
    const [customer,compliance,author,reviewer,activator,account,instrument,chart]=Array.from({length:8},randomUUID);
    const roles=["customer","compliance_reviewer","policy_author","policy_reviewer","policy_activator"];
    for (const [index,id] of [customer,compliance,author,reviewer,activator].entries()) {
      await pool.query("INSERT INTO vexel_live.identities(id,issuer,subject,role) VALUES($1,'test-fixture',$2,$3)",[id,id,roles[index]]);
    }
    await pool.query("INSERT INTO vexel_live.accounts(id,customer_id,legal_entity,currency) VALUES($1,$2,'fixture-entity','USD')",[account,customer]);
    const eligibility=(decision:string)=>pool.query(`INSERT INTO vexel_live.account_eligibility(id,account_id,reviewer_id,decision,evidence_reference,valid_until)
      VALUES($1,$2,$3,$4,'test-only eligibility',CASE WHEN $4='approved' THEN now()+interval '1 hour' END)`,
    [randomUUID(),account,compliance,decision]);
    await eligibility("approved");
    await pool.query("INSERT INTO vexel_live.instruments VALUES($1,'FIXTURE','forex')",[instrument]);
    const authenticate=async(credential:string)=>credential==="test-only-secret" ? {customerId:customer,correlationId:randomUUID()} : undefined;
    const engine=new LiveExecution(pool,authenticate);
    const band={provider:"test-fixture",feed:"deterministic",providerSymbol:"FIXTURE",
      sessionFrom:new Date(Date.now()-60000).toISOString(),sessionTo:new Date(Date.now()+3600000).toISOString()};
    const approve=async(kind:string,terms:object)=>{
      const id=randomUUID();
      await pool.query(`INSERT INTO vexel_live.trading_versions(id,instrument_id,kind,terms,effective_window,proposed_by)
        VALUES($1,$2,$3,$4,tstzrange(now()-interval '1 minute',now()+interval '1 hour','[)'),$5)`,
      [id,instrument,kind,{environment:"live",...terms},author]);
      await pool.query("INSERT INTO vexel_live.trading_version_reviews(version_id,reviewer,evidence_reference) VALUES($1,$2,'test-only review')",[id,reviewer]);
      await pool.query("INSERT INTO vexel_live.trading_version_activations(version_id,activated_by) VALUES($1,$2)",[id,activator]);
      return id;
    };
    const seedOrder:LiveOrder={account,instrument,quote:randomUUID(),side:"buy",price:"100.02",lots:"1",requestKey:randomUUID()};
    await expect(engine.submit("test-only-secret",seedOrder)).resolves.toMatchObject({reason:"live_release_blocked"});
    await expect(approve("test_entitlement",{...band,purpose:"execution_fixture"})).rejects.toThrow("isolated fixtures");
    await pool.query("CREATE SCHEMA vexel_fixture_capability");
    const entitlement=await approve("test_entitlement",{...band,purpose:"execution_fixture"});
    const spec=await approve("specification",{...band,method:"linear",contractSize:"100",minLots:"0.1",maxLots:"5",lotStep:"0.1",
      commissionPerLot:"2",financing:"none",profitCurrency:"USD",
      pricing:{tick:"0.01",spreadTicks:2,maxSpreadTicks:5,maxAgeMs:60000,futureSkewMs:0,maxMoveBps:500,recoveryTicks:2}});
    await approve("execution",{model:"instant",exactPrice:true,rounding:"half_away_from_zero",requote:true,requoteMs:20000});
    await approve("risk",{marginPerLot:"900",maxAccountLots:"5",maxGrossLots:"5"});
    await pool.query(`INSERT INTO vexel_live.charts(id,entity,currency,precision,active_window,approved_by,evidence_reference)
      VALUES($1,'fixture-entity','USD',2,tstzrange(now()-interval '1 minute',now()+interval '1 hour','[)'),$2,'test chart')`,[chart,reviewer]);
    await pool.query(`INSERT INTO vexel_live.chart_accounts(chart_id,purpose,code,book)
      SELECT $1,purpose,purpose,book FROM (VALUES ('customer_liability','customer'),('cash_control','customer'),
        ('dealing','broker'),('commission','broker'),('broker_control','broker')) c(purpose,book)`,[chart]);
    await pool.query("INSERT INTO vexel_live.account_books VALUES($1,$2,'fixture-entity','USD')",[account,chart]);
    const seed=randomUUID();
    await pool.query("INSERT INTO vexel_live.test_opening_evidence VALUES($1,$2,1000)",[seed,account]);
    await pool.query(`INSERT INTO vexel_live.journals(account_id,chart_id,entity,currency,event_id,kind,book,debit,credit,amount)
      VALUES($1,$2,'fixture-entity','USD',$3,'test_seed','customer','cash_control','customer_liability',1000)`,[account,chart,seed]);
    let sequence=0;
    const quote=async(bid:string,ask:string,expired=false)=>{
      const id=randomUUID();
      await pool.query(`INSERT INTO vexel_live.quotes(id,instrument_id,entitlement_id,spread_version_id,
        origin,provider,feed,provider_symbol,observation_id,source_at,valid_until,sequence,reference_bid,reference_ask,bid,ask,evidence)
        VALUES($1,$2,$3,$4,'test_fixture','test-fixture','deterministic','FIXTURE',$1::uuid::text,
          CASE WHEN $8 THEN now()-interval '1 minute' ELSE now() END,CASE WHEN $8 THEN now()-interval '1 second' ELSE now()+interval '30 seconds' END,
          $5,$6,$7,$6,$7,'{"fixture":true}')`,[id,instrument,entitlement,spec,++sequence,bid,ask,expired]);
      return id;
    };
    const submit=(request:LiveOrder)=>engine.submit("test-only-secret",request) as Promise<{
      status:string;positionId:string;offer:{id:string;quoteId:string;price:string};
    }>;
    const old=await quote("100","100.02",true);
    await expect(submit({...seedOrder,quote:old})).resolves.toMatchObject({reason:"quote_unavailable"});
    const opening={...seedOrder,quote:await quote("100","100.02"),requestKey:randomUUID()};
    await expect(submit({...opening,lots:"0.15",requestKey:randomUUID()})).resolves.toMatchObject({reason:"risk_rejected"});
    const competing={...opening,requestKey:randomUUID()};
    const [first,duplicate,second]=await Promise.all([submit(opening),submit(opening),submit(competing)]);
    expect(duplicate).toEqual(first);
    expect([first.status,second.status].sort()).toEqual(["filled","rejected"]);
    const open=first.status==="filled" ? first : second;
    await expect(submit({...opening,lots:"2",requestKey:randomUUID()})).resolves.toMatchObject({reason:"risk_rejected"});
    const closeQuote=await quote("101","101.02");
    const requested={...opening,positionId:open.positionId,side:"sell" as const,price:"100",lots:"0.4",requestKey:randomUUID()};
    const declined=await submit(requested);
    expect(declined).toMatchObject({status:"requote",offer:{quoteId:closeQuote,price:"101"}});
    await expect(engine.rejectRequote("test-only-secret",declined.offer.id)).resolves.toEqual({status:"rejected"});
    await expect(submit({...requested,quote:closeQuote,price:"101",acceptedOfferId:declined.offer.id,requestKey:randomUUID()}))
      .resolves.toMatchObject({reason:"requote_unavailable"});
    const proposed=await submit({...requested,requestKey:randomUUID()});
    expect(proposed).toMatchObject({status:"requote"});
    const partial={...requested,quote:closeQuote,price:"101",acceptedOfferId:proposed.offer.id,requestKey:randomUUID()};
    await expect(submit(partial)).resolves.toMatchObject({status:"filled",positionId:open.positionId});
    await expect(submit({...partial,requestKey:randomUUID()})).resolves.toMatchObject({reason:"requote_unavailable"});
    const markClient=await pool.connect();
    try {
      expect(await reconcileLiveAccount(markClient,account)).toMatchObject({expectedBalance:"1036.4",usedMargin:"540",
        unrealizedPnl:"58.8",equity:"1095.2",freeMargin:"555.2",reconciled:true});
    } finally { markClient.release(); }
    const close={...partial,acceptedOfferId:undefined,quote:await quote("102","102.02"),lots:"0.6",price:"102",requestKey:randomUUID()};
    await pool.query(`CREATE FUNCTION vexel_fixture_capability.interrupt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture interruption before commit'; END; $$;
      CREATE TRIGGER fixture_crash BEFORE INSERT ON vexel_live.audit_outbox
      FOR EACH ROW EXECUTE FUNCTION vexel_fixture_capability.interrupt()`);
    await expect(submit(close)).rejects.toThrow("fixture interruption");
    expect((await pool.query("SELECT remaining::text FROM vexel_live.positions WHERE position_id=$1",[open.positionId])).rows[0].remaining).toBe("0.6");
    await pool.query("DROP TRIGGER fixture_crash ON vexel_live.audit_outbox");
    // Reconnect through a separate pool to prove retry does not depend on process state.
    const restarted=new Pool({connectionString:url.toString()});
    try {
      const afterRestart=new LiveExecution(restarted,authenticate);
      const closed=await afterRestart.submit("test-only-secret",close);
      expect(closed).toMatchObject({status:"filled",positionId:open.positionId});
      await expect(afterRestart.submit("test-only-secret",close)).resolves.toEqual(closed);
    } finally { await restarted.end(); }
    const client=await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      expect(await reconcileLiveAccount(client,account)).toMatchObject({expectedBalance:"1154",actualBalance:"1154",
        realizedPnl:"158",commission:"4",usedMargin:"0",reconciled:true,exceptions:[]});
      await client.query("COMMIT");
    } finally { client.release(); }
    await pool.query("INSERT INTO vexel_live.trading_version_retirements(version_id,retired_by,reason) VALUES($1,$2,'fixture revocation')",
      [entitlement,activator]);
    await expect(submit({...opening,requestKey:randomUUID()})).resolves.toMatchObject({reason:"instrument_authority_unavailable"});
    await pool.query(`INSERT INTO vexel_live.account_eligibility(id,account_id,reviewer_id,decision,evidence_reference,valid_until)
      VALUES($1,$2,$3,'approved','test-only short approval',clock_timestamp()+interval '1 second')`,[randomUUID(),account,compliance]);
    await pool.query("SELECT pg_sleep(1.1)");
    await expect(submit({...opening,requestKey:randomUUID()})).resolves.toMatchObject({reason:"account_unavailable"});
    await eligibility("suspended");
    await expect(submit({...opening,requestKey:randomUUID()})).resolves.toMatchObject({reason:"account_unavailable"});
    const {rows:[counts]}=await pool.query(`SELECT
      (SELECT count(*)::int FROM vexel_live.fills) AS fills,(SELECT count(*)::int FROM vexel_live.allocations) AS allocations,
      (SELECT count(*)::int FROM vexel_live.audit_outbox) AS outbox,(SELECT count(*)::int FROM vexel_live.journals) AS journals`);
    expect(counts).toEqual({fills:3,allocations:3,outbox:3,journals:11});
    const control=await pool.connect();
    try {
      await control.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await control.query(`INSERT INTO vexel_live.journals(account_id,chart_id,entity,currency,event_id,kind,book,debit,credit,amount,reverses)
        SELECT account_id,chart_id,entity,currency,$2,'reversal',book,credit,debit,amount,id
        FROM vexel_live.journals WHERE event_id=$1 AND kind='test_seed'`,[seed,randomUUID()]);
      expect(await recordLiveReconciliation(control,account,reviewer)).toMatchObject({reconciled:false});
      expect((await control.query("SELECT reason FROM vexel_live.reconciliation_open_exceptions")).rows)
        .toEqual(expect.arrayContaining([{reason:"posting_mismatch"},{reason:"balance_mismatch"}]));
      await control.query("COMMIT");
    } finally { control.release(); }

    const totals=`SELECT (SELECT count(*)::int FROM vexel_live.fills) AS fills,
      (SELECT count(*)::int FROM vexel_live.journals) AS journals,
      (SELECT count(*)::int FROM vexel_live.audit_outbox) AS audit,
      (SELECT count(*)::int FROM vexel_live.reconciliation_open_exceptions) AS exceptions,
      (SELECT database_id FROM vexel_live.environment) AS identity`;
    const beforeRestore=(await pool.query(totals)).rows;
    await pool.end();
    closedPool=true;
    await admin.query(`CREATE DATABASE ${backup} TEMPLATE ${database}`);
    copied=true;
    await admin.query(`DROP DATABASE ${database}`);
    created=false;
    await admin.query(`CREATE DATABASE ${database} TEMPLATE ${backup}`);
    created=true;
    const restored=new Pool({connectionString:url.toString()});
    try {
      await migrate(restored,"live",database);
      expect((await restored.query(totals)).rows).toEqual(beforeRestore);
      await expect(new LiveExecution(restored,authenticate).submit("test-only-secret",close))
        .resolves.toMatchObject({status:"filled",positionId:open.positionId,environment:"live_test"});
      expect((await restored.query(totals)).rows).toEqual(beforeRestore);
    } finally { await restored.end(); }
  } finally {
    if (!closedPool) await pool.end();
    try {
      if (created) await admin.query(`DROP DATABASE ${database}`);
      if (copied) await admin.query(`DROP DATABASE ${backup}`);
    }
    finally { await admin.end(); }
  }
});

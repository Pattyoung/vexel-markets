import { randomBytes,randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { WebSocket } from "ws";
import { migrate } from "../src/migration-runner";
import { CustomerAuth } from "../src/live/customer-auth";
import type { stagingTerminal as StagingTerminal } from "../src/live/staging-http";

export {WebSocket};
export async function browserStaging(connectionString:string,origin:string|string[],source?:typeof StagingTerminal, portfolio=false,
  fx?:{currency:string;primaryProfit:string;secondaryProfit:string;financingCutoff?:Date;rolloverDelayMs?:number;browserRollover?:boolean;
    functionalPosting?:boolean;exposures?:boolean;maxAgeMs?:number},
  riskOptions?:{reserve?:boolean;portfolioLiquidation?:boolean;currencyExposure?:boolean;tickContract?:boolean;closedPrimary?:boolean;
    tiered?:boolean;accountPortfolio?:boolean;accountLeverage?:number;maxProductLeverage?:number;tickSecondary?:boolean}){
  const load=createRequire(__filename);
  load("reflect-metadata");
  const stagingTerminal=source ?? (load("../dist/live/staging-http") as {stagingTerminal:typeof StagingTerminal}).stagingTerminal;
  const admin=new Pool({connectionString});
  const suffix=randomUUID().replaceAll("-","");
  const database="live_test_"+suffix, role="stage_runtime_"+suffix;
  const password=randomBytes(24).toString("hex");
  const uri=new URL(connectionString);
  uri.pathname="/"+database;
  const owner=new Pool({connectionString:uri.toString()});
  uri.username=role;uri.password=password;
  const runtime=new Pool({connectionString:uri.toString(),max:8});
  let databaseCreated=false,roleCreated=false,app:Awaited<ReturnType<typeof stagingTerminal>>|undefined;
  async function close(){
    await app?.close();await runtime.end();await owner.end();
    try {
      if (databaseCreated) await admin.query(`DROP DATABASE ${database}`);
      if (roleCreated) await admin.query(`DROP ROLE ${role}`);
    } finally {await admin.end();}
  }
  try {
    await admin.query(`CREATE DATABASE ${database}`);databaseCreated=true;
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);roleCreated=true;
    await migrate(owner,"live",database);
    await owner.query(`CREATE SCHEMA vexel_fixture_capability;
      REVOKE CONNECT,TEMPORARY ON DATABASE ${database} FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${database} TO ${role};
      GRANT USAGE ON SCHEMA vexel_live TO ${role};
      GRANT SELECT ON ALL TABLES IN SCHEMA vexel_live TO ${role};
      GRANT INSERT ON vexel_live.identities,vexel_live.credentials,vexel_live.sessions,vexel_live.refresh_history,
        vexel_live.identity_challenges,vexel_live.identity_throttle,vexel_live.security_events,vexel_live.orders,
        vexel_live.fills,vexel_live.allocations,vexel_live.journals,vexel_live.audit_outbox,vexel_live.terminal_events,
        vexel_live.requote_offers,vexel_live.requote_resolutions,vexel_live.staging_instructions,
        vexel_live.staging_instruction_history,vexel_live.staging_instruction_requests,vexel_live.staging_risk_events,
        vexel_live.financing_batches,vexel_live.financing_accruals,vexel_live.financing_postings,
        vexel_live.financing_failures,vexel_live.functional_financing_journals,
        vexel_live.fx_exposures,vexel_live.fx_settlement_requests,vexel_live.fx_settlements,vexel_live.fx_settlement_dispositions TO ${role};
      GRANT INSERT ON vexel_live.trading_versions,vexel_live.trading_version_reviews,vexel_live.trading_version_activations,
        vexel_live.trading_version_retirements,vexel_live.staging_policy_finance_reviews,vexel_live.staging_policy_declines TO ${role};
      GRANT UPDATE ON vexel_live.credentials,vexel_live.sessions,vexel_live.identity_challenges,vexel_live.identity_throttle,
        vexel_live.accounts,vexel_live.instruments,vexel_live.requote_offers,vexel_live.staging_instructions TO ${role};
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA vexel_live TO ${role}`);
    await owner.query(`GRANT INSERT ON vexel_live.accounts,vexel_live.account_books,vexel_live.account_eligibility,
      vexel_live.staging_account_configurations,vexel_live.staging_account_closures,vexel_live.staging_customer_jurisdictions,
      vexel_live.staging_product_controls,vexel_live.staging_leverage_requests,vexel_live.staging_leverage_decisions TO ${role}`);
    const id=(await owner.query("SELECT database_id FROM vexel_live.environment")).rows[0].database_id;
    let token="";
    const financeSubject=randomUUID(),financeToken="test.finance."+randomUUID();
    const operationsSubject=randomUUID(),operationsToken="test.operations."+randomUUID();
    const [authorToken,reviewerToken,activatorToken]=["author","reviewer","activator"].map(role=>"test."+role+"."+randomUUID());
    const staff=new Map([[financeToken,financeSubject],[operationsToken,operationsSubject]]);
    const auth=new CustomerAuth(runtime,async(_email,_purpose,code)=>{token=code;},async credential=>{
      const subject=staff.get(credential);
      return subject ? {issuer:"staging-test-staff",subject,staffOnly:true} : undefined;
    },randomBytes(32));
    await owner.query("INSERT INTO vexel_live.identities(id,issuer,subject,role) VALUES($1,'staging-test-staff',$1::uuid::text,'finance')",
      [financeSubject]);
    await owner.query("INSERT INTO vexel_live.identities(id,issuer,subject,role) VALUES($1,'staging-test-staff',$1::uuid::text,'operations')",
      [operationsSubject]);
    app=await stagingTerminal(runtime,auth,{database,id},typeof origin==="string" ? [origin] : origin);
    app.server.listen(0,"127.0.0.1");await once(app.server,"listening");
    const port=(app.server.address() as {port:number}).port;
    const [compliance,author,reviewer,activator,account,instrument,chart,alternate]=Array.from({length:8},randomUUID);
    staff.set(authorToken,author);staff.set(reviewerToken,reviewer);staff.set(activatorToken,activator);
    const complianceToken="test.compliance."+randomUUID();
    staff.set(complianceToken,compliance);
    for (const [index,actor] of [compliance,author,reviewer,activator].entries()) {
      await owner.query("INSERT INTO vexel_live.identities(id,issuer,subject,role) VALUES($1,'staging-test-staff',$2,$3)",
        [actor,actor,["compliance_reviewer","policy_author","policy_reviewer","policy_activator"][index]]);
    }
    const currency=fx?.currency ?? "USD";
    // Timed rollover fixtures start their clock after PostgreSQL provisioning and migration.
    const delay=fx?.rolloverDelayMs ?? (fx?.browserRollover ? 40000 : undefined);
    const financingCutoff=delay===undefined ? fx?.financingCutoff : new Date(Date.now()+delay);
    const futureFinancingCutoff=fx?.browserRollover && financingCutoff
      ? new Date(financingCutoff.getTime()+86400000) : undefined;
    async function approve(id:string,kind:string,terms:object){
        const version=randomUUID();
        await owner.query(`INSERT INTO vexel_live.trading_versions(id,instrument_id,kind,terms,effective_window,proposed_by)
          VALUES($1,$2,$3,$4,tstzrange(now()-interval '1 minute',now()+interval '1 hour','[)'),$5)`,
        [version,id,kind,{environment:"live",...terms},author]);
        await owner.query("INSERT INTO vexel_live.trading_version_reviews(version_id,reviewer,evidence_reference) VALUES($1,$2,'staging only')",[version,reviewer]);
        await owner.query("INSERT INTO vexel_live.trading_version_activations(version_id,activated_by) VALUES($1,$2)",[version,activator]);
        return version;
      }
    async function registerInstrument(id:string,symbol:string,assetClass:string,profitCurrency=currency){
      await owner.query("INSERT INTO vexel_live.instruments VALUES($1,$2,$3)",[id,symbol,assetClass]);
      const band={provider:"staging-fixture",feed:"test-only",providerSymbol:symbol,
        sessionFrom:new Date(Date.now()-60000).toISOString(),sessionTo:new Date(Date.now()+3600000).toISOString()};
      const entitlement=await approve(id,"test_entitlement",{...band,purpose:"execution_fixture"});
      const spec=await approve(id,"specification",{...band,method:"linear",contractSize:"100",minLots:"0.1",maxLots:"5",lotStep:"0.1",
        ...(riskOptions?.accountPortfolio ? {quoteCurrency:"USD",portfolioNotionalMultiplier:"1"} : {}),
        ...(riskOptions?.maxProductLeverage ? {quoteCurrency:currency,orderTypes:["market","limit","stop","stop_limit","protection"]} : {}),
        ...(riskOptions?.tickContract || (riskOptions?.tickSecondary && assetClass==="metals") ?
          {method:"tick_value_v1",contractSize:"10",priceMultiplier:"25",tickValue:"0.25",
          ...(riskOptions?.tickSecondary ? {productMarginBasis:"quote_tick_notional_v1"} : {}),
          minimumStopDistance:"0.10",orderTypes:["market","limit","stop","protection"],
          marketWindows:riskOptions.closedPrimary ? [] : [{opens:band.sessionFrom,closes:band.sessionTo}]} : {}),
        commissionPerLot:"2",financing:financingCutoff && assetClass==="forex" ? {
          method:"cash_per_lot",currency:"EUR",longRate:"1.25",shortRate:"-2",precision:2,rounding:"half_away_from_zero",
          timezone:"UTC",weekends:"calendar",holidays:[],
          windows:[financingCutoff,futureFinancingCutoff].filter((cutoff):cutoff is Date=>Boolean(cutoff))
            .map(cutoff=>({business_date:cutoff.toISOString().slice(0,10),cutoff:cutoff.toISOString(),days:3})),
        } : "none",profitCurrency,
        ...(fx ? {baseCurrency:"GBP",quoteCurrency:"EUR",commission:{method:"per_lot",amount:"2",currency:"EUR"},
          ...(riskOptions?.currencyExposure ? {exposureModel:"base_quote_v1"} : {}),
          fx:{selection:"direct_then_ordered_bridge",side:"signed_liquidation",providers:["staging-fixture"],bridges:["EUR"],maxAgeMs:fx.maxAgeMs ?? 30000,
            functionalCurrency:"GBP",functionalPrecision:3,functionalPosting:fx.functionalPosting===true,
            ...(fx.exposures ? {exposure:"deferred_commission_test_receivable_v1"} : {})}} : {}),
        pricing:{tick:"0.01",spreadTicks:2,maxSpreadTicks:5,maxAgeMs:180000,futureSkewMs:0,maxMoveBps:500,recoveryTicks:2}});
      await approve(id,"execution",{model:"instant",exactPrice:true,rounding:"half_away_from_zero",requote:true,requoteMs:45000,
        automation:"executable_side_v1",automationMaxAdverse:"0.1",protectionGap:"current_only"});
      await approve(id,"risk",{marginPerLot:"100",maxAccountLots:"5",maxGrossLots:"5",
        ...(riskOptions?.accountLeverage ? {accountLeverage:riskOptions.accountLeverage} : {}),
        ...(riskOptions?.maxProductLeverage ? {maxProductLeverage:riskOptions.maxProductLeverage} : {}),
        automation:"liquidation_v1",unavailableValuation:"hold",marginCallPercent:"1000",stopOutPercent:"800",
        stagingLiquidation:portfolio && !riskOptions?.portfolioLiquidation ? "disabled" : "enabled",
        ...(riskOptions?.reserve ? {pendingMargin:"reserve_fixed_v1"} : {}),
        ...(riskOptions?.tiered ? {marginCallPercent:"60",stopOutPercent:"30",margin:{mode:"tiered_lots_v1",scope:"position",currency:"EUR",
          bands:[{upTo:"1",initial:"100",maintenance:"60"},{upTo:null,initial:"160",maintenance:"90"}]}} : {}),
        ...(riskOptions?.portfolioLiquidation ? {portfolioLiquidation:"fixture-shared",marginCallPercent:"250",stopOutPercent:"200"} : {}),
        ...(portfolio ? {portfolio:fx ? "fx_v1" : "same_currency_v1",lotLimitScope:"instrument"} : {}),negativeEquity:"hold",liquidationPriority:"highest_margin",liquidationLots:"full"});
      let sequence=0;
      async function quote(bid:string,ask:string,expired=false){
        const quoteId=randomUUID();
        await owner.query(`INSERT INTO vexel_live.quotes(id,instrument_id,entitlement_id,spread_version_id,
          origin,provider,feed,provider_symbol,observation_id,source_at,valid_until,sequence,reference_bid,reference_ask,bid,ask,evidence)
          VALUES($1,$2,$3,$4,'test_fixture','staging-fixture','test-only',$9,$1::uuid::text,
          now()-CASE WHEN $8 THEN interval '2 seconds' ELSE interval '0 seconds' END,
          CASE WHEN $8 THEN now()-interval '1 second' ELSE now()+interval '2 minutes' END,$5,$6,$7,$6,$7,'{"fixture":true}')`,
        [quoteId,id,entitlement,spec,++sequence,bid,ask,expired,symbol]);
        return quoteId;
      }
      return quote;
    }
    const quote=await registerInstrument(instrument,"STAGE-CFD","forex",fx?.primaryProfit);
    const secondaryId=portfolio ? randomUUID() : undefined;
    const secondary=secondaryId ? {instrument:secondaryId,quote:await registerInstrument(secondaryId,"STAGE-METAL","metals",fx?.secondaryProfit)} : undefined;
    await owner.query(`INSERT INTO vexel_live.charts(id,entity,currency,precision,active_window,approved_by,evidence_reference)
      VALUES($1,'staging-fixture',$3,2,tstzrange(now()-interval '1 minute',now()+interval '1 hour','[)'),$2,'staging only')`,[chart,reviewer,currency]);
    await owner.query(`INSERT INTO vexel_live.chart_accounts(chart_id,purpose,code,book)
      SELECT $1,purpose,purpose,book FROM (VALUES ('customer_liability','customer'),('cash_control','customer'),
        ('dealing','broker'),('commission','broker'),('broker_control','broker')) c(purpose,book)`,[chart]);
    if (financingCutoff || fx?.functionalPosting) {
      const functional=randomUUID();
      await owner.query(`INSERT INTO vexel_live.charts(id,entity,currency,precision,active_window,approved_by,evidence_reference)
        VALUES($1,'staging-fixture','GBP',3,tstzrange(now()-interval '1 minute',now()+interval '1 hour','[)'),$2,'staging only')`,[functional,reviewer]);
      await owner.query(`INSERT INTO vexel_live.chart_accounts(chart_id,purpose,code,book)
        SELECT chart_id,purpose,purpose,'broker' FROM unnest($1::uuid[]) chart_id
        CROSS JOIN unnest(ARRAY['financing_income','financing_expense']) purpose
        UNION ALL SELECT $2,purpose,purpose,'broker'
          FROM unnest(ARRAY['broker_control','dealing','commission','fx_clearing','fx_gain','fx_loss']) purpose`,[[chart,functional],functional]);
    }
    if (fx?.functionalPosting) await owner.query(`INSERT INTO vexel_live.functional_accounting_periods
      (entity,effective_window,authorized_by,reason) VALUES('staging-fixture',tstzrange(now()-interval '1 minute',
        now()+interval '1 hour','[)'),$1,'fixture accounting period')`,[reviewer]);
    return {port,account,alternate,instrument,secondary,owner,close,financeToken,operationsToken,authorToken,reviewerToken,activatorToken,complianceToken,
      financingCutoff,futureFinancingCutoff,challenge:()=>token,
      async fund(email:string,ids={account,alternate}){
        const {account,alternate}=ids;
        const {rows:[customer]}=await owner.query("SELECT identity_id FROM vexel_live.credentials WHERE email=$1 AND verified",[email]);
        await owner.query("INSERT INTO vexel_live.accounts(id,customer_id,legal_entity,currency) VALUES($1,$3,'staging-fixture',$4),($2,$3,'staging-fixture',$4)",
          [account,alternate,customer.identity_id,currency]);
        await owner.query(`INSERT INTO vexel_live.account_eligibility(id,account_id,reviewer_id,decision,evidence_reference,valid_until)
          VALUES($1,$2,$3,'approved','test-only eligibility',now()+interval '1 hour')`,[randomUUID(),account,compliance]);
        await owner.query("INSERT INTO vexel_live.account_books VALUES($1,$2,'staging-fixture',$3)",[account,chart,currency]);
        const seed=randomUUID();
        await owner.query("INSERT INTO vexel_live.test_opening_evidence VALUES($1,$2,1000)",[seed,account]);
        await owner.query(`INSERT INTO vexel_live.journals(account_id,chart_id,entity,currency,event_id,kind,book,debit,credit,amount)
          VALUES($1,$2,'staging-fixture',$4,$3,'test_seed','customer','cash_control','customer_liability',1000)`,[account,chart,seed,currency]);
      },
      quote,
      async closeFunctionalPeriod(){
        await owner.query(`INSERT INTO vexel_live.functional_accounting_closures(period_id,closed_by,reason)
          SELECT id,$1,'fixture period close' FROM vexel_live.functional_accounting_periods`,[activator]);
      },
      async fxPair(base:string,quoteCurrency:string,bid:string,ask:string,expired=false){
        const instrument=randomUUID(),providerSymbol=base+"/"+quoteCurrency;
        await owner.query("INSERT INTO vexel_live.instruments VALUES($1,$2,'forex')",[instrument,providerSymbol]);
        const entitlement=await approve(instrument,"test_entitlement",{purpose:"execution_fixture",accountingFx:true,
          provider:"staging-fixture",providerSymbol,baseCurrency:base,quoteCurrency});
        const observation=randomUUID();
        await owner.query(`INSERT INTO vexel_live.fx_observations
          (id,entitlement_id,provider,provider_symbol,observation_id,base,quote,bid,ask,source_at,provenance)
          VALUES($1,$2,'staging-fixture',$3,$1::uuid::text,$4,$5,$6,$7,
            clock_timestamp()-CASE WHEN $8 THEN interval '45 seconds' ELSE interval '0 seconds' END,'test_fixture')`,
        [observation,entitlement,providerSymbol,base,quoteCurrency,bid,ask,expired]);
        return {observation,entitlement};
      }};
  } catch(error) {await close();throw error;}
}

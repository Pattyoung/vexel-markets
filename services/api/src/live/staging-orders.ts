import type { Pool,PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { atoms } from "../market/pricing";
import { CustomerAuth } from "./customer-auth";
import { LiveExecution } from "./execution";
import { reconcileLiveAccount } from "./reconcile";
import { StagingInstructions } from "./staging-instructions";
import { StagingFinancing } from "./staging-financing";
import { FxExposure } from "./fx-exposure";
import { sharedPortfolioLiquidation } from "./portfolio-policy";
import { executableStagingQuotes,quotes,verifiedQuote } from "./staging-quotes";

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const field=(body:Record<string,unknown>,key:string)=>typeof body[key]==="string" ? body[key] as string : "";

export class StagingOrders {
  private readonly execution:LiveExecution;
  readonly instructions:StagingInstructions;
  readonly financing:StagingFinancing;
  readonly fxExposure:FxExposure;

  private constructor(private readonly pool:Pool,auth:CustomerAuth) {
    this.execution=new LiveExecution(pool,async credential=>{
      const actor=await auth.principal(credential);
      return actor?.role==="customer" ? {customerId:actor.id,correlationId:randomUUID()} : undefined;
    },async(client,order,fill)=>{
      const marks=await executableStagingQuotes(client);
      const report=await reconcileLiveAccount(client,order.account,marks.map(mark=>mark.quoteId));
      if (!report.reconciled) throw new Error("Staging fill failed independent reconciliation");
      await client.query(`INSERT INTO vexel_live.terminal_events(account_id,source_id,kind,evidence)
        VALUES($1,$2,'valuation',$3)`,[order.account,fill.executionId,report]);
    });
    this.instructions=new StagingInstructions(pool,this.execution,client=>this.executableQuotes(client));
    this.financing=new StagingFinancing(pool);
    this.fxExposure=new FxExposure(pool);
  }

  static async open(pool:Pool,auth:CustomerAuth,expected:{database:string;id:string}) {
    const {rows:[row]}=await pool.query(`SELECT database_name,database_id,release_state,
      vexel_live.fixture_evidence_allowed() AND to_regnamespace('vexel') IS NULL AS fixture,
      NOT has_database_privilege(current_database(),'CREATE') AND
        NOT has_schema_privilege('vexel_live','CREATE') AND
        NOT has_table_privilege('vexel_live.environment','INSERT,UPDATE,DELETE,TRUNCATE') AND
        NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) AS limited
      FROM vexel_live.environment JOIN pg_roles ON rolname=current_user WHERE singleton AND database_name=current_database()`);
    if (!row?.fixture || !row.limited || row.release_state!=="blocked" ||
      row.database_name!==expected.database || row.database_id!==expected.id) throw new Error("Isolated staging identity or role is invalid");
    return new StagingOrders(pool,auth);
  }

  async catalog() {
    return (await this.pool.query(`SELECT i.id,i.symbol,i.asset_class,i.category,i.display_name,i.underlying,
      CASE WHEN s.id IS NULL THEN 'specification_required'
        WHEN NOT vexel_live.instrument_session(s.terms,statement_timestamp()) THEN 'market_closed'
        ELSE 'staging_test_only' END AS trading_status,
      CASE WHEN s.id IS NOT NULL THEN jsonb_build_object('version',s.id,'method',s.terms->>'method',
        'baseCurrency',s.terms->>'baseCurrency','quoteCurrency',s.terms->>'quoteCurrency','marginCurrency',s.terms->>'marginCurrency',
        'tickValue',s.terms->>'tickValue','pricePrecision',s.terms->>'pricePrecision','volumePrecision',s.terms->>'volumePrecision',
        'orderTypes',s.terms->'orderTypes','minimumStopDistance',s.terms->>'minimumStopDistance',
        'contractSize',s.terms->>'contractSize','minLots',s.terms->>'minLots',
        'maxLots',s.terms->>'maxLots','lotStep',s.terms->>'lotStep','profitCurrency',s.terms->>'profitCurrency',
        'commissionPerLot',s.terms->>'commissionPerLot','financing',s.terms->>'financing',
        'financingTerms',CASE WHEN jsonb_typeof(s.terms->'financing')='object' THEN (s.terms->'financing')-'windows'::text END,
        'nextFinancing',(SELECT to_jsonb(w) FROM vexel_live.financing_windows(
          CASE WHEN jsonb_typeof(s.terms->'financing')='object' THEN s.terms->'financing' ELSE '{"windows":[]}' END) w
          WHERE w.cutoff>statement_timestamp() AND w.days>0 ORDER BY w.cutoff LIMIT 1),
        'tick',s.terms->'pricing'->>'tick',
        'sessionFrom',s.terms->>'sessionFrom','sessionTo',s.terms->>'sessionTo') END AS specification
      FROM vexel_live.catalogue_instruments i LEFT JOIN vexel_live.effective_trading_versions s ON s.instrument_id=i.id AND s.kind='specification'
      ORDER BY (s.id IS NULL),i.symbol LIMIT 500`)).rows;
  }

  async executableQuotes(database:Pool|PoolClient=this.pool) {
    return executableStagingQuotes(database);
  }

  async fxStatus(){
    const {rows:[status]}=await this.pool.query(`SELECT
      (SELECT coalesce(jsonb_agg(a),'[]') FROM (
        SELECT f.id,f.base,f.quote,f.provider,f.provider_symbol,f.source_at,f.received_at,f.provenance,
          f.bid::text,f.ask::text,f.sequence::text,f.entitlement_id,
          t.id IS NOT NULL AS entitlement_effective,
          extract(epoch FROM statement_timestamp()-f.source_at)*1000 AS age_ms
        FROM vexel_live.fx_observations f LEFT JOIN vexel_live.effective_trading_versions t ON t.id=f.entitlement_id
        ORDER BY f.received_at DESC LIMIT 50) a) AS observations,
      (SELECT coalesce(jsonb_agg(a),'[]') FROM (
        SELECT id,executed_at,fx_evidence FROM vexel_live.fills WHERE fx_at IS NOT NULL
        ORDER BY executed_at DESC LIMIT 30) a) AS conversions,
      (SELECT coalesce(jsonb_agg(a),'[]') FROM (
        SELECT id,account_id,reason,created_at FROM vexel_live.orders WHERE reason='fx_conversion_unavailable'
        ORDER BY created_at DESC LIMIT 50) a) AS rejected,
      (SELECT coalesce(jsonb_agg(a),'[]') FROM (
        SELECT * FROM vexel_live.reconciliation_open_exceptions WHERE kind LIKE 'fx_%' LIMIT 50) a) AS exceptions`);
    return status;
  }

  async inspectAccounting(account:string,actor:string,correlation:string,reason:string) {
    const client=await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const exists=await client.query("SELECT 1 FROM vexel_live.accounts WHERE id=$1",[account]);
      await client.query(`INSERT INTO vexel_live.audit_outbox(event_id,kind,actor,correlation,evidence)
        VALUES($1,'staging.accounting.inspected.v1',$2,$3,$4)`,
      [randomUUID(),actor,correlation,{accountId:account,reason,found:Boolean(exists.rowCount)}]);
      const marks=exists.rowCount ? await this.executableQuotes(client) : [];
      const report=exists.rowCount ? await reconcileLiveAccount(client,account,marks.map(mark=>mark.quoteId),true) : undefined;
      const periods=exists.rowCount ? (await client.query(`SELECT p.id,p.entity,lower(p.effective_window) AS starts_at,
        upper(p.effective_window) AS ends_at,c.recorded_at AS closed_at
        FROM vexel_live.functional_accounting_periods p JOIN vexel_live.accounts a ON a.legal_entity=p.entity
        LEFT JOIN vexel_live.functional_accounting_closures c ON c.period_id=p.id WHERE a.id=$1
        ORDER BY p.effective_window DESC LIMIT 50`,[account])).rows : [];
      await client.query("COMMIT");
      return report ? {...report,periods} : undefined;
    } catch(error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {client.release();}
  }

  async valuation(account:string){
    const client=await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const marks=await this.executableQuotes(client);
      const report=await reconcileLiveAccount(client,account,marks.map(mark=>mark.quoteId));
      const {rows:[historical]}=report.equity===null ? await client.query(`SELECT occurred_at AS "recordedAt",
        evidence->>'equity' AS equity,evidence->>'usedMargin' AS "usedMargin",evidence->>'freeMargin' AS "freeMargin"
        FROM vexel_live.terminal_events WHERE account_id=$1 AND kind='valuation' AND evidence->>'equity' IS NOT NULL
        ORDER BY sequence DESC LIMIT 1`,[account]) : {rows:[]};
      const {rows:[risk]}=await client.query(`SELECT status,recorded_at AS "recordedAt" FROM vexel_live.staging_risk_events
        WHERE account_id=$1 ORDER BY recorded_at DESC,id DESC LIMIT 1`,[account]);
      const {rows:[liquidation]}=await client.query(`SELECT evidence->'liquidation' AS outcome,recorded_at AS "recordedAt"
        FROM vexel_live.staging_risk_events WHERE account_id=$1 AND evidence ? 'liquidation'
        ORDER BY recorded_at DESC,id DESC LIMIT 1`,[account]);
      await client.query("COMMIT");
      return {...report,lastValid:historical ?? null,risk:risk ?? null,lastLiquidation:liquidation ?? null};
    } catch(error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {client.release();}
  }

  async monitorRisk() {
    const {rows:accounts}=await this.pool.query(`SELECT account_id FROM vexel_live.positions WHERE remaining<>0
      UNION SELECT account_id FROM vexel_live.staging_risk_events r
        WHERE status<>'healthy' AND NOT EXISTS(SELECT 1 FROM vexel_live.staging_risk_events n
          WHERE n.account_id=r.account_id AND n.recorded_at>r.recorded_at)`);
    for (const {account_id:account} of accounts) {
      const client=await this.pool.connect();
      let discard=false;
      try {
        await client.query("BEGIN");
        await client.query("SELECT id FROM vexel_live.accounts WHERE id=$1 FOR UPDATE",[account]);
        const {rows:positions}=await client.query(`SELECT DISTINCT instrument_id FROM vexel_live.positions
          WHERE account_id=$1 AND remaining<>0 ORDER BY instrument_id`,[account]);
        const {rows:[prior]}=await client.query(`SELECT policy_id,status,evidence FROM vexel_live.staging_risk_events
          WHERE account_id=$1 ORDER BY recorded_at DESC,id DESC LIMIT 1`,[account]);
        if (!positions.length && !prior) {await client.query("COMMIT");continue;}
        const instruments=positions.map(p=>p.instrument_id);
        if (instruments.length) await client.query(`SELECT id FROM vexel_live.instruments WHERE id=ANY($1) ORDER BY id FOR UPDATE`,[instruments]);
        const {rows:policies}=positions.length ? await client.query(`SELECT id,terms FROM vexel_live.effective_trading_versions
          WHERE instrument_id=ANY($1) AND kind='risk' ORDER BY instrument_id`,[instruments]) : {rows:[{id:prior.policy_id,terms:null}]};
        if (positions.length && (policies.length!==positions.length ||
          (positions.length>1 && !sharedPortfolioLiquidation(policies.map(p=>p.terms))))) {await client.query("COMMIT");continue;}
        const [policy]=policies;
        const margin=atoms(policy?.terms?.marginCallPercent), stop=atoms(policy?.terms?.stopOutPercent);
        if (positions.length && (policy?.terms?.automation!=="liquidation_v1" || policy.terms.unavailableValuation!=="hold"
          || !margin || !stop || stop>=margin)) {await client.query("COMMIT");continue;}
        const quotes=await this.executableQuotes(client);
        const quoteIds=quotes.filter(q=>positions.some(p=>p.instrument_id===q.instrumentId)).map(q=>q.quoteId);
        const report=await reconcileLiveAccount(client,account,quotes.map(q=>q.quoteId));
        const {rows:[level]}=positions.length ? await client.query(`SELECT CASE WHEN $1::numeric IS NULL OR $2::numeric IS NULL THEN 'valuation_unavailable'
          WHEN $2::numeric<=0 THEN 'healthy' WHEN 100*$1::numeric<=$2::numeric*$3::numeric THEN 'stop_out_eligible'
          WHEN $1::numeric<$5::numeric THEN 'maintenance_breach'
          WHEN 100*$1::numeric<=$2::numeric*$4::numeric THEN 'margin_call' ELSE 'healthy' END AS status`,
        [report.equity,report.usedMargin,policy.terms.stopOutPercent,policy.terms.marginCallPercent,report.maintenanceMargin]) : {rows:[{status:"healthy"}]};
        let liquidation:object|undefined;
        const terms=policy.terms;
        if ((level.status==="stop_out_eligible" || (level.status==="maintenance_breach" && terms?.maintenanceStopOut===true))
          && report.reconciled && terms?.stagingLiquidation==="enabled" &&
          terms.negativeEquity==="hold" && (terms.liquidationPriority==="highest_margin" || terms.liquidationPriority==="oldest_first")) {
          const {rows:[position]}=await client.query(`SELECT p.position_id,p.version,p.instrument_id,p.remaining::text AS remaining,f.executed_at
            FROM vexel_live.positions p JOIN vexel_live.fills f ON f.position_id=p.position_id AND f.version=1
            WHERE p.account_id=$1 AND p.remaining<>0
            ORDER BY CASE WHEN $2='highest_margin' THEN p.margin END DESC NULLS LAST,f.executed_at,p.position_id LIMIT 1`,
          [account,terms.liquidationPriority]);
          const quote=quotes.find(q=>q.instrumentId===position?.instrument_id);
          if (position && quote) {
            const size=position.remaining.replace(/^-/,"");
            const approved=terms.liquidationLots;
            const lots=approved==="full" ? size : atoms(approved) ?
              (atoms(approved)!<atoms(size)! ? approved : size) : undefined;
            const key="liquidation_"+position.position_id+"_"+position.version+"_"+quote.sequence;
            if (lots && prior?.evidence?.liquidation?.key!==key) {
              const {rows:[owner]}=await client.query("SELECT customer_id FROM vexel_live.accounts WHERE id=$1",[account]);
              const side=position.remaining.startsWith("-") ? "buy" : "sell";
              const result=await this.execution.executeInstruction(client,{customerId:owner.customer_id,correlationId:randomUUID()},
                {account,instrument:quote.instrumentId,positionId:position.position_id,quote:quote.quoteId,
                  lots,side,price:side==="buy" ? quote.ask : quote.bid,requestKey:key});
              liquidation={key,positionId:position.position_id,lots,quoteId:quote.quoteId,priority:terms.liquidationPriority,...result};
            }
          }
        }
        if (liquidation || level.status!==prior?.status || policy.id!==prior?.policy_id) {
          const id=randomUUID();
          const evidence={...report,riskPolicyIds:policies.map(p=>p.id),
            marginCallPercent:policy.terms?.marginCallPercent,stopOutPercent:policy.terms?.stopOutPercent,liquidation};
          await client.query(`INSERT INTO vexel_live.staging_risk_events(id,account_id,policy_id,status,quote_ids,evidence)
            VALUES($1,$2,$3,$4,$5,$6)`,[id,account,policy.id,level.status,quoteIds,evidence]);
          await client.query("INSERT INTO vexel_live.terminal_events(account_id,source_id,kind,evidence) VALUES($1,$2,'risk',$3)",
            [account,id,{status:level.status,policyId:policy.id,liquidation}]);
        }
        await client.query("COMMIT");
      } catch(error) {
        try {await client.query("ROLLBACK");} catch {discard=true;}
        throw error;
      } finally {client.release(discard);}
    }
  }

  async estimate(account:string,instrument:string,lots:string,side:string,holdingDays:string){
    const quantity=atoms(lots);
    if (!uuid.test(instrument) || !quantity) return {status:"invalid_volume"};
    const {rows:[row]}=await this.pool.query(`SELECT q.*,a.currency,c.precision,
      trim_scale(vexel_live.contract_multiplier(q.spec))::text AS multiplier FROM (${quotes}) q
      JOIN vexel_live.current_account_eligibility a ON a.account_id=$1 AND a.eligible
      JOIN vexel_live.account_books b ON b.account_id=a.account_id
      JOIN vexel_live.charts c ON c.id=b.chart_id AND c.active_window @> clock_timestamp()
      WHERE q.instrument_id=$2`,[account,instrument]);
    if (!row || !verifiedQuote(row) || !row.multiplier ||
      (!row.spec.fx && row.spec.profitCurrency!==row.currency)) return {status:"unavailable",financing:{
        status:"unavailable",reason:"pricing_or_account_unavailable",
      }};
    const [min,max,step]=[row.spec.minLots,row.spec.maxLots,row.spec.lotStep].map(atoms);
    if (!min || !max || !step || quantity<min || quantity>max || quantity%step) return {status:"invalid_volume"};
    const {rows:[estimate]}=await this.pool.query(`WITH fee AS (
      SELECT vexel_live.account_original_commission($8,$3,$6,$1::numeric,$7::numeric) AS original,
        coalesce(vexel_live.account_commission_terms($8,$3)->>'currency',$6) AS currency
    ) SELECT requirements->>'initial' AS margin,requirements->>'maintenance' AS "maintenanceMargin",
      CASE WHEN $3::jsonb ? 'fx' THEN (abs((vexel_live.convert_fx($5,-original,fee.currency,$6,$4,statement_timestamp())->>'amount')::numeric))::text
        ELSE trim_scale(round(original,$4))::text END AS commission FROM fee
      CROSS JOIN LATERAL vexel_live.account_margin_requirement($8,$5,$2,$1::numeric,$6,$4,statement_timestamp(),$9) requirements`,
    [lots,row.risk,row.spec,row.precision,row.spread_version_id,row.currency,side==="sell" ? row.bid : row.ask,
      account,side==="sell" ? row.bid : row.ask]);
    const financing=await this.estimateFinancing(row,lots,side,holdingDays);
    if (estimate.commission===null || estimate.margin===null) return {status:"unavailable",financing};
    const client=await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const marks=await this.executableQuotes(client);
      const report=await reconcileLiveAccount(client,account,marks.map(mark=>mark.quoteId));
      const {rows:[projection]}=report.reconciled && report.equity!==null && marks.some(mark=>mark.quoteId===row.id)
        ? await client.query(`WITH input AS (
          SELECT -($1::numeric-$2::numeric)*$3::numeric*$4::numeric AS spread
        ), valued AS (
          SELECT CASE WHEN $10 THEN (vexel_live.convert_fx($11,spread,$12,$13,$14,statement_timestamp())->>'amount')::numeric
            ELSE round(spread,$14) END AS spread FROM input
        )
        SELECT trim_scale($5::numeric+spread-$6::numeric)::text AS equity,
          trim_scale($7::numeric+$8::numeric)::text AS "usedMargin",
          trim_scale($5::numeric+spread-$6::numeric-$7::numeric-$8::numeric-$9::numeric)::text AS "availableMargin"
        FROM valued`,[row.ask,row.bid,lots,row.multiplier,report.equity,estimate.commission,report.usedMargin,
        estimate.margin,report.pendingMargin,Boolean(row.spec.fx),row.spread_version_id,row.spec.profitCurrency,row.currency,row.precision])
        : {rows:[]};
      await client.query("COMMIT");
      return {status:"estimated",...estimate,currency:row.currency,financing,portfolio:{pendingMargin:report.pendingMargin,
        projected:projection?.equity!=null ? projection : null}};
    } catch(error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {client.release();}
  }

  private async estimateFinancing(row:Record<string,any>,lots:string,side:string,holdingDays:string) {
    if (row.spec.financing==="none") return {status:"not_applicable"};
    const {rows:[configuration]}=await this.pool.query(
      "SELECT vexel_live.valid_financing($1::jsonb) AS valid",[JSON.stringify(row.spec.financing ?? null)]);
    if (!configuration.valid) return {status:"unavailable",reason:"configuration_unavailable"};
    if (!["buy","sell"].includes(side) || (holdingDays!=="" && !/^(?:[1-9]|[12][0-9]|30)$/.test(holdingDays))) {
      return {status:"unavailable",reason:"invalid_estimate_inputs"};
    }
    const {rows:[value]}=await this.pool.query(`WITH inputs AS (
      SELECT statement_timestamp() AS as_of,$1::jsonb AS spec,$2::numeric AS quantity,$3::numeric AS entry,
        $4::uuid AS version,$5::text AS currency,$6::int AS precision,$7::int AS horizon
    ), schedule AS (
      SELECT i.*,w.* FROM inputs i CROSS JOIN LATERAL vexel_live.financing_windows(spec->'financing') w
      WHERE cutoff>as_of AND days>0
        AND (horizon IS NULL OR cutoff<=as_of+horizon*interval '24 hours')
      ORDER BY cutoff LIMIT (SELECT CASE WHEN horizon IS NULL THEN 1 ELSE 32 END FROM inputs)
    ), estimate AS (
      SELECT cutoff,days,trim_scale(a.rate)::text AS rate,vexel_live.convert_fx(version,a.original_amount,
        spec->'financing'->>'currency',currency,precision,as_of) AS fx
      FROM schedule CROSS JOIN LATERAL vexel_live.financing_amount(spec->'financing',quantity,entry,
        (spec->>'contractSize')::numeric,days) a
    ) SELECT (SELECT as_of FROM inputs) AS "pricedAt",
      CASE WHEN count(*)>0 AND bool_and(fx IS NOT NULL) THEN
        trim_scale(sum((fx->>'amount')::numeric))::text END AS amount,
      coalesce(jsonb_agg(to_jsonb(estimate) ORDER BY cutoff),'[]') AS windows
    FROM estimate`,[row.spec,side==="sell" ? "-"+lots : lots,side==="sell" ? row.bid : row.ask,
      row.spread_version_id,row.currency,row.precision,holdingDays || null]);
    if (!value.windows.length) return {status:"unavailable",reason:"no_configured_rollover"};
    if (value.amount===null) return {status:"unavailable",reason:"fx_unavailable",pricedAt:value.pricedAt};
    return {status:"estimated",...value,currency:row.currency,holdingDays:holdingDays || null};
  }

  async chart(instrument:string,frame:string) {
    const window:{[key:string]:string}={"1m":"1 minute","5m":"5 minutes","15m":"15 minutes","1h":"1 hour"};
    if (!uuid.test(instrument) || !Object.hasOwn(window,frame)) return [];
    return (await this.pool.query(`WITH recent AS (
      SELECT q.bid,q.sequence,date_bin($2::interval,q.source_at,'2000-01-01'::timestamptz) AS bar
      FROM vexel_live.quotes q JOIN vexel_live.effective_trading_versions t ON t.id=q.entitlement_id AND t.kind='test_entitlement'
      WHERE q.instrument_id=$1 AND q.origin='test_fixture' AND vexel_live.fixture_evidence_allowed()
      ORDER BY q.sequence DESC LIMIT 2000),
    candles AS (SELECT bar,min(bid) AS low,max(bid) AS high,(array_agg(bid ORDER BY sequence))[1] AS open,
      (array_agg(bid ORDER BY sequence DESC))[1] AS close FROM recent GROUP BY bar ORDER BY bar DESC LIMIT 250)
    SELECT extract(epoch FROM bar)::bigint::text AS time,open::text,high::text,low::text,close::text FROM candles ORDER BY bar`,
    [instrument,window[frame]])).rows;
  }

  async submit(access:string,account:string,resource:string,body:Record<string,unknown>,idempotencyKey:string){
    const offer=field(body,"offerId");
    if (resource==="requotes" && !uuid.test(offer)) return {status:"rejected",reason:"invalid_offer"};
    if (resource==="requotes" && body.action==="reject") {
      const owned=await this.pool.query(`SELECT 1 FROM vexel_live.requote_offers f JOIN vexel_live.orders o
        ON o.id=f.original_order_id WHERE f.id=$1 AND o.account_id=$2`,[offer,account]);
      return owned.rowCount ? this.execution.rejectRequote(access,offer) : {status:"requote_unavailable"};
    }
    if (resource==="requotes") {
      if (body.action!=="accept") return {status:"rejected",reason:"invalid_offer_action"};
      const {rows:[row]}=await this.pool.query(`SELECT f.quote_id,trim_scale(f.price)::text AS price,o.instrument_id,o.request
        FROM vexel_live.requote_offers f JOIN vexel_live.orders o ON o.id=f.original_order_id
        WHERE f.id=$1 AND o.account_id=$2`,[offer,account]);
      if (!row) return {status:"requote_unavailable"};
      return this.execution.submit(access,{account,instrument:row.instrument_id,quote:row.quote_id,side:row.request.side,
        price:row.price,lots:row.request.lots,positionId:row.request.positionId,acceptedOfferId:offer,requestKey:idempotencyKey});
    }
    const positionId=field(body,"positionId");
    if (resource==="close" && !uuid.test(positionId)) return {status:"rejected",reason:"invalid_position"};
    if (resource==="orders" && (body.type!=="market" || positionId)) return {status:"rejected",reason:"unsupported_order_type"};
    const side=field(body,"side");
    if (side!=="buy" && side!=="sell") return {status:"rejected",reason:"invalid_side"};
    return this.execution.submit(access,{account,instrument:field(body,"instrument"),quote:field(body,"quote"),side,
      price:field(body,"price"),lots:field(body,"lots"),...(positionId ? {positionId} : {}),requestKey:idempotencyKey});
  }
}

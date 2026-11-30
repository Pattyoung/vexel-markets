import type { Pool,PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { atoms,price, type Policy } from "../market/pricing";
import { CustomerAuth } from "./customer-auth";
import { LiveExecution } from "./execution";
import { reconcileLiveAccount } from "./reconcile";
import { StagingInstructions } from "./staging-instructions";

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const field=(body:Record<string,unknown>,key:string)=>typeof body[key]==="string" ? body[key] as string : "";

// The same active, session-bound provenance is used for the ticket and its estimate.
// Execution independently revalidates these conditions under the writer's account/instrument locks.
const quotes=`SELECT DISTINCT ON(q.instrument_id) q.id,q.instrument_id,q.bid,q.ask,q.reference_bid,q.reference_ask,
  q.valid_until,q.source_at,q.received_at,q.sequence,q.entitlement_id,q.provider,q.provider_symbol,q.spread_version_id,
  s.terms AS spec,r.terms AS risk,q.origin,clock_timestamp() AS checked_at,t.terms AS entitlement
  FROM vexel_live.quotes q
  JOIN vexel_live.effective_trading_versions s ON s.id=q.spread_version_id AND s.instrument_id=q.instrument_id AND s.kind='specification'
  JOIN vexel_live.effective_trading_versions t ON t.id=q.entitlement_id AND t.instrument_id=q.instrument_id AND t.kind='test_entitlement'
  JOIN vexel_live.effective_trading_versions r ON r.instrument_id=q.instrument_id AND r.kind='risk'
  JOIN vexel_live.effective_trading_versions e ON e.instrument_id=q.instrument_id AND e.kind='execution'
  WHERE vexel_live.fixture_evidence_allowed() AND q.origin='test_fixture'
    AND t.terms->>'provider'=q.provider AND t.terms->>'feed'=q.feed AND t.terms->>'providerSymbol'=q.provider_symbol
    AND s.terms->>'provider'=q.provider AND s.terms->>'feed'=q.feed
    AND e.terms @> '{"model":"instant","exactPrice":true}'::jsonb
    AND q.sequence=(SELECT max(latest.sequence) FROM vexel_live.quotes latest WHERE latest.instrument_id=q.instrument_id)
    AND q.source_at<=q.received_at AND q.received_at<=clock_timestamp() AND q.valid_until>clock_timestamp()
  ORDER BY q.instrument_id,q.sequence DESC`;

function session(row:{checked_at:Date;spec:Record<string,unknown>;entitlement:Record<string,unknown>}) {
  const now=row.checked_at.getTime();
  return [row.spec,row.entitlement].every(terms=>Date.parse(String(terms.sessionFrom))<=now && Date.parse(String(terms.sessionTo))>now);
}

function verifiedQuote(row:Record<string,any>) {
  if (!session(row as Parameters<typeof session>[0])) return false;
  const policy=row.spec.pricing as Policy|undefined;
  if (!policy || !atoms(policy.tick) || ![policy.spreadTicks,policy.maxSpreadTicks,policy.recoveryTicks,policy.maxAgeMs,policy.futureSkewMs,policy.maxMoveBps]
    .every(value=>Number.isSafeInteger(value) && Number(value)>=0) || policy.spreadTicks<1 || policy.maxSpreadTicks!<policy.spreadTicks ||
    policy.recoveryTicks<2 || policy.maxAgeMs<=policy.futureSkewMs || policy.maxMoveBps<1) return false;
  const validUntil=row.valid_until.getTime(), source=row.source_at.getTime();
  if (validUntil>source+policy.maxAgeMs) return false;
  const computed=price(policy,{status:"available",reason:"staging",count:policy.recoveryTicks,epoch:row.instrument_id,validUntil},
    {raw:null,bid:row.reference_bid,ask:row.reference_ask,sourceAt:row.source_at.toISOString(),replayAt:source,
      receivedAt:row.received_at.getTime(),epoch:row.instrument_id},row.checked_at.getTime()).quote;
  return Boolean(computed && atoms(computed.bid)===atoms(row.bid) && atoms(computed.ask)===atoms(row.ask));
}

export class StagingOrders {
  private readonly execution:LiveExecution;
  readonly instructions:StagingInstructions;

  private constructor(private readonly pool:Pool,auth:CustomerAuth) {
    this.execution=new LiveExecution(pool,async credential=>{
      const actor=await auth.principal(credential);
      return actor?.role==="customer" ? {customerId:actor.id,correlationId:randomUUID()} : undefined;
    },async(client,order,fill)=>{
      const report=await reconcileLiveAccount(client,order.account,[order.quote]);
      if (!report.reconciled) throw new Error("Staging fill failed independent reconciliation");
      await client.query(`INSERT INTO vexel_live.terminal_events(account_id,source_id,kind,evidence)
        VALUES($1,$2,'valuation',$3)`,[order.account,fill.executionId,report]);
    });
    this.instructions=new StagingInstructions(pool,this.execution,client=>this.executableQuotes(client));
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
    return (await this.pool.query(`SELECT i.id,i.symbol,i.asset_class,'staging_test_only' AS trading_status,
      CASE WHEN s.id IS NOT NULL THEN jsonb_build_object('contractSize',s.terms->>'contractSize','minLots',s.terms->>'minLots',
        'maxLots',s.terms->>'maxLots','lotStep',s.terms->>'lotStep','profitCurrency',s.terms->>'profitCurrency',
        'commissionPerLot',s.terms->>'commissionPerLot','financing',s.terms->>'financing','tick',s.terms->'pricing'->>'tick',
        'sessionFrom',s.terms->>'sessionFrom','sessionTo',s.terms->>'sessionTo') END AS specification
      FROM vexel_live.instruments i LEFT JOIN vexel_live.effective_trading_versions s ON s.instrument_id=i.id AND s.kind='specification'
      ORDER BY i.symbol LIMIT 500`)).rows;
  }

  async executableQuotes(database:Pool|PoolClient=this.pool) {
    const {rows}=await database.query(`SELECT q.*,trim_scale(bid)::text AS bid,trim_scale(ask)::text AS ask,
      trim_scale(ask-bid)::text AS spread,trim_scale(reference_bid)::text AS reference_bid,trim_scale(reference_ask)::text AS reference_ask,
      sequence::text AS sequence FROM (${quotes}) q`);
    return rows.filter(verifiedQuote).map(q=>({quoteId:q.id,instrumentId:q.instrument_id,bid:q.bid,ask:q.ask,spread:q.spread,
      referenceBid:q.reference_bid,referenceAsk:q.reference_ask,validUntil:q.valid_until,sourceAt:q.source_at,
      provider:q.provider,providerSymbol:q.provider_symbol,sequence:q.sequence,priceOrigin:"test_fixture"}));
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
        if (positions.length!==1 && !(positions.length===0 && prior)) {await client.query("COMMIT");continue;}
        if (positions.length) await client.query("SELECT id FROM vexel_live.instruments WHERE id=$1 FOR UPDATE",[positions[0].instrument_id]);
        const {rows:[policy]}=positions.length ? await client.query(`SELECT id,terms FROM vexel_live.effective_trading_versions
          WHERE instrument_id=$1 AND kind='risk'`,[positions[0].instrument_id]) : {rows:[{id:prior.policy_id,terms:null}]};
        const margin=atoms(policy?.terms?.marginCallPercent), stop=atoms(policy?.terms?.stopOutPercent);
        if (positions.length && (policy?.terms?.automation!=="liquidation_v1" || policy.terms.unavailableValuation!=="hold"
          || !margin || !stop || stop>=margin)) {await client.query("COMMIT");continue;}
        const quotes=await this.executableQuotes(client);
        const quoteIds=quotes.filter(q=>positions.some(p=>p.instrument_id===q.instrumentId)).map(q=>q.quoteId);
        const report=await reconcileLiveAccount(client,account,quoteIds);
        const {rows:[level]}=positions.length ? await client.query(`SELECT CASE WHEN $1::numeric IS NULL THEN 'valuation_unavailable'
          WHEN $2::numeric<=0 THEN 'healthy' WHEN 100*$1::numeric<=$2::numeric*$3::numeric THEN 'stop_out_eligible'
          WHEN 100*$1::numeric<=$2::numeric*$4::numeric THEN 'margin_call' ELSE 'healthy' END AS status`,
        [report.equity,report.usedMargin,policy.terms.stopOutPercent,policy.terms.marginCallPercent]) : {rows:[{status:"healthy"}]};
        let liquidation:object|undefined;
        const terms=policy.terms;
        const quote=quotes.find(q=>q.instrumentId===positions[0]?.instrument_id);
        if (level.status==="stop_out_eligible" && quote && terms?.stagingLiquidation==="enabled" &&
          terms.negativeEquity==="hold" && (terms.liquidationPriority==="highest_margin" || terms.liquidationPriority==="oldest_first")) {
          const {rows:[position]}=await client.query(`SELECT p.position_id,p.version,p.remaining::text AS remaining,f.executed_at
            FROM vexel_live.positions p JOIN vexel_live.fills f ON f.position_id=p.position_id AND f.version=1
            WHERE p.account_id=$1 AND p.instrument_id=$2 AND p.remaining<>0
            ORDER BY CASE WHEN $3='highest_margin' THEN p.margin END DESC NULLS LAST,f.executed_at,p.position_id LIMIT 1`,
          [account,quote.instrumentId,terms.liquidationPriority]);
          if (position) {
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
          const evidence={...report,marginCallPercent:policy.terms?.marginCallPercent,stopOutPercent:policy.terms?.stopOutPercent,liquidation};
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

  async estimate(account:string,instrument:string,lots:string){
    const quantity=atoms(lots);
    if (!uuid.test(instrument) || !quantity) return {status:"invalid_volume"};
    const {rows:[row]}=await this.pool.query(`SELECT q.*,a.currency,c.precision FROM (${quotes}) q
      JOIN vexel_live.current_account_eligibility a ON a.account_id=$1 AND a.eligible
      JOIN vexel_live.account_books b ON b.account_id=a.account_id
      JOIN vexel_live.charts c ON c.id=b.chart_id AND c.active_window @> clock_timestamp()
      WHERE q.instrument_id=$2`,[account,instrument]);
    if (!row || !verifiedQuote(row) || row.spec.method!=="linear" || row.spec.profitCurrency!==row.currency ||
      !atoms(row.risk.marginPerLot) || (row.spec.commissionPerLot!=="0" && !atoms(row.spec.commissionPerLot))) return {status:"unavailable"};
    const [min,max,step]=[row.spec.minLots,row.spec.maxLots,row.spec.lotStep].map(atoms);
    if (!min || !max || !step || quantity<min || quantity>max || quantity%step) return {status:"invalid_volume"};
    const {rows:[estimate]}=await this.pool.query(`SELECT trim_scale(round($1::numeric*$2::numeric,$4))::text AS margin,
      trim_scale(round($1::numeric*$3::numeric,$4))::text AS commission`,
    [lots,row.risk.marginPerLot,row.spec.commissionPerLot,row.precision]);
    return {status:"estimated",...estimate,currency:row.currency};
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

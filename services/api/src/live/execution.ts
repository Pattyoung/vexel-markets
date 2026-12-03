import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { ExecutionWriter, type ExecutionPersistence, type ExecutionRequest, type PreparedFill } from "../execution/writer";
import { atoms, price, type Policy } from "../market/pricing";
import { executableStagingQuotes,lockStagingPortfolio } from "./staging-quotes";
import { reconcileLiveAccount } from "./reconcile";
import { postExposureJournals } from "./fx-exposure";
import { sharedPortfolioLiquidation } from "./portfolio-policy";
import { portfolioSnapshot,productConcentration,type PortfolioSnapshot } from "./account-portfolio";
import { allowsStagingProduct,initialDepositMet,recordMaintenanceBalance } from "./staging-accounts";

export type LiveOrder = ExecutionRequest & { requestKey:string; acceptedOfferId?:string };
type Actor = { customerId:string; correlationId:string };
type Authenticate = (credential:string)=>Promise<Actor|undefined>;
type Filled = { status:"filled"; orderId:string; executionId:string; positionId:string; price:string };
type FillEvidence = { fxAt?:string; fxEvidence?:Record<string,unknown>; marginAt?:string; marginEvidence?:object };

const storage:ExecutionPersistence<Filled>={
  async position(client,request){
    const {rows:[row]}=await client.query(`SELECT version AS position_version,specification_id AS contract_version,remaining::text AS remaining_lots
      FROM vexel_live.positions WHERE account_id=$1 AND instrument_id=$2 AND position_id=$3 AND remaining<>0`,
    [request.account,request.instrument,request.positionId ?? null]);
    return row;
  },
  async commit(client,fill:PreparedFill,executionId,orderId,actor,correlation){
    const {plan,positionId,version,delta,remaining,request}=fill;
    const {fxAt,fxEvidence,marginAt,marginEvidence}=plan as typeof plan & FillEvidence;
    await client.query(`INSERT INTO vexel_live.fills(id,order_id,position_id,version,specification_id,entitlement_id,
      execution_policy_id,risk_policy_id,price,delta,remaining,margin,pnl,commission,fx_at,fx_evidence,margin_at,margin_evidence)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,[executionId,orderId,positionId,version,
      plan.contractVersion,plan.entitlementVersion,plan.policyVersion,plan.riskVersion,request.price,delta,remaining,
      plan.remainingMargin,plan.realizedPnl,plan.commissionAmount,fxAt ?? null,fxEvidence ?? null,marginAt ?? null,marginEvidence ?? null]);
    await client.query("INSERT INTO vexel_live.allocations VALUES($1,$2,-$2::numeric)",[executionId,delta]);
    await client.query(`INSERT INTO vexel_live.journals(account_id,chart_id,entity,currency,event_id,kind,book,debit,credit,amount)
      SELECT b.account_id,b.chart_id,b.entity,b.currency,$2,j.kind,j.book,j.debit,j.credit,j.amount
      FROM vexel_live.account_books b CROSS JOIN (VALUES
        ('pnl','customer',CASE WHEN $3::numeric>0 THEN 'cash_control' ELSE 'customer_liability' END,
          CASE WHEN $3::numeric>0 THEN 'customer_liability' ELSE 'cash_control' END,abs($3::numeric)),
        ('pnl','broker',CASE WHEN $3::numeric>0 THEN 'dealing' ELSE 'broker_control' END,
          CASE WHEN $3::numeric>0 THEN 'broker_control' ELSE 'dealing' END,abs($3::numeric)),
        ('commission','customer','customer_liability','cash_control',$4::numeric),
        ('commission','broker','broker_control','commission',$4::numeric)
      ) j(kind,book,debit,credit,amount) WHERE b.account_id=$1 AND j.amount>0`,
    [request.account,executionId,plan.realizedPnl,plan.commissionAmount]);
    if (fxEvidence) await client.query(`INSERT INTO vexel_live.journals
      (account_id,event_id,kind,chart_id,entity,currency,debit,credit,amount,functional_period_id,book)
      SELECT $1,$2,l.*,'broker' FROM vexel_live.functional_trade_lines($2,$3,$4) l`,
    [request.account,executionId,fxEvidence.functionalPnl ?? null,fxEvidence.functionalCommission ?? null]);
    if (fxEvidence) {
      const recognized=await client.query("INSERT INTO vexel_live.fx_exposures SELECT * FROM vexel_live.fx_recognition($1)",[executionId]);
      if (recognized.rowCount) await postExposureJournals(client,executionId);
    }
    await client.query("INSERT INTO vexel_live.audit_outbox(event_id,kind,actor,correlation,evidence) VALUES($1,'trade.executed.v1',$2,$3,$4)",
      [executionId,actor,correlation,{orderId,positionId,quoteId:request.quote,priceOrigin:"test_fixture",specificationId:plan.contractVersion,
        entitlementId:plan.entitlementVersion,executionPolicyId:plan.policyVersion,riskPolicyId:plan.riskVersion}]);
    return {status:"filled",orderId,executionId,positionId,price:request.price};
  },
};

function validPricing(p:Policy|undefined) {
  return p && atoms(p.tick)!==undefined && [p.spreadTicks,p.maxSpreadTicks,p.maxAgeMs,p.futureSkewMs,p.maxMoveBps,p.recoveryTicks]
    .every(value=>Number.isSafeInteger(value) && Number(value)>=0) && p.spreadTicks>0
    && p.maxSpreadTicks!>=p.spreadTicks && p.maxAgeMs>p.futureSkewMs && p.maxMoveBps>0 && p.recoveryTicks>=2;
}

export class LiveExecution {
  constructor(private readonly pool:Pool,private readonly authenticate:Authenticate,
    private readonly verifyFill?:(client:PoolClient,order:LiveOrder,result:Filled)=>Promise<void>) {}

  async rejectRequote(credential:string,offerId:string) {
    const actor=await this.authenticate(credential);
    if (!actor || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(offerId)) return {status:"requote_unavailable"};
    await this.pool.query(`INSERT INTO vexel_live.requote_resolutions(offer_id,decision,actor)
      SELECT f.id,'rejected',o.customer_id FROM vexel_live.requote_offers f JOIN vexel_live.orders o ON o.id=f.original_order_id
      WHERE f.id=$1 AND o.customer_id=$2 AND f.expires_at>clock_timestamp() AND vexel_live.fixture_evidence_allowed()
      FOR UPDATE OF f
      ON CONFLICT(offer_id) DO NOTHING`,[offerId,actor.customerId]);
    const {rows:[resolution]}=await this.pool.query(`SELECT decision FROM vexel_live.requote_resolutions WHERE
      offer_id=$1 AND actor=$2 AND vexel_live.fixture_evidence_allowed()`,[offerId,actor.customerId]);
    return {status:resolution?.decision==="rejected" ? "rejected" : "requote_unavailable"};
  }

  async submit(credential:string,order:LiveOrder) {
    const actor=await this.authenticate(credential);
    if (!actor) return {status:"rejected",reason:"unauthenticated"};
    if (!/^[\w-]{16,100}$/.test(order.requestKey) || !atoms(order.lots) || !atoms(order.price)
      || !["buy","sell"].includes(order.side) || ![order.account,order.instrument,order.quote,order.positionId ?? order.account,
        order.acceptedOfferId ?? order.account]
        .every(id=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))) {
      return {status:"rejected",reason:"invalid_request"};
    }
    const normalized=(value:string)=>value.includes(".") ? value.replace(/0+$/,"").replace(/\.$/,"") : value;
    order={...order,price:normalized(order.price),lots:normalized(order.lots)};
    const client=await this.pool.connect();
    let discard=false;
    try {
      await client.query("BEGIN");
      const result=await this.transact(client,actor,order);
      await client.query("COMMIT");
      return {...result,environment:"live_test",priceOrigin:"test_fixture"};
    } catch(error) {
      try { await client.query("ROLLBACK"); } catch { discard=true; }
      throw error;
    } finally { client.release(discard); }
  }

  /** Internal transaction entry for a staging instruction. The caller owns the account lock. */
  async executeInstruction(client:PoolClient,actor:Actor,order:LiveOrder,instructionId?:string) {
    return this.transact(client,actor,order,instructionId);
  }

  private async transact(client:PoolClient,actor:Actor,order:LiveOrder,instructionId?:string) {
    const reject=(reason:string)=>({status:"rejected",reason});
    const {rows:[boundary]}=await client.query(`SELECT release_state='blocked' AND vexel_live.fixture_evidence_allowed() AS fixture
      FROM vexel_live.environment WHERE singleton AND database_name=current_database() AND to_regnamespace('vexel') IS NULL`);
    if (!boundary?.fixture) return reject("live_release_blocked");
    const owned=await client.query("SELECT id FROM vexel_live.accounts WHERE id=$1 AND customer_id=$2 FOR UPDATE",
      [order.account,actor.customerId]);
    if (!owned.rowCount) return reject("account_unavailable");
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,230))",[order.account]);
    const request={instrument:order.instrument,quote:order.quote,price:order.price,side:order.side,lots:order.lots,
      positionId:order.positionId,acceptedOfferId:order.acceptedOfferId};
    const fingerprint=createHash("sha256").update(JSON.stringify(request)).digest("hex");
    const {rows:[prior]}=await client.query(`SELECT o.id AS "orderId",o.fingerprint,o.decision AS status,o.reason,
      f.id AS "executionId",f.position_id AS "positionId",trim_scale(f.price)::text AS price,
      CASE WHEN q.id IS NOT NULL THEN jsonb_build_object('id',q.id,'quoteId',q.quote_id,'price',trim_scale(q.price)::text) END AS offer
      FROM vexel_live.orders o LEFT JOIN vexel_live.fills f ON f.order_id=o.id
      LEFT JOIN vexel_live.requote_offers q ON q.original_order_id=o.id WHERE o.account_id=$1 AND o.request_key=$2`,
    [order.account,order.requestKey]);
    if (prior) {
      if (prior.fingerprint!==fingerprint) return reject("idempotency_conflict");
      if (prior.status==="requote") return {status:prior.status,orderId:prior.orderId,offer:prior.offer};
      return prior.status==="filled" ? {status:prior.status,orderId:prior.orderId,executionId:prior.executionId,
        positionId:prior.positionId,price:prior.price} : {...reject(prior.reason),orderId:prior.orderId};
    }
    const {rows:[account]}=await client.query(`SELECT a.decision_id,a.currency,b.balance,c.precision
      FROM vexel_live.current_account_eligibility a JOIN vexel_live.balances b USING(account_id)
      JOIN vexel_live.account_books m ON m.account_id=a.account_id AND m.entity=a.legal_entity AND m.currency=a.currency
      JOIN vexel_live.charts c ON c.id=m.chart_id AND c.active_window @> clock_timestamp()
      WHERE a.account_id=$1 AND a.eligible`,[order.account]);
    if (!account) return reject("account_unavailable");
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,2601))",[actor.customerId]);
    const portfolio=await lockStagingPortfolio(client,order.account,order.instrument);
    const {rows:[authority]}=await client.query(`SELECT s.id AS spec_id,s.terms AS spec,e.id AS policy_id,e.terms AS execution,
      r.id AS risk_id,r.terms AS risk,t.id AS entitlement_id,t.terms AS entitlement
      FROM vexel_live.effective_trading_versions s
      JOIN vexel_live.effective_trading_versions e USING(instrument_id)
      JOIN vexel_live.effective_trading_versions r USING(instrument_id)
      JOIN vexel_live.effective_trading_versions t USING(instrument_id)
      WHERE s.instrument_id=$1 AND s.kind='specification' AND e.kind='execution' AND r.kind='risk' AND t.kind='test_entitlement'`,
    [order.instrument]);
    if (!authority) return reject("instrument_authority_unavailable");
    const instruction=instructionId ? (await client.query(
      "SELECT kind FROM vexel_live.staging_instructions WHERE id=$1 AND account_id=$2",[instructionId,order.account])).rows[0] : undefined;
    if (!order.positionId && !await initialDepositMet(client,order.account)) return reject("minimum_initial_deposit_unmet");
    if (!order.positionId && !await allowsStagingProduct(client,order.account,order.instrument,authority.risk,instruction?.kind ?? "market"))
      return reject("account_product_restricted");
    const {rows:[quote]}=await client.query(`SELECT q.*,trim_scale(q.bid)::text AS bid,trim_scale(q.ask)::text AS ask,
      trim_scale(q.reference_bid)::text AS reference_bid,trim_scale(q.reference_ask)::text AS reference_ask,
      clock_timestamp() AS now,vexel_live.instrument_session($2,statement_timestamp()) AS open
      FROM vexel_live.quotes q WHERE q.instrument_id=$1 ORDER BY q.sequence DESC LIMIT 1`,[order.instrument,authority.spec]);
    const orderId=randomUUID();
    let portfolioDecision:PortfolioSnapshot|undefined;
    let productExposure:PortfolioSnapshot|null=null;
    let maintenanceBalance:unknown;
    const record=(reason:string,decision:string)=>client.query(`INSERT INTO vexel_live.orders
      (id,account_id,instrument_id,customer_id,correlation_id,request_key,fingerprint,quote_id,approval_id,decision,reason,request)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,[orderId,order.account,order.instrument,actor.customerId,
      actor.correlationId,order.requestKey,fingerprint,order.quote,account.decision_id,decision,reason,
      {...request,...(portfolioDecision ? {portfolioDecision} : {}),...(maintenanceBalance ? {maintenanceBalance} : {}),
        ...(productExposure ? {productExposure} : {})}]);
    if (!quote) return reject("quote_unavailable");
    if (!order.positionId) {
      const assessment=await recordMaintenanceBalance(client,order.account,order.instrument,actor.customerId,actor.correlationId);
      maintenanceBalance=assessment;
      if (assessment?.restricted) {
        const suppliedQuote=await client.query("SELECT 1 FROM vexel_live.quotes WHERE id=$1 AND instrument_id=$2",[order.quote,order.instrument]);
        if (!suppliedQuote.rowCount) return reject("quote_unavailable");
        await record("maintenance_balance_below_threshold","rejected");
        return {...reject("maintenance_balance_below_threshold"),orderId};
      }
    }
    const {spec,execution,risk,entitlement}=authority;
    const p=spec.pricing as Policy;
    const sessionActive=(terms:Record<string,unknown>)=>{
      const start=typeof terms.sessionFrom==="string" ? Date.parse(terms.sessionFrom) : NaN;
      const stop=typeof terms.sessionTo==="string" ? Date.parse(terms.sessionTo) : NaN;
      return start<=quote.now.getTime() && stop>quote.now.getTime();
    };
    if (quote.origin!=="test_fixture" || quote.entitlement_id!==authority.entitlement_id || quote.spread_version_id!==authority.spec_id
      || quote.provider!==entitlement.provider || quote.feed!==entitlement.feed || quote.provider_symbol!==entitlement.providerSymbol
      || spec.provider!==quote.provider || spec.feed!==quote.feed || !validPricing(p) || !quote.open || !sessionActive(entitlement)
      || quote.source_at>quote.received_at || quote.received_at>quote.now || quote.valid_until<=quote.now
      || quote.valid_until.getTime()>quote.source_at.getTime()+p.maxAgeMs) {
      await record("quote_unavailable","rejected");
      return {...reject("quote_unavailable"),orderId};
    }
    const source=quote.source_at.getTime();
    const calculated=price(p,{status:"available",reason:"fixture",count:p.recoveryTicks,epoch:quote.instrument_id,
      validUntil:quote.valid_until.getTime()},{raw:quote.evidence,bid:quote.reference_bid,ask:quote.reference_ask,
      sourceAt:quote.source_at.toISOString(),receivedAt:quote.received_at.getTime(),replayAt:source,epoch:quote.instrument_id},quote.now.getTime()).quote;
    if (!calculated || calculated.bid!==quote.bid || calculated.ask!==quote.ask) return reject("spread_evidence_invalid");
    const executablePrice=order.side==="buy" ? quote.ask : quote.bid;
    if (order.acceptedOfferId) {
      const {rowCount}=await client.query(`SELECT 1 FROM vexel_live.requote_offers f
        JOIN vexel_live.orders o ON o.id=f.original_order_id
        WHERE f.id=$1 AND f.quote_id=$2 AND f.price=$3 AND f.policy_id=$4 AND f.expires_at>clock_timestamp()
          AND o.account_id=$5 AND o.customer_id=$6 AND o.instrument_id=$7
          AND o.request->>'side'=$8 AND o.request->>'lots'=$9 AND o.request->>'positionId' IS NOT DISTINCT FROM $10::text
          FOR UPDATE OF f`,
      [order.acceptedOfferId,quote.id,order.price,authority.policy_id,order.account,actor.customerId,order.instrument,
        order.side,order.lots,order.positionId ?? null]);
      const alreadyResolved=rowCount && (await client.query("SELECT 1 FROM vexel_live.requote_resolutions WHERE offer_id=$1",
        [order.acceptedOfferId])).rowCount;
      if (!rowCount || alreadyResolved || order.quote!==quote.id || order.price!==executablePrice) return reject("requote_unavailable");
    } else if (quote.id!==order.quote) {
      const {rowCount}=await client.query(`SELECT 1 FROM vexel_live.quotes WHERE id=$1 AND instrument_id=$2
        AND origin='test_fixture' AND CASE WHEN $3='buy' THEN ask ELSE bid END=$4::numeric`,
      [order.quote,order.instrument,order.side,order.price]);
      if (!rowCount || execution.requote!==true || !Number.isSafeInteger(execution.requoteMs) || execution.requoteMs<=0
        || execution.requoteMs>2147483647) return reject("quote_superseded");
      await record("requested_quote_superseded","requote");
      const id=randomUUID();
      await client.query(`INSERT INTO vexel_live.requote_offers(id,original_order_id,quote_id,policy_id,price,expires_at)
        VALUES($1,$2,$3,$4,$5,least($6,clock_timestamp()+$7::integer*interval '1 millisecond'))`,
      [id,orderId,quote.id,authority.policy_id,executablePrice,quote.valid_until,execution.requoteMs]);
      return {status:"requote",orderId,offer:{id,quoteId:quote.id,price:executablePrice}};
    }
    const writer=new ExecutionWriter(undefined,{evaluate:async(db,req,position)=>{
      const {rows:[contract]}=await db.query(`SELECT trim_scale(vexel_live.contract_multiplier($1))::text AS multiplier,
        vexel_live.account_commission_terms($2,$1)->>'currency' AS fee_currency`,[spec,req.account]);
      const governedFx=spec.fx!==undefined;
      const feeCurrency=contract.fee_currency ?? account.currency;
      if (spec.fx?.exposure!==undefined && (spec.fx.exposure!=="deferred_commission_test_receivable_v1" ||
        spec.fx.functionalPosting!==true || !spec.commission?.currency || feeCurrency===spec.fx.functionalCurrency)) return;
      if (execution.model!=="instant" || execution.exactPrice!==true || execution.rounding!=="half_away_from_zero"
        || !contract.multiplier || (!req.positionId && !instructionId && spec.orderTypes!==undefined &&
          (!Array.isArray(spec.orderTypes) || !spec.orderTypes.includes("market")))
        || (!governedFx && (spec.profitCurrency!==account.currency || spec.commission!==undefined))
        || (governedFx && (![spec.profitCurrency,feeCurrency].every(value=>typeof value==="string" && /^[A-Z]{3}$/.test(value))))
        || ![spec.contractSize,spec.minLots,spec.maxLots,spec.lotStep,risk.maxAccountLots,risk.maxGrossLots].every(atoms)
        || (risk.margin===undefined && !atoms(risk.marginPerLot))
        || (!spec.commission && spec.commissionPerLot!=="0" && !atoms(spec.commissionPerLot))) return;
      if (spec.financing!=="none") {
        const {rows:[schedule]}=await db.query(`SELECT vexel_live.valid_financing($1::jsonb->'financing')
          AND ($1::jsonb->'financing'->>'method'<>'annual_percent'
            OR $1::jsonb->'financing'->>'currency'=$1::jsonb->>'quoteCurrency')
          AND ($1::jsonb->'financing'->>'currency'=$2 OR $1::jsonb ? 'fx') AS valid`,[spec,account.currency]);
        if (!schedule.valid) return;
      }
      if (spec.method==="tick_value_v1" && (spec.commission?.method==="percent_notional" ||
        spec.financing?.method==="annual_percent")) return;
      const lots=atoms(req.lots)!;
      if (lots<atoms(spec.minLots)! || lots>atoms(spec.maxLots)! || lots%atoms(spec.lotStep)!!==0n) return "risk_rejected";
      if (portfolio.length>1 && !position) {
        const {rows:policies}=await db.query(`SELECT terms FROM vexel_live.effective_trading_versions
          WHERE instrument_id=ANY($1) AND kind='risk'
          AND terms->>'portfolio' IN ('same_currency_v1','fx_v1')
          AND terms->>'lotLimitScope'='instrument'`,[portfolio]);
        if (policies.length!==portfolio.length ||
          (!policies.every(p=>p.terms.stagingLiquidation==="disabled") && !sharedPortfolioLiquidation(policies.map(p=>p.terms)))) {
          return "risk_rejected";
        }
      }
      await db.query("SELECT pg_advisory_xact_lock_shared(84261,13)");
      const marks=await executableStagingQuotes(db);
      const report=await reconcileLiveAccount(db,req.account,marks.map(mark=>mark.quoteId));
      if (report.exceptions.some((exception:{kind:string})=>exception.kind==="fx_valuation_unavailable")) return "fx_conversion_unavailable";
      if (!report.reconciled || report.unrealizedPnl===null) return "risk_rejected";
      if (governedFx && risk.portfolio!=="fx_v1") return "risk_rejected";
      const {rows:[amounts]}=await db.query(`WITH checked AS MATERIALIZED (SELECT clock_timestamp() AS cutoff), existing AS (
        SELECT p.*,q.price AS open_price,q.margin_at AS opening_margin_at,q.risk_policy_id AS opening_risk_id
        FROM vexel_live.positions p JOIN vexel_live.fills q
          ON q.position_id=p.position_id AND q.version=1 WHERE p.remaining<>0
      ), totals AS (
        SELECT coalesce(sum(margin) FILTER(WHERE account_id=$1),0) AS used,
          coalesce(sum(abs(remaining)) FILTER(WHERE account_id=$1 AND instrument_id=$2),0) AS account_lots,
          coalesce(sum(abs(remaining)) FILTER(WHERE instrument_id=$2),0) AS gross_lots
        FROM existing
      ), pending AS (
        SELECT coalesce(sum(amount) FILTER(WHERE account_id=$1),0) AS reserved,
          coalesce(sum(lots) FILTER(WHERE account_id=$1 AND instrument_id=$2),0) AS account_lots,
          coalesce(sum(lots) FILTER(WHERE instrument_id=$2),0) AS gross_lots
        FROM vexel_live.pending_margin_reservations WHERE instruction_id IS DISTINCT FROM $21::uuid
          AND (account_id=$1 OR instrument_id=$2)
      ), selected AS (SELECT * FROM existing WHERE position_id=$3), sizing AS (
        SELECT coalesce(s.opening_margin_at,checked.cutoff) AS margin_at,vexel_live.account_margin_requirement(
          $1,$16,CASE WHEN s.opening_margin_at IS NOT NULL THEN opening.terms ELSE $6 END,
          CASE WHEN s.position_id IS NULL THEN $4::numeric ELSE abs(s.remaining)-$4::numeric END,$20,$7,
          coalesce(s.opening_margin_at,checked.cutoff),coalesce(s.open_price,$8::numeric)) AS margin
        FROM checked LEFT JOIN selected s ON true LEFT JOIN vexel_live.trading_versions opening ON opening.id=s.opening_risk_id
      ), original AS (
        SELECT coalesce(($8::numeric-s.open_price)*sign(s.remaining)*$4::numeric*$5::numeric,0) AS pnl,
          vexel_live.account_original_commission($1,$9,$20,$4::numeric,$8::numeric) AS fee,
          -($12::numeric-$11::numeric)*$4::numeric*$5::numeric AS spread,cutoff
        FROM checked LEFT JOIN selected s ON true
      ), converted AS (
        SELECT CASE WHEN $19 THEN vexel_live.convert_fx($16,pnl,$17,$20,$7,cutoff) END AS pnl_fx,
          CASE WHEN $19 THEN vexel_live.convert_fx($16,-fee,$18,$20,$7,cutoff) END AS fee_fx,
          CASE WHEN $19 AND $3::uuid IS NULL THEN vexel_live.convert_fx($16,spread,$17,$20,$7,cutoff) END AS spread_fx,
          CASE WHEN $19 THEN vexel_live.functional_fx($16,pnl,$17,cutoff) END AS functional_pnl,
          CASE WHEN $19 THEN vexel_live.functional_fx($16,-fee,$18,cutoff) END AS functional_fee,
          pnl,fee,spread,cutoff FROM original
      ), settled AS (
        SELECT CASE WHEN $19 THEN (pnl_fx->>'amount')::numeric ELSE round(pnl,$7) END AS pnl,
          CASE WHEN $19 THEN abs((fee_fx->>'amount')::numeric) ELSE round(fee,$7) END AS fee,
          CASE WHEN $19 THEN (spread_fx->>'amount')::numeric ELSE spread END AS spread,
          cutoff,pnl_fx,fee_fx,functional_pnl,functional_fee FROM converted
      )
      SELECT z.margin->>'initial' AS margin,z.margin AS "marginEvidence",z.margin_at::text AS "marginAt",
        trim_scale(x.pnl)::text AS pnl,trim_scale(x.fee)::text AS fee,
        x.cutoff::text AS "fxAt",(jsonb_build_object('pnl',x.pnl_fx,'commission',x.fee_fx)||
          CASE WHEN ($9::jsonb->'fx') ? 'functionalCurrency' THEN
            jsonb_build_object('functionalPnl',x.functional_pnl,'functionalCommission',x.functional_fee) ELSE '{}' END) AS "fxEvidence",
        (x.pnl IS NOT NULL AND x.fee IS NOT NULL AND (s.position_id IS NOT NULL OR x.spread IS NOT NULL)
          AND (NOT coalesce(($9::jsonb->'fx') ? 'functionalCurrency',false)
            OR (x.functional_pnl IS NOT NULL AND x.functional_fee IS NOT NULL))) AS fx_available,
        (x.pnl IS NOT NULL AND x.fee <= $10::numeric+$13::numeric+
          CASE WHEN s.position_id IS NULL THEN -t.used-p.reserved-(z.margin->>'initial')::numeric
            +x.spread ELSE 0 END
        ) AS funded, (t.account_lots+p.account_lots+$4::numeric<=$14::numeric
          AND t.gross_lots+p.gross_lots+$4::numeric<=$15::numeric) AS exposure_available,
        ($10::numeric+$13::numeric+x.spread-x.fee)::text AS projected_equity,
        p.reserved>0 AS reservations
      FROM totals t CROSS JOIN pending p CROSS JOIN settled x CROSS JOIN sizing z LEFT JOIN selected s ON true`,[req.account,req.instrument,req.positionId ?? null,req.lots,contract.multiplier,
        risk,account.precision,req.price,spec,account.balance,quote.bid,quote.ask,report.unrealizedPnl,
        risk.maxAccountLots,risk.maxGrossLots,authority.spec_id,spec.profitCurrency,feeCurrency,governedFx,account.currency,instructionId ?? null]);
      if (governedFx && !amounts.fx_available) return "fx_conversion_unavailable";
      if (amounts.margin===null) return "margin_evidence_unavailable";
      if (!position && amounts.reservations && !amounts.funded) return "pending_margin_reserved";
      if (!amounts.funded || (!position && !amounts.exposure_available)) return "risk_rejected";
      if (!position) {
        const proposal={instrument:req.instrument,specification:authority.spec_id,lots:req.lots,side:req.side,instruction:instructionId};
        const markIds=marks.map(mark=>mark.quoteId);
        const projected=await portfolioSnapshot(db,req.account,markIds,proposal);
        if (projected.status!=="unconfigured") {
          portfolioDecision=projected;
          if (["unavailable","policy_unavailable"].includes(projected.status)) return "account_portfolio_unavailable";
          if (projected.status!=="current") return "account_portfolio_limit";
          const {rows:[funding]}=await db.query("SELECT $1::numeric >= $2::numeric AS sufficient",
            [amounts.projected_equity,projected.totalMargin?.initial]);
          if (!funding.sufficient) return "insufficient_account_portfolio_margin";
        }
        const concentration=await productConcentration(db,req.account,markIds,proposal);
        productExposure=concentration;
        if (concentration && concentration.status!=="current") return concentration.status;
      }
      return {contractVersion:authority.spec_id,policyVersion:authority.policy_id,entitlementVersion:authority.entitlement_id,
        riskVersion:authority.risk_id,remainingMargin:amounts.margin,realizedPnl:amounts.pnl,commissionAmount:amounts.fee,
        ...(amounts.marginEvidence.mode!=="fixed" ? {marginAt:amounts.marginAt,marginEvidence:amounts.marginEvidence} : {}),
        ...(governedFx ? {fxAt:amounts.fxAt,fxEvidence:amounts.fxEvidence} : {})};
    }});
    const prepared=await writer.prepare(client,order,executablePrice,storage);
    if (typeof prepared==="string") {
      await record(prepared,"rejected");
      return {...reject(prepared),orderId};
    }
    await record("committed_execution","filled");
    if (order.acceptedOfferId) {
      await client.query(`INSERT INTO vexel_live.requote_resolutions(offer_id,decision,accepted_order_id,actor)
        VALUES($1,'accepted',$2,$3)`,[order.acceptedOfferId,orderId,actor.customerId]);
    }
    const fill=await writer.commit(client,prepared,orderId,actor.customerId,actor.correlationId,storage);
    await this.verifyFill?.(client,order,fill);
    return fill;
  }
}

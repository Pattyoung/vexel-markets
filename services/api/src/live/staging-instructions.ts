import { lockStagingPortfolio } from "./staging-quotes";
import { allowsStagingProduct,initialDepositMet,recordMaintenanceBalance } from "./staging-accounts";
import { createHash,randomUUID } from "node:crypto";
import type { Pool,PoolClient } from "pg";
import { triggerDecision,type InstructionKind,type TriggerTerms } from "../execution/triggers";
import { atoms } from "../market/pricing";
import { reconcileLiveAccount } from "./reconcile";
import { portfolioSnapshot,productConcentration,type PortfolioSnapshot } from "./account-portfolio";
import type { LiveExecution } from "./execution";

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const active=(state:string)=>state==="working" || state==="armed";
const kinds=["limit","stop","stop_limit","protection"];
const text=(value:unknown)=>typeof value==="string" ? value : "";
type Mark={quoteId:string;instrumentId:string;sequence:string;bid:string;ask:string};
type Actor={customerId:string;correlationId:string};

export class StagingInstructions {
  constructor(private readonly pool:Pool,private readonly execution:LiveExecution,
    private readonly marks:(client:PoolClient)=>Promise<Mark[]>) {}

  private async tx<T>(work:(client:PoolClient)=>Promise<T>){
    const client=await this.pool.connect();
    let discard=false;
    try {
      await client.query("BEGIN");
      const result=await work(client);
      await client.query("COMMIT");
      return result;
    } catch(error) {
      try { await client.query("ROLLBACK"); } catch { discard=true; }
      throw error;
    } finally {client.release(discard);}
  }

  private async authority(client:PoolClient,instrument:string) {
    const {rows:[row]}=await client.query(`SELECT s.id AS specification_id,e.id AS execution_policy_id,r.id AS risk_policy_id,
      t.id AS entitlement_id,s.terms AS specification,e.terms AS execution,r.terms AS risk
      FROM vexel_live.effective_trading_versions s JOIN vexel_live.effective_trading_versions e USING(instrument_id)
      JOIN vexel_live.effective_trading_versions r USING(instrument_id) JOIN vexel_live.effective_trading_versions t USING(instrument_id)
      WHERE s.instrument_id=$1 AND s.kind='specification' AND e.kind='execution' AND r.kind='risk' AND t.kind='test_entitlement'`,[instrument]);
    return row?.execution.automation==="executable_side_v1" &&
      (row.execution.automationMaxAdverse==="0" || atoms(row.execution.automationMaxAdverse)) ? row : undefined;
  }

  private async record(client:PoolClient,row:{id:string;account_id:string},actor:Actor,decision:string,evidence:object,quote?:string,order?:string) {
    const event=randomUUID();
    await client.query(`INSERT INTO vexel_live.staging_instruction_history
      (id,instruction_id,actor,correlation,decision,quote_id,order_id,evidence) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [event,row.id,actor.customerId,actor.correlationId,decision,quote ?? null,order ?? null,evidence]);
    await client.query(`INSERT INTO vexel_live.terminal_events(account_id,source_id,kind,evidence)
      VALUES($1,$2,'instruction',$3)`,[row.account_id,event,{instructionId:row.id,decision,orderId:order}]);
  }

  async command(account:string,actor:Actor,key:string,body:Record<string,unknown>){
    const reject=(reason:string)=>({status:"rejected",reason});
    if (!/^[\w-]{16,100}$/.test(key)) return reject("invalid_idempotency_key");
    return this.tx(async client=>{
      const owned=await client.query("SELECT id FROM vexel_live.accounts WHERE id=$1 AND customer_id=$2 FOR UPDATE",[account,actor.customerId]);
      if (!owned.rowCount) return reject("account_unavailable");
      await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,230))",[account]);
      const fingerprint=createHash("sha256").update(JSON.stringify(Object.entries(body).sort(([a],[b])=>a.localeCompare(b)))).digest("hex");
      const {rows:[previous]}=await client.query("SELECT fingerprint,result FROM vexel_live.staging_instruction_requests WHERE account_id=$1 AND request_key=$2",[account,key]);
      if (previous) return previous.fingerprint===fingerprint ? previous.result : reject("idempotency_conflict");
      const save=async(result:object)=>{
        await client.query("INSERT INTO vexel_live.staging_instruction_requests VALUES($1,$2,$3,$4)",[account,key,fingerprint,result]);
        return result;
      };
      const action=text(body.action), id=text(body.id);
      if (!["place","amend","cancel"].includes(action) || (action!=="place" && !uuid.test(id))) return reject("invalid_action");
      const existing=action==="place" ? undefined : (await client.query(`SELECT * FROM vexel_live.staging_instructions
        WHERE id=$1 AND account_id=$2`,[id,account])).rows[0];
      if (action!=="place" && (!existing || !active(existing.state) || existing.revision!==Number(body.revision))) return reject("instruction_changed");
      if (existing && action==="cancel") {
        await client.query("UPDATE vexel_live.staging_instructions SET state='cancelled',revision=revision+1 WHERE id=$1",[id]);
        await this.record(client,existing,actor,"cancelled",{revision:existing.revision+1});
        return save({status:"cancelled",id,revision:existing.revision+1});
      }
      if (existing?.state==="armed") return reject("armed_instruction_immutable");
      const {rowCount:eligible}=await client.query("SELECT 1 FROM vexel_live.current_account_eligibility WHERE account_id=$1 AND eligible",[account]);
      if (!eligible) return reject("account_unavailable");
      const instrument=existing?.instrument_id ?? text(body.instrument);
      const kind=existing?.kind ?? text(body.kind);
      let side=existing?.side ?? text(body.side);
      const positionId=existing?.position_id ?? (text(body.positionId) || null);
      if (!uuid.test(instrument) || !kinds.includes(kind) || (positionId!==null && !uuid.test(positionId)) ||
        ((kind==="protection")!==(positionId!==null))) return reject("invalid_instruction");
      await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1,2601))",[actor.customerId]);
      await lockStagingPortfolio(client,account,instrument);
      const authority=await this.authority(client,instrument);
      const marks=await this.marks(client);
      const mark=marks.find(q=>q.instrumentId===instrument);
      if (!authority || !mark) return reject("automation_authority_unavailable");
      if (kind!=="protection" && !await initialDepositMet(client,account)) return reject("minimum_initial_deposit_unmet");
      if (kind!=="protection" && !await allowsStagingProduct(client,account,instrument,authority.risk,kind))
        return reject("account_product_restricted");
      const maintenanceBalance=kind==="protection" ? null :
        await recordMaintenanceBalance(client,account,instrument,actor.customerId,actor.correlationId);
      if (maintenanceBalance?.restricted) return save(reject("maintenance_balance_below_threshold"));
      if (authority.specification.orderTypes!==undefined && (!Array.isArray(authority.specification.orderTypes) ||
        !authority.specification.orderTypes.includes(kind))) return reject("order_type_unavailable");
      const fields=["specification_id","execution_policy_id","risk_policy_id","entitlement_id"];
      if (existing && fields.some(field=>existing[field]!==authority[field])) return reject("instruction_policy_changed");
      const terms:TriggerTerms={};
      let portfolioDecision:PortfolioSnapshot|undefined;
      let productExposure:PortfolioSnapshot|null=null;
      const expiry=text(body.expiresAt);
      if (expiry) {
        if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(expiry) || !Number.isFinite(Date.parse(expiry)) ||
          !(await client.query("SELECT 1 WHERE $1::timestamptz>clock_timestamp()",[expiry])).rowCount) return reject("invalid_expiry");
        terms.expiresAt=expiry;
      }
      const tick=atoms(authority.specification.pricing?.tick);
      if (!tick) return reject("automation_authority_unavailable");
      const minimum=authority.specification.minimumStopDistance;
      const stopDistance=minimum===undefined ? 0n : atoms(minimum);
      if (stopDistance===undefined) return reject("stop_policy_unavailable");
      if (kind==="protection") {
        if (authority.execution.protectionGap!=="current_only") return reject("protection_policy_unavailable");
        const {rows:[position]}=await client.query(`SELECT remaining::text FROM vexel_live.positions
          WHERE position_id=$1 AND account_id=$2 AND instrument_id=$3 AND remaining<>0`,[positionId,account,instrument]);
        if (!position) return reject("position_unavailable");
        side=position.remaining.startsWith("-") ? "buy" : "sell";
        const price=atoms(side==="buy" ? mark.ask : mark.bid)!;
        for (const name of ["stopLoss","takeProfit","trail"] as const) {
          const value=text(body[name]);
          if (!value) continue;
          const level=atoms(value);
          if (!level || level%tick) return reject("invalid_price_step");
          if ((name==="trail" ? level : level>=price ? level-price : price-level)<stopDistance)
            return reject("below_minimum_stop_distance");
          if ((name==="stopLoss" && (side==="buy" ? level<=price : level>=price)) ||
              (name==="takeProfit" && (side==="buy" ? level>=price : level<=price))) return reject("invalid_protection_level");
          terms[name]=value;
        }
        if (!terms.stopLoss && !terms.takeProfit && !terms.trail) return reject("protection_required");
        if (existing?.terms.stopLoss && (!terms.stopLoss ||
          (side==="buy" ? atoms(terms.stopLoss)!>atoms(existing.terms.stopLoss)! : atoms(terms.stopLoss)!<atoms(existing.terms.stopLoss)!))) {
          return reject("stop_cannot_loosen");
        }
        if (existing?.terms.trail && (!terms.trail || atoms(terms.trail)!>atoms(existing.terms.trail)!)) return reject("trail_cannot_loosen");
        if (terms.trail) terms.watermark=existing?.terms.watermark ?? (side==="buy" ? mark.ask : mark.bid);
        if (!existing && (await client.query(`SELECT 1 FROM vexel_live.staging_instructions
          WHERE position_id=$1 AND state IN ('working','armed')`,[positionId])).rowCount) return reject("protection_exists");
      } else {
        if (!["buy","sell"].includes(side)) return reject("invalid_side");
        const lots=text(body.lots), size=atoms(lots);
        const [min,max,step]=[authority.specification.minLots,authority.specification.maxLots,authority.specification.lotStep].map(atoms);
        if (!size || !min || !max || !step || size<min || size>max || size%step) return reject("invalid_volume");
        terms.lots=lots;
        for (const name of (kind==="stop_limit" ? ["trigger","limit"] : [kind==="limit" ? "limit" : "trigger"]) as ("limit"|"trigger")[]) {
          const value=text(body[name]), level=atoms(value);
          if (!level || level%tick) return reject("invalid_price_step");
          if (name==="trigger") {
            const current=atoms(side==="buy" ? mark.ask : mark.bid)!;
            const distance=side==="buy" ? level-current : current-level;
            if (minimum!==undefined && distance<stopDistance) return reject("below_minimum_stop_distance");
          }
          terms[name]=value;
        }
        if (authority.risk.pendingMargin==="reserve_fixed_v1") {
          const risk=authority.risk;
          if (![risk.maxAccountLots,risk.maxGrossLots].every(atoms)) return reject("margin_policy_unavailable");
          await client.query("SELECT pg_advisory_xact_lock_shared(84261,13)");
          const report=await reconcileLiveAccount(client,account,marks.map(q=>q.quoteId));
          if (!report.reconciled || report.equity===null) return reject("portfolio_valuation_unavailable");
          const {rows:[capacity]}=await client.query(`WITH pending AS (
            SELECT coalesce(sum(amount) FILTER(WHERE account_id=$1),0) AS reserved,
              coalesce(sum(lots) FILTER(WHERE account_id=$1 AND instrument_id=$2),0) AS account_lots,
              coalesce(sum(lots) FILTER(WHERE instrument_id=$2),0) AS gross_lots
            FROM vexel_live.pending_margin_reservations WHERE instruction_id IS DISTINCT FROM $3::uuid
              AND (account_id=$1 OR instrument_id=$2)
          ), open AS (
            SELECT coalesce(sum(abs(remaining)) FILTER(WHERE account_id=$1),0) AS account_lots,
              coalesce(sum(abs(remaining)),0) AS gross_lots FROM vexel_live.positions WHERE instrument_id=$2
          ), sizing AS (
            SELECT clock_timestamp()::text AS cutoff,a.currency,c.precision
            FROM vexel_live.current_account_eligibility a JOIN vexel_live.account_books b USING(account_id)
            JOIN vexel_live.charts c ON c.id=b.chart_id AND c.active_window @> clock_timestamp() WHERE a.account_id=$1
          ) SELECT $4::numeric-$5::numeric-p.reserved>=(requirement->>'initial')::numeric AS funded,
              requirement->>'initial' AS amount,requirement->>'mode' AS mode,s.cutoff,
              p.account_lots+o.account_lots+$6::numeric<=$8::numeric AND p.gross_lots+o.gross_lots+$6::numeric<=$9::numeric AS exposure
          FROM pending p CROSS JOIN open o CROSS JOIN sizing s
          CROSS JOIN LATERAL vexel_live.account_margin_requirement($1,$10,$7,$6::numeric,s.currency,s.precision,s.cutoff::timestamptz,
            greatest($11::numeric,$12::numeric,$13::numeric)) requirement`,
          [account,instrument,existing?.id ?? null,report.equity,report.usedMargin,lots,risk,
            risk.maxAccountLots,risk.maxGrossLots,authority.specification_id,mark.ask,terms.trigger ?? null,terms.limit ?? null]);
          if (capacity?.amount==null) return reject("margin_evidence_unavailable");
          if (!capacity?.funded) return reject("insufficient_pending_margin");
          if (!capacity.exposure) return reject("pending_exposure_limit");
          if (capacity.mode!=="fixed") {terms.reservedMargin=capacity.amount;terms.marginCutoff=capacity.cutoff;}
          if (capacity.mode==="product_notional_v1") terms.productMargin=true;
        }
        const proposal={instruction:existing?.id ?? null,instrument,specification:authority.specification_id,lots,side,
          trigger:terms.trigger,limit:terms.limit};
        const markIds=marks.map(q=>q.quoteId);
        const projected=await portfolioSnapshot(client,account,markIds,proposal);
        if (projected.status!=="unconfigured") {
          if (["unavailable","policy_unavailable"].includes(projected.status)) return reject("account_portfolio_unavailable");
          if (projected.status!=="current") return reject("account_portfolio_limit");
          if (authority.risk.pendingMargin!=="reserve_fixed_v1") return reject("margin_policy_unavailable");
          const accountReport=await reconcileLiveAccount(client,account,marks.map(q=>q.quoteId));
          const {rows:[funding]}=await client.query("SELECT $1::numeric >= $2::numeric AS sufficient",
            [accountReport.equity,projected.totalMargin?.initial]);
          if (!funding.sufficient) return reject("insufficient_account_portfolio_margin");
          portfolioDecision=projected;
        }
        productExposure=await productConcentration(client,account,markIds,proposal);
        if (productExposure && productExposure.status!=="current")
          return save({...reject(productExposure.status),productExposure});
      }
      const instruction=existing?.id ?? randomUUID();
      const revision=(existing?.revision ?? 0)+1;
      if (existing) {
        await client.query(`UPDATE vexel_live.staging_instructions SET terms=$2,revision=$3,quote_cursor=$4,expires_at=$5 WHERE id=$1`,
        [instruction,terms,revision,mark.sequence,expiry || null]);
      } else {
        await client.query(`INSERT INTO vexel_live.staging_instructions
          (id,account_id,instrument_id,position_id,kind,side,state,revision,terms,specification_id,execution_policy_id,risk_policy_id,entitlement_id,quote_cursor,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,'working',1,$7,$8,$9,$10,$11,$12,$13)`,[instruction,account,instrument,positionId,kind,side,
          terms,...fields.map(field=>authority[field]),mark.sequence,expiry || null]);
      }
      await this.record(client,{id:instruction,account_id:account},actor,existing ? "amended" : "placed",
        {revision,terms,side,kind,policies:Object.fromEntries(fields.map(field=>[field,authority[field]])),portfolioDecision,productExposure},mark.quoteId);
      return save({status:"working",id:instruction,revision});
    });
  }

  async list(account:string){
    return (await this.pool.query(`SELECT i.id,i.instrument_id,i.position_id,i.kind,i.side,i.state,i.revision,i.terms,
      i.quote_cursor::text,h.decision AS last_decision,h.recorded_at AS updated_at
      FROM vexel_live.staging_instructions i LEFT JOIN LATERAL (
        SELECT decision,recorded_at FROM vexel_live.staging_instruction_history
        WHERE instruction_id=i.id ORDER BY recorded_at DESC,id DESC LIMIT 1) h ON true
      WHERE i.account_id=$1 ORDER BY h.recorded_at DESC,i.id LIMIT 100`,[account])).rows;
  }

  async work() {
    for (let batch=0;batch<8;batch++) {
      const {rows}=await this.pool.query(`SELECT i.id,i.account_id FROM vexel_live.staging_instructions i WHERE state IN ('working','armed')
        AND (expires_at<=clock_timestamp() OR EXISTS(SELECT 1 FROM vexel_live.quotes q JOIN vexel_live.terminal_events e
          ON e.source_id=q.id AND e.kind='quote' WHERE q.instrument_id=i.instrument_id AND q.sequence>i.quote_cursor))
        ORDER BY i.quote_cursor,i.id LIMIT 64`);
      if (!rows.length) return;
      for (const candidate of rows) {
        try {await this.step(candidate.account_id,candidate.id);}
        catch {console.error("Staging instruction attempt interrupted; cursor retained");}
      }
    }
  }

  async status() {
    const [instructions,risk]=await Promise.all([
      this.pool.query(`SELECT i.id,i.kind,i.state,i.instrument_id,i.quote_cursor::text,
        coalesce(q.sequence-i.quote_cursor,0)::text AS quote_lag
        FROM vexel_live.staging_instructions i LEFT JOIN LATERAL (
          SELECT max(sequence) AS sequence FROM vexel_live.quotes WHERE instrument_id=i.instrument_id
        ) q ON true WHERE i.state IN ('working','armed') ORDER BY q.sequence-i.quote_cursor DESC NULLS LAST LIMIT 100`),
      this.pool.query(`SELECT id,account_id,policy_id,status,quote_ids,evidence,recorded_at
        FROM vexel_live.staging_risk_events ORDER BY recorded_at DESC,id DESC LIMIT 100`),
    ]);
    return {environment:"staging_test",instructions:instructions.rows,risk:risk.rows};
  }

  private async step(account:string,id:string){
    await this.tx(async client=>{
      const {rows:[owner]}=await client.query("SELECT customer_id FROM vexel_live.accounts WHERE id=$1 FOR UPDATE",[account]);
      if (!owner) return;
      const {rows:[row]}=await client.query(`SELECT *,expires_at<=clock_timestamp() AS expired FROM vexel_live.staging_instructions WHERE id=$1 AND account_id=$2`,[id,account]);
      if (!row || !active(row.state)) return;
      const actor={customerId:owner.customer_id,correlationId:randomUUID()};
      const update=async(state:string,decision:string,terms:TriggerTerms,cursor:string,quote?:string,order?:string)=>{
        const revision=row.revision+Number(state!==row.state);
        await client.query("UPDATE vexel_live.staging_instructions SET state=$2,terms=$3,quote_cursor=$4,revision=$5 WHERE id=$1",
          [id,state,terms,cursor,revision]);
        await this.record(client,row,actor,decision,{state,revision,terms},quote,order);
      };
      if (row.expired) return update("expired","expired",row.terms,row.quote_cursor);
      await lockStagingPortfolio(client,account,row.instrument_id);
      const {rows:[event]}=await client.query(`SELECT q.id,q.sequence,trim_scale(q.bid)::text AS bid,trim_scale(q.ask)::text AS ask
        FROM vexel_live.quotes q JOIN vexel_live.terminal_events e ON e.source_id=q.id AND e.kind='quote'
        WHERE q.instrument_id=$1 AND q.sequence>$2 ORDER BY q.sequence LIMIT 1`,[row.instrument_id,row.quote_cursor]);
      if (!event) return;
      const authority=await this.authority(client,row.instrument_id);
      if (!authority || ["specification_id","execution_policy_id","risk_policy_id","entitlement_id"].some(field=>row[field]!==authority[field])) {
        return update("rejected","instruction_policy_changed",row.terms,event.sequence,event.id);
      }
      const price=row.side==="buy" ? event.ask : event.bid;
      const decision=triggerDecision(row.kind as InstructionKind,row.side,row.state,row.terms,price,authority.execution.automationMaxAdverse);
      const executable=(await this.marks(client)).find(q=>q.instrumentId===row.instrument_id);
      if (executable?.quoteId!==event.id) {
        if (decision) return update(row.state,"historical_or_unavailable_"+decision.reason,row.terms,event.sequence,event.id);
        await client.query("UPDATE vexel_live.staging_instructions SET quote_cursor=$2 WHERE id=$1",[id,event.sequence]);
        return;
      }
      if (!decision) {
        await client.query("UPDATE vexel_live.staging_instructions SET quote_cursor=$2 WHERE id=$1",[id,event.sequence]);
        return;
      }
      if (decision.action==="arm") return update("armed",decision.reason,row.terms,event.sequence,event.id);
      if (decision.action==="mark") return update(row.state,decision.reason,{...row.terms,watermark:price},event.sequence,event.id);
      if (decision.action==="reject") return update("rejected",decision.reason,row.terms,event.sequence,event.id);
      let lots=row.terms.lots;
      if (row.position_id) {
        const {rows:[position]}=await client.query(`SELECT abs(remaining)::text AS lots FROM vexel_live.positions
          WHERE position_id=$1 AND account_id=$2 AND remaining<>0`,[row.position_id,account]);
        if (!position) return update("cancelled","position_closed",row.terms,event.sequence,event.id);
        lots=position.lots;
      }
      const result=await this.execution.executeInstruction(client,actor,{account,instrument:row.instrument_id,quote:event.id,price,
        lots,side:row.side,positionId:row.position_id ?? undefined,requestKey:"instruction_"+id},id);
      const reason="reason" in result ? result.reason : "execution_blocked";
      return update(result.status==="filled" ? "filled" : "rejected",result.status==="filled" ? decision.reason : reason,
        row.terms,event.sequence,event.id,"orderId" in result ? result.orderId : undefined);
    });
  }
}

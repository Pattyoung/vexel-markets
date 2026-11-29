import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { ApiContext } from "../context";
import { audit, Database, lockActor } from "../database";
import { atoms } from "../market/pricing";
import { MarketStore } from "../market/store";
import { effectiveAuthority, type Authority } from "./authority";
import { entitledQuote, portfolio } from "./governed";
import { triggerDecision, type InstructionKind, type TriggerTerms } from "./triggers";
import { ExecutionWriter, type ExecutionRequest } from "./writer";
import { ExecutionEvents, type ExecutionEvent } from "./events";

type Command={
  instrumentId:string; kind:InstructionKind; side:"buy"|"sell"; lots?:string; positionId?:string;
} & TriggerTerms;
interface Instruction {
  id:string; account_id:string; actor_id:string; instrument_id:string; position_id?:string;
  kind:InstructionKind; side:"buy"|"sell"; lots:string;
  specification_id:string; entitlement_id:string; execution_policy_id:string; risk_policy_id:string;
  status:string; terms:TriggerTerms; sequence:string; quote_id?:string;
}
const active=(status:string)=>status==="working" || status==="armed";

function settings(authority:Authority) {
  const t=authority.execution.terms;
  const cap=t.automationMaxAdverse;
  if (t.automation!=="executable_side_v1" || typeof cap!=="string" || (cap!=="0" && atoms(cap)===undefined)) return undefined;
  return {cap};
}

async function lockMarket(client:PoolClient,account:string,instrument:string) {
  await client.query("SELECT pg_advisory_xact_lock(74032852)");
  const scope=`instrument_id IN (SELECT instrument_id FROM vexel.execution_positions WHERE account_id=$1 AND remaining_lots<>0)`;
  await client.query(`SELECT id FROM vexel.instruments WHERE id=$2 OR id IN
    (SELECT instrument_id FROM vexel.execution_positions WHERE account_id=$1 AND remaining_lots<>0)
    ORDER BY id FOR SHARE`,[account,instrument]);
  await client.query(`SELECT instrument_id FROM vexel.market_heads WHERE instrument_id=$2 OR ${scope}
    ORDER BY instrument_id FOR UPDATE`,[account,instrument]);
}

@Injectable()
export class TradeAutomation implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger=new Logger(TradeAutomation.name);
  private timer?:ReturnType<typeof setInterval>;
  private pending?:Promise<void>;
  private cursor:string|null=null;
  private readonly events:ExecutionEvents;
  private lastSuccess:Date|null=null;
  private failures=0;

  constructor(private readonly db:Database,private readonly market:MarketStore,private readonly writer:ExecutionWriter) {
    this.events=new ExecutionEvents(db);
  }

  onApplicationBootstrap() {
    const tick=()=>{
      if (this.pending) return;
      this.pending=this.run().catch(()=>{this.failures++;this.logger.error("Trade automation scan failed");})
        .finally(()=>{this.pending=undefined;});
    };
    this.timer=setInterval(tick,250);
    this.timer.unref();
  }

  async onModuleDestroy() { clearInterval(this.timer); await this.pending; }

  async run() {
    await this.events.drain("trade-automation",event=>this.processEvent(event));
    const {rows}=await this.db.pool.query<{id:string}>(`SELECT id FROM vexel.current_trade_instructions
      WHERE status IN ('working','armed') AND (terms->>'expiresAt')::timestamptz<=clock_timestamp()
        AND ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT 50`,[this.cursor]);
    for (const row of rows) {
      try { await this.activate(row.id,undefined,true); }
      catch (error) { await this.recordFailure("instruction",row.id,error); }
    }
    this.cursor=rows.length===50 ? rows[49].id : null;
    this.lastSuccess=new Date();
  }

  private async processEvent(event:ExecutionEvent) {
    if (event.stream==="account") {
      await this.monitorRisk(event.subject,event);
      return;
    }
    if (event.kind==="quote") {
      const {rows}=await this.db.pool.query<{id:string}>(`SELECT i.id FROM vexel.current_trade_instructions i
        JOIN vexel.execution_events e ON e.stream='market' AND e.subject=i.instrument_id AND e.sequence=$2
        WHERE i.instrument_id=$1 AND i.status IN ('working','armed') AND i.occurred_at<=e.created_at ORDER BY i.id`,
      [event.subject,event.sequence]);
      for (const row of rows) await this.activate(row.id,event);
    }
    const {rows}=await this.db.pool.query<{account_id:string}>(`SELECT DISTINCT account_id
      FROM vexel.execution_positions WHERE instrument_id=$1 AND remaining_lots<>0 ORDER BY account_id`,[event.subject]);
    for (const row of rows) await this.monitorRisk(row.account_id,event);
  }

  private async consume<T>(event:ExecutionEvent|undefined,target:string,work:(client:PoolClient)=>Promise<T>) {
    return this.db.transaction(async client=>{
      if (!event) return work(client);
      await this.events.once(client,"trade-automation",event,target,async()=>{
        const result=await work(client);
        return typeof result==="string" ? result : result && typeof result==="object" && "reason" in result
          ? String(result.reason) : "evaluated";
      });
    });
  }

  private async recordFailure(type:"instruction"|"risk",id:string,error:unknown) {
    this.failures++;
    this.logger.error(`Trade automation ${type} transaction failed for ${id}`);
    const code=typeof error==="object" && error!==null && "code" in error ? String(error.code) : "";
    await this.db.pool.query(`INSERT INTO vexel.automation_worker_failures (work_type,work_id,error_code)
      SELECT $1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM vexel.automation_worker_failures
        WHERE work_type=$1 AND work_id=$2 AND error_code=$3 AND occurred_at>clock_timestamp()-interval '1 minute')`,
    [type,id,/^[0-9A-Z]{5}$/.test(code) ? code : "WORK_FAILED"]).catch(()=>{});
  }

  private async lockAccount(client:PoolClient,account:string,actor?:string) {
    if (actor) {
      await client.query("SELECT id FROM vexel.users WHERE id=$1 FOR SHARE",[actor]);
    }
    const {rows:[row]}=await client.query(`SELECT a.status,c.status AS eligibility,u.status AS user_status,c.user_id
      FROM vexel.trading_accounts a JOIN vexel.customers c ON c.id=a.customer_id JOIN vexel.users u ON u.id=c.user_id
      WHERE a.id=$1 AND ($2::uuid IS NULL OR c.user_id=$2) FOR UPDATE OF a FOR SHARE OF c`,[account,actor ?? null]);
    if (!row) throw new NotFoundException("Trading account not found");
    return {owner:row.user_id as string,eligible:row.status==="active" && row.eligibility==="eligible" && row.user_status==="active"};
  }

  private async event(client:PoolClient,id:string,actor:string,status:string,reason:string,terms:TriggerTerms,correlation:string,quote?:string,order?:string) {
    const {rows:[entry]}=await client.query(`INSERT INTO vexel.trade_instruction_events
      (instruction_id,actor_id,status,reason,terms,quote_id,order_id) VALUES ($1,$2,$3,$4,$5,$6,$7)
      RETURNING sequence,instruction_id AS id,status,reason,terms,order_id AS "orderId"`,
    [id,actor,status,reason,terms,quote ?? null,order ?? null]);
    await audit(client,actor,"automation."+reason,"trade_instruction",id,correlation,{status,quoteId:quote,orderId:order,sequence:entry.sequence});
    return entry;
  }

  async change(ctx:ApiContext,account:string,key:string|undefined,command?:Command,id?:string,revision?:string) {
    if (!key || !/^[\w-]{16,100}$/.test(key)) throw new BadRequestException("Idempotency-Key required");
    const fingerprint=createHash("sha256").update(JSON.stringify([id,revision,command])).digest("hex");
    return this.db.transaction(async client=>{
      await lockActor(client,ctx.actor);
      const state=await this.lockAccount(client,account,ctx.actor.id);
      const {rows:[previous]}=await client.query(`SELECT r.fingerprint,e.sequence,e.instruction_id AS id,e.status,e.reason,e.terms,e.order_id AS "orderId"
        FROM vexel.trade_instruction_requests r JOIN vexel.trade_instruction_events e USING(sequence)
        WHERE r.account_id=$1 AND r.request_key=$2`,[account,key]);
      if (previous) {
        const {fingerprint:stored,...entry}=previous;
        if (stored!==fingerprint) throw new ConflictException("Request key belongs to another instruction change");
        return entry;
      }
      const {rows:[current]}=id ? await client.query<Instruction>("SELECT * FROM vexel.current_trade_instructions WHERE id=$1 AND account_id=$2",[id,account]) : {rows:[]};
      if (id && !current) throw new NotFoundException("Instruction not found");
      const reattach=current?.kind==="protection" && current.status==="cancelled" && Boolean(command);
      if (current && (current.sequence!==revision || (!active(current.status) && !reattach))) {
        throw new ConflictException("Instruction revision changed");
      }
      const instruction=id ?? randomUUID();
      let entry;
      if (!command) {
        if (!current) throw new NotFoundException("Instruction not found");
        entry=await this.event(client,instruction,ctx.actor.id,"cancelled","cancelled",current.terms,ctx.correlation);
      } else {
        if (!state.eligible) throw new ConflictException("Account is restricted");
        if (current && (current.kind!==command.kind || current.side!==command.side || current.instrument_id!==command.instrumentId
          || (current.position_id ?? undefined)!==command.positionId || current.status==="armed")) {
          throw new ConflictException("Immutable terms or armed order cannot be amended");
        }
        await lockMarket(client,account,command.instrumentId);
        const authority=await effectiveAuthority(client,command.instrumentId);
        const quote=await this.market.lockUsableQuote(client,command.instrumentId);
        if (!authority || !settings(authority) || !quote || !await entitledQuote(client,command.instrumentId,quote.id,authority)) {
          throw new ConflictException("Approved automation and current trading quote required");
        }
        if (current && !this.sameAuthority(current,authority)) throw new ConflictException("Instruction authority changed");
        const {trigger,limit,expiresAt,stopLoss,takeProfit,trail}=command;
        const terms:TriggerTerms={trigger,limit,expiresAt,stopLoss,takeProfit,trail};
        const now=(await client.query<{now:Date}>("SELECT clock_timestamp() AS now")).rows[0].now;
        const tick=atoms(String(authority.specification.terms.tickSize));
        if (!tick || Object.entries(terms).some(([name,value])=>name!=="expiresAt" && value!==undefined
            && (!atoms(value) || atoms(value)!%tick!==0n))
          || (expiresAt && (!/(?:Z|[+-]\d{2}:\d{2})$/.test(expiresAt) || !(Date.parse(expiresAt)>now.getTime())))) {
          throw new BadRequestException("Invalid tick-grid prices or expiry");
        }
        const protection=command.kind==="protection";
        if (protection ? (!command.positionId || command.lots || trigger || limit || expiresAt || !(stopLoss || takeProfit || trail))
          : (command.positionId || !command.lots || stopLoss || takeProfit || trail
            || Boolean(trigger)!==(command.kind!=="limit") || Boolean(limit)!==(command.kind!=="stop"))) {
          throw new BadRequestException("Terms do not match the instruction type");
        }
        if (protection) {
          const {rows:[position]}=await client.query(`SELECT remaining_lots::text,contract_version FROM vexel.execution_positions
            WHERE position_id=$1 AND account_id=$2 AND instrument_id=$3 AND remaining_lots<>0`,[command.positionId,account,command.instrumentId]);
          if (!position || position.contract_version!==authority.specification.id ||
            (position.remaining_lots.startsWith("-") ? "buy" : "sell")!==command.side) throw new ConflictException("Open position is unavailable");
          if (!current && (await client.query("SELECT 1 FROM vexel.trade_instructions WHERE position_id=$1",[command.positionId])).rowCount) {
            throw new ConflictException("Position already has a protection instruction");
          }
          const mark=command.side==="buy" ? quote.ask : quote.bid;
          const direction=command.side==="buy" ? 1n : -1n;
          if ((stopLoss && direction*(atoms(stopLoss)!-atoms(mark)!)<=0n)
            || (takeProfit && direction*(atoms(takeProfit)!-atoms(mark)!)>=0n)) {
            throw new BadRequestException("Stop and target must bracket the executable closing side");
          }
          if (trail) terms.watermark=mark;
        } else {
          const result=await this.writer.prepare(client,{account,instrument:command.instrumentId,quote:quote.id,
            price:command.side==="buy" ? quote.ask : quote.bid,side:command.side,lots:command.lots!},command.side==="buy" ? quote.ask : quote.bid);
          if (typeof result==="string") throw new ConflictException(result);
          terms.lots=command.lots;
        }
        if (!current) await client.query(`INSERT INTO vexel.trade_instructions
          (id,account_id,actor_id,instrument_id,kind,side,lots,position_id,specification_id,entitlement_id,execution_policy_id,risk_policy_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,[instruction,account,ctx.actor.id,command.instrumentId,command.kind,
          command.side,command.lots ?? null,command.positionId ?? null,authority.specification.id,authority.entitlement.id,authority.execution.id,authority.risk.id]);
        entry=await this.event(client,instruction,ctx.actor.id,"working",current ? "amended" : "placed",terms,ctx.correlation);
      }
      await client.query("INSERT INTO vexel.trade_instruction_requests VALUES ($1,$2,$3,$4)",[account,key,fingerprint,entry.sequence]);
      return entry;
    });
  }

  private sameAuthority(i:Instruction,a:Authority) {
    return i.specification_id===a.specification.id && i.entitlement_id===a.entitlement.id &&
      i.execution_policy_id===a.execution.id && i.risk_policy_id===a.risk.id;
  }

  async activate(id:string,event?:ExecutionEvent,expiryOnly=false) {
    return this.consume(event,id,async client=>{
      const {rows:[anchor]}=await client.query<Instruction>("SELECT * FROM vexel.trade_instructions WHERE id=$1",[id]);
      if (!anchor) return;
      const account=await this.lockAccount(client,anchor.account_id,anchor.actor_id);
      const {rows:[i]}=await client.query<Instruction>(`SELECT * FROM vexel.current_trade_instructions i WHERE id=$1
        AND ($2::bigint IS NULL OR i.occurred_at<=(SELECT e.created_at FROM vexel.execution_events e
          WHERE e.stream='market' AND e.subject=i.instrument_id AND e.sequence=$2))`,[id,event?.sequence ?? null]);
      if (!i || !active(i.status)) return "instruction_inactive";
      const correlation=randomUUID();
      const {rows:[clock]}=await client.query<{now:Date}>("SELECT clock_timestamp() AS now");
      const record=(status:string,reason:string,quote?:string,order?:string)=>this.event(client,id,i.actor_id,status,reason,i.terms,correlation,quote,order);
      if (i.terms.expiresAt && Date.parse(i.terms.expiresAt)<=clock.now.getTime()) return record("expired","time_in_force");
      if (expiryOnly) return;
      if (!account.eligible) return record("rejected","account_restricted");
      await lockMarket(client,i.account_id,i.instrument_id);
      const a=await effectiveAuthority(client,i.instrument_id);
      if (!a) return;
      if (!this.sameAuthority(i,a)) return record("rejected","authority_superseded");
      const rules=settings(a);
      if (!rules) return;
      const quote=await this.market.lockUsableQuote(client,i.instrument_id,event?.source_id);
      if (!quote || !await entitledQuote(client,i.instrument_id,quote.id,a)) {
        if (!event) return "execution_quote_unavailable";
        const {rows:[observed]}=await client.query(`SELECT q.bid::text,q.ask::text FROM vexel.broker_quotes q
          JOIN vexel.reference_ticks r ON r.id=q.reference_id WHERE q.id=$1 AND q.instrument_id=$2 AND r.provider='sourced-replay'`,
        [event.source_id,i.instrument_id]);
        const decision=observed && triggerDecision(i.kind,i.side,i.status,i.terms,i.side==="buy" ? observed.ask : observed.bid,rules.cap);
        return decision && decision.action!=="mark" ? "crossing_without_executable_quote:"+decision.reason : "execution_quote_unavailable";
      }
      if (quote.id===i.quote_id) return "already_evaluated";
      let lots=i.terms.lots ?? i.lots;
      if (i.position_id) {
        const {rows:[position]}=await client.query(`SELECT abs(remaining_lots)::text AS lots FROM vexel.execution_positions
          WHERE position_id=$1 AND account_id=$2 AND remaining_lots<>0`,[i.position_id,i.account_id]);
        if (!position) return record("cancelled","position_closed");
        lots=position.lots;
      }
      const mark=i.side==="buy" ? quote.ask : quote.bid;
      const decision=triggerDecision(i.kind,i.side,i.status,i.terms,mark,rules.cap);
      if (!decision) return "no_trigger";
      if (decision.action==="mark") {
        i.terms.watermark=mark;
        return record("working",decision.reason,quote.id);
      }
      if (decision.action==="reject") return record("rejected",decision.reason,quote.id);
      if (decision.action==="arm") {
        await record("armed",decision.reason,quote.id);
        if (triggerDecision(i.kind,i.side,"armed",i.terms,mark,rules.cap)?.action!=="fill") return;
      }
      const fills=await this.execute(client,i.actor_id,correlation,"instruction:"+id,{account:i.account_id,instrument:i.instrument_id,
        positionId:i.position_id ?? undefined,quote:quote.id,price:mark,side:i.side,lots},a,quote.policyId);
      return record(fills.filled ? "filled" : "rejected",fills.filled ? decision.reason : fills.reason,quote.id,fills.id);
    });
  }

  private async execute(client:PoolClient,actor:string,correlation:string,key:string,request:ExecutionRequest,a:Authority,pricing:string) {
    const prepared=await this.writer.prepare(client,request,request.price);
    const valid=typeof prepared!=="string" && await this.market.lockUsableQuote(client,request.instrument,request.quote)
      && await entitledQuote(client,request.instrument,request.quote,a);
    const reason=valid ? "committed_execution" : typeof prepared==="string" ? prepared : "quote_unavailable";
    const id=randomUUID();
    await client.query(`INSERT INTO vexel.order_decisions
      (id,actor_id,account_id,instrument_id,request_key,fingerprint,order_type,side,lots,requested_price,requested_quote_id,
       quote_id,displayed_price,pricing_policy_id,status,reason,correlation_id,contract_version_id,entitlement_version_id,
       execution_policy_version_id,risk_policy_version_id)
      VALUES ($1,$2,$3,$4,$5,$6,'market',$7,$8,$9,$10,$10,$9,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [id,actor,request.account,request.instrument,key,createHash("sha256").update(key).digest("hex"),request.side,request.lots,
      request.price,request.quote,pricing,valid ? "filled" : "rejected",reason,correlation,
      typeof prepared==="string" ? a.specification.id : prepared.plan.contractVersion,a.entitlement.id,a.execution.id,a.risk.id]);
    if (valid && typeof prepared!=="string") await this.writer.commit(client,prepared,id,actor,correlation);
    else await audit(client,actor,"order.rejected","order",id,correlation,{reason});
    return {id,filled:Boolean(valid),reason};
  }

  async monitorRisk(accountId:string,event?:ExecutionEvent) {
    return this.consume(event,accountId,async client=>{
      const {rows:[owner]}=await client.query(`SELECT c.user_id FROM vexel.trading_accounts a JOIN vexel.customers c ON c.id=a.customer_id
        WHERE a.id=$1`,[accountId]);
      if (!owner) return;
      const state=await this.lockAccount(client,accountId,owner.user_id);
      if (!state.eligible) return;
      const {rows:positions}=await client.query(`SELECT p.position_id,p.instrument_id,p.remaining_lots::text,
        trim_scale(abs(p.remaining_lots))::text AS lots,opening.executed_at AS opened
        FROM vexel.execution_positions p JOIN vexel.execution_fills opening
        ON opening.position_id=p.position_id AND opening.position_version=1
        WHERE p.account_id=$1 AND p.remaining_lots<>0 ORDER BY p.remaining_margin DESC,p.position_id`,[accountId]);
      if (!positions.length) {
        const {rows:[prior]}=await client.query(`SELECT status,risk_policy_id FROM vexel.automated_risk_events
          WHERE account_id=$1 ORDER BY id DESC LIMIT 1`,[accountId]);
        if (prior && prior.status!=="healthy") {
          const evidence={reason:"no_open_positions",automated:true};
          await client.query(`INSERT INTO vexel.automated_risk_events(account_id,risk_policy_id,status,evidence)
            VALUES ($1,$2,'healthy',$3)`,[accountId,prior.risk_policy_id,evidence]);
          await audit(client,state.owner,"automation.risk_healthy","account",accountId,randomUUID(),evidence);
        }
        return;
      }
      await lockMarket(client,accountId,positions[0].instrument_id);
      if (event?.kind==="quote" && !await this.market.lockUsableQuote(client,event.subject,event.source_id)) {
        return "valuation_quote_unavailable";
      }
      const a=await effectiveAuthority(client,positions[0].instrument_id);
      if (!a) return;
      const terms=a.risk.terms;
      if (terms.automation!=="liquidation_v1" || terms.unavailableValuation!=="hold"
        || typeof terms.marginCallPercent!=="string" || !atoms(terms.marginCallPercent)
        || typeof terms.stopOutPercent!=="string" || !atoms(terms.stopOutPercent)
        || atoms(terms.stopOutPercent)!>=atoms(terms.marginCallPercent)!) return;
      for (const position of positions.slice(1)) {
        const other=(await effectiveAuthority(client,position.instrument_id))?.risk.terms;
        if (!other || ["automation","unavailableValuation","marginCallPercent","stopOutPercent","liquidationPriority","liquidationLots"]
          .some(k=>other[k]!==terms[k])) return;
      }
      const valuation=await portfolio(client,accountId);
      const mark=valuation.valuation as { equity:string;freeMargin:string } | null;
      const {rows:[level]}=mark ? await client.query(`SELECT CASE WHEN $2::numeric<=0 THEN 'healthy'
        WHEN $1::numeric*100<=$2::numeric*$3::numeric THEN 'stop_out'
        WHEN $1::numeric*100<=$2::numeric*$4::numeric THEN 'margin_call' ELSE 'healthy' END AS status`,
      [mark.equity,valuation.usedMargin,terms.stopOutPercent,terms.marginCallPercent]) : {rows:[{status:"valuation_unavailable"}]};
      const {rows:[prior]}=await client.query(`SELECT status,order_id FROM vexel.automated_risk_events
        WHERE account_id=$1 ORDER BY id DESC LIMIT 1`,[accountId]);
      const correlation=randomUUID();
      let order:string|undefined;
      let reason:string|undefined;
      if (event?.kind!=="market_state" && level.status==="stop_out"
        && (prior?.status!=="stop_out" || !prior.order_id || await this.priorFilled(client,prior.order_id))) {
        const priority=terms.liquidationPriority ?? "highest_margin";
        if (priority!=="highest_margin" && priority!=="oldest_first") return;
        const position=priority==="oldest_first"
          ? [...positions].sort((left,right)=>left.opened.getTime()-right.opened.getTime() || left.position_id.localeCompare(right.position_id))[0]
          : positions[0];
        const selectedAuthority=await effectiveAuthority(client,position.instrument_id);
        const quote=await this.market.lockUsableQuote(client,position.instrument_id);
        if (quote && selectedAuthority && await entitledQuote(client,position.instrument_id,quote.id,selectedAuthority)) {
          const side=position.remaining_lots.startsWith("-") ? "buy" : "sell";
          const partial=terms.liquidationLots;
          if (partial!==undefined && (typeof partial!=="string" || !atoms(partial))) return;
          const lots=typeof partial==="string" && atoms(partial)!<atoms(position.lots)! ? partial : position.lots;
          const outcome=await this.execute(client,state.owner,correlation,"risk:"+randomUUID(),{account:accountId,
            instrument:position.instrument_id,positionId:position.position_id,side,lots,quote:quote.id,
            price:side==="buy" ? quote.ask : quote.bid},selectedAuthority,quote.policyId);
          order=outcome.id;
          reason=outcome.reason;
        }
      }
      if (order || prior?.status!==level.status) {
        const evidence={balance:valuation.balance,usedMargin:valuation.usedMargin,equity:mark?.equity,freeMargin:mark?.freeMargin,
          reason:reason ?? ("reason" in valuation ? valuation.reason : undefined),
          marginCallPercent:terms.marginCallPercent,stopOutPercent:terms.stopOutPercent,
          exposures:mark ? (mark as { exposure?:unknown }).exposure : undefined};
        await client.query(`INSERT INTO vexel.automated_risk_events (account_id,risk_policy_id,status,evidence,order_id)
          VALUES ($1,$2,$3,$4,$5)`,[accountId,a.risk.id,level.status,evidence,order ?? null]);
        await audit(client,state.owner,"automation.risk_"+level.status,"account",accountId,correlation,{...evidence,orderId:order,automated:true});
      }
    });
  }

  private async priorFilled(client:PoolClient,id:string) {
    return Boolean((await client.query("SELECT 1 FROM vexel.execution_fills WHERE order_id=$1",[id])).rowCount);
  }

  async eventHistory(stream:"market"|"account",subject:string,after:string) {
    const {rows:events}=await this.db.pool.query(`SELECT e.*,coalesce(jsonb_agg(jsonb_build_object('target',r.target,'outcome',r.outcome)
        ORDER BY r.target) FILTER(WHERE r.target IS NOT NULL),'[]'::jsonb) AS outcomes
      FROM (SELECT * FROM vexel.execution_events WHERE stream=$1 AND subject=$2 AND sequence>$3
        ORDER BY sequence LIMIT 100) e
      LEFT JOIN vexel.execution_event_receipts r USING(stream,subject,sequence)
      GROUP BY e.stream,e.subject,e.sequence,e.source_id,e.kind,e.created_at ORDER BY e.sequence`,[stream,subject,after]);
    return {mode:"demo",events};
  }

  async history(actor?:string,account?:string) {
    const {rows:instructions}=await this.db.pool.query(`SELECT id,account_id,instrument_id,position_id,kind,side,coalesce(terms->>'lots',lots::text) AS lots,
      sequence,status,reason,terms,order_id FROM vexel.current_trade_instructions
      WHERE ($1::uuid IS NULL OR actor_id=$1) AND ($2::uuid IS NULL OR account_id=$2) ORDER BY sequence DESC LIMIT 100`,[actor ?? null,account ?? null]);
    const {rows:events}=await this.db.pool.query(`SELECT e.* FROM vexel.trade_instruction_events e JOIN vexel.trade_instructions i ON i.id=e.instruction_id
      WHERE ($1::uuid IS NULL OR i.actor_id=$1) AND ($2::uuid IS NULL OR i.account_id=$2) ORDER BY sequence DESC LIMIT 100`,[actor ?? null,account ?? null]);
    const {rows:risk}=await this.db.pool.query(`SELECT e.* FROM vexel.automated_risk_events e JOIN vexel.trading_accounts a ON a.id=e.account_id
      JOIN vexel.customers c ON c.id=a.customer_id WHERE ($1::uuid IS NULL OR c.user_id=$1) AND ($2::uuid IS NULL OR a.id=$2)
      ORDER BY e.id DESC LIMIT 100`,[actor ?? null,account ?? null]);
    const failures=!actor ? (await this.db.pool.query(`SELECT work_type,work_id,error_code,occurred_at
      FROM vexel.automation_worker_failures ORDER BY id DESC LIMIT 100`)).rows : undefined;
    return {mode:"demo",instructions,events,risk,...(!actor ? {failures,queue:await this.events.status(),
      worker:{lastSuccess:this.lastSuccess,failures:this.failures}} : {})};
  }
}
